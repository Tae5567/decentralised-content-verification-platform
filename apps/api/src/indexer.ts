import { type Log, type Provider, ZeroAddress } from "ethers";
import { loadManifest, registryInterface, type IpfsStorage } from "@veripress/sdk";
import type pg from "pg";
import type { Db } from "./db.js";

export interface IndexerOptions {
  registryAddress: string;
  startBlock: number;
  confirmations: number;
  batchSize: number;
  pollIntervalMs: number;
  log?: (msg: string) => void;
}

const SYNC_KEY = "registry";
const MAX_METADATA_ATTEMPTS = 5;

/**
 * Polling event indexer.
 *
 * - Reads logs in bounded block ranges (RPC-friendly) up to `head - confirmations`.
 * - Applies each batch in ONE database transaction together with the cursor update,
 *   so a crash never leaves half a batch applied.
 * - Each event is recorded in `events` keyed by (tx_hash, log_index); projections are
 *   only updated when that insert succeeds, so replays are idempotent.
 * - IPFS manifests are fetched afterwards, outside the transaction, with retries.
 */
export class Indexer {
  private stopped = false;
  private readonly blockTimes = new Map<number, Date>();
  private readonly log: (msg: string) => void;

  constructor(
    private readonly db: Db,
    private readonly provider: Provider,
    private readonly storage: IpfsStorage,
    private readonly opts: IndexerOptions,
  ) {
    this.log = opts.log ?? ((m) => console.log(`[indexer] ${m}`));
  }

  async lastIndexedBlock(): Promise<number> {
    const r = await this.db.query<{ last_block: string }>("SELECT last_block FROM sync_state WHERE key = $1", [
      SYNC_KEY,
    ]);
    return r.rows[0] ? Number(r.rows[0].last_block) : this.opts.startBlock - 1;
  }

  /** Index everything currently available. Returns the number of events applied. */
  async syncOnce(): Promise<number> {
    const head = (await this.provider.getBlockNumber()) - this.opts.confirmations;
    let from = (await this.lastIndexedBlock()) + 1;
    let applied = 0;

    while (from <= head && !this.stopped) {
      const to = Math.min(from + this.opts.batchSize - 1, head);
      const logs = await this.provider.getLogs({ address: this.opts.registryAddress, fromBlock: from, toBlock: to });
      applied += await this.applyBatch(logs, to);
      if (logs.length) this.log(`blocks ${from}-${to}: ${logs.length} event(s)`);
      from = to + 1;
    }

    await this.enrichMetadata();
    return applied;
  }

  async run(): Promise<void> {
    this.log(`watching ${this.opts.registryAddress} from block ${this.opts.startBlock}`);
    while (!this.stopped) {
      try {
        await this.syncOnce();
      } catch (err) {
        this.log(`sync error: ${(err as Error).message}`);
      }
      await new Promise((r) => setTimeout(r, this.opts.pollIntervalMs));
    }
  }

  stop() {
    this.stopped = true;
  }

  private async applyBatch(logs: Log[], toBlock: number): Promise<number> {
    // Resolve timestamps before opening the transaction (network I/O).
    for (const n of new Set(logs.map((l) => l.blockNumber))) await this.blockTime(n);

    const client = await this.db.connect();
    let applied = 0;
    try {
      await client.query("BEGIN");
      for (const log of logs) {
        if (await this.applyLog(client, log)) applied++;
      }
      await client.query(
        `INSERT INTO sync_state (key, last_block) VALUES ($1, $2)
         ON CONFLICT (key) DO UPDATE SET last_block = EXCLUDED.last_block, updated_at = now()`,
        [SYNC_KEY, toBlock],
      );
      await client.query("COMMIT");
      return applied;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  private async applyLog(c: pg.PoolClient, log: Log): Promise<boolean> {
    const parsed = registryInterface.parseLog(log);
    if (!parsed) return false;
    const a = parsed.args;
    const at = await this.blockTime(log.blockNumber);
    const pubId = "publicationId" in a.toObject() ? a.publicationId.toString() : null;

    const inserted = await c.query(
      `INSERT INTO events (tx_hash, log_index, block_number, block_time, name, publication_id, args)
       VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING`,
      [log.transactionHash, log.index, log.blockNumber, at, parsed.name, pubId, toJson(a.toObject())],
    );
    if (inserted.rowCount === 0) return false; // already applied

    switch (parsed.name) {
      case "PublicationCreated":
        await c.query(
          `INSERT INTO publications (id, owner, created_at, created_block, created_tx) VALUES ($1, $2, $3, $4, $5)`,
          [pubId, lc(a.owner), at, log.blockNumber, log.transactionHash],
        );
        break;

      case "VersionPublished":
        await c.query(
          `INSERT INTO versions (publication_id, version, content_hash, content_cid, metadata_cid, publisher,
                                 published_at, block_number, tx_hash, metadata_status)
           VALUES ($1, $2, $3, $4, $5, $6, to_timestamp($7), $8, $9, $10)`,
          [
            pubId,
            Number(a.version),
            lc(a.contentHash),
            a.contentCid,
            a.metadataCid,
            lc(a.publisher),
            Number(a.timestamp),
            log.blockNumber,
            log.transactionHash,
            a.metadataCid ? "pending" : "none",
          ],
        );
        await c.query(
          `UPDATE publications SET version_count = GREATEST(version_count, $2),
             latest_hash = $3, latest_at = to_timestamp($4) WHERE id = $1`,
          [pubId, Number(a.version), lc(a.contentHash), Number(a.timestamp)],
        );
        break;

      case "EditorUpdated":
        await c.query(
          `INSERT INTO editors (publication_id, editor, allowed, updated_block) VALUES ($1, $2, $3, $4)
           ON CONFLICT (publication_id, editor) DO UPDATE SET allowed = EXCLUDED.allowed,
             updated_block = EXCLUDED.updated_block`,
          [pubId, lc(a.editor), a.allowed, log.blockNumber],
        );
        break;

      case "OwnershipTransferStarted":
        await c.query(`UPDATE publications SET pending_owner = $2 WHERE id = $1`, [
          pubId,
          a.to === ZeroAddress ? null : lc(a.to),
        ]);
        break;

      case "OwnershipTransferred":
        await c.query(`UPDATE publications SET owner = $2, pending_owner = NULL WHERE id = $1`, [pubId, lc(a.to)]);
        break;

      case "PublicationRetracted":
        await c.query(
          `UPDATE publications SET retracted = TRUE, pending_owner = NULL, retracted_by = $2,
             retract_reason = $3, retracted_at = $4 WHERE id = $1`,
          [pubId, lc(a.by), a.reason, at],
        );
        break;
      // Role/pause/admin events are kept in `events` only.
    }
    return true;
  }

  /** Pull pending manifests from IPFS and denormalise title/description/tags. */
  async enrichMetadata(limit = 25): Promise<void> {
    const pending = await this.db.query<{
      publication_id: string;
      version: number;
      metadata_cid: string;
      content_hash: string;
      content_cid: string;
    }>(
      `SELECT publication_id, version, metadata_cid, content_hash, content_cid FROM versions
       WHERE metadata_status = 'pending' AND metadata_attempts < $1
       ORDER BY block_number LIMIT $2`,
      [MAX_METADATA_ATTEMPTS, limit],
    );

    for (const v of pending.rows) {
      const m = await loadManifest(this.storage, v.metadata_cid);
      if (!m) {
        await this.db.query(
          `UPDATE versions SET metadata_attempts = metadata_attempts + 1,
             metadata_status = CASE WHEN metadata_attempts + 1 >= $3 THEN 'failed' ELSE 'pending' END
           WHERE publication_id = $1 AND version = $2`,
          [v.publication_id, v.version, MAX_METADATA_ATTEMPTS],
        );
        continue;
      }
      // A manifest that describes different content is ignored, not trusted.
      if (m.sha256.toLowerCase() !== v.content_hash || m.contentCid !== v.content_cid) {
        await this.db.query(
          `UPDATE versions SET metadata_status = 'mismatch' WHERE publication_id = $1 AND version = $2`,
          [v.publication_id, v.version],
        );
        this.log(`manifest mismatch for #${v.publication_id} v${v.version}`);
        continue;
      }
      await this.db.query(
        `UPDATE versions SET metadata_status = 'ok', title = $3, description = $4, tags = $5,
           mime_type = $6, size_bytes = $7, file_name = $8
         WHERE publication_id = $1 AND version = $2`,
        [
          v.publication_id,
          v.version,
          m.title.slice(0, 300),
          m.description?.slice(0, 5000) ?? null,
          (m.tags ?? []).slice(0, 20).map((t) => String(t).slice(0, 50)),
          m.mimeType,
          m.size,
          m.fileName ?? null,
        ],
      );
      // Publication-level fields follow the newest version that has metadata.
      await this.db.query(
        `UPDATE publications p SET title = v.title, description = v.description, tags = v.tags
         FROM (SELECT title, description, tags FROM versions
               WHERE publication_id = $1 AND metadata_status = 'ok'
               ORDER BY version DESC LIMIT 1) v
         WHERE p.id = $1`,
        [v.publication_id],
      );
    }
  }

  private async blockTime(n: number): Promise<Date> {
    let t = this.blockTimes.get(n);
    if (!t) {
      const block = await this.provider.getBlock(n);
      if (!block) throw new Error(`block ${n} not found`);
      t = new Date(block.timestamp * 1000);
      this.blockTimes.set(n, t);
      if (this.blockTimes.size > 5000) this.blockTimes.delete(this.blockTimes.keys().next().value!);
    }
    return t;
  }
}

const lc = (s: string) => s.toLowerCase();

function toJson(obj: Record<string, unknown>): string {
  return JSON.stringify(obj, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
}
