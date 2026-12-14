import express, { type NextFunction, type Request, type Response } from "express";
import cors from "cors";
import { isAddress } from "ethers";
import { isBytes32, type IpfsStorage } from "@veripress/sdk";
import { CID } from "multiformats/cid";
import type { Db } from "./db.js";
import type { Indexer } from "./indexer.js";
import { FileSystemStorage } from "./storage.js";

export interface AppDeps {
  db: Db;
  storage: IpfsStorage;
  indexer?: Indexer;
  registryAddress: string;
  chainId: number;
  corsOrigin: string;
  maxUploadBytes: number;
}

const PUBLICATION_COLUMNS = `
  p.id::text, p.owner, p.pending_owner, p.created_at, p.version_count, p.latest_hash, p.latest_at,
  p.retracted, p.retracted_by, p.retract_reason, p.retracted_at, p.title, p.description, p.tags`;

export function createApp(deps: AppDeps) {
  const { db, storage } = deps;
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: deps.corsOrigin.split(",") }));
  // No global body parser: the only write route (/api/ipfs) takes raw bytes of any type,
  // including application/json manifests, which a JSON parser would consume first.

  // ───────────────────────────── health ─────────────────────────────
  app.get("/api/health", async (_req, res) => {
    await db.query("SELECT 1");
    res.json({
      ok: true,
      chainId: deps.chainId,
      registry: deps.registryAddress,
      lastIndexedBlock: deps.indexer ? await deps.indexer.lastIndexedBlock() : null,
    });
  });

  app.get("/api/stats", async (_req, res) => {
    const { rows } = await db.query(`
      SELECT (SELECT count(*) FROM publications)::int                       AS publications,
             (SELECT count(*) FROM versions)::int                           AS versions,
             (SELECT count(DISTINCT publisher) FROM versions)::int          AS publishers,
             (SELECT count(*) FROM publications WHERE retracted)::int       AS retracted`);
    res.json(rows[0]);
  });

  // ───────────────────────────── publications ─────────────────────────────
  app.get("/api/publications", async (req, res) => {
    const q = str(req.query.q);
    const owner = str(req.query.owner);
    const status = str(req.query.status); // live | retracted
    const limit = clamp(Number(req.query.limit ?? 20), 1, 100);
    const offset = Math.max(0, Number(req.query.offset ?? 0) || 0);
    if (owner && !isAddress(owner)) return void res.status(400).json({ error: "invalid owner address" });

    const where: string[] = [];
    const params: unknown[] = [];
    if (q) {
      params.push(q);
      where.push(`(p.search @@ websearch_to_tsquery('english', $${params.length})
                   OR p.title ILIKE '%' || $${params.length} || '%')`);
    }
    if (owner) {
      params.push(owner.toLowerCase());
      where.push(`p.owner = $${params.length}`);
    }
    if (status === "live") where.push("NOT p.retracted");
    if (status === "retracted") where.push("p.retracted");

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const order = q
      ? `ORDER BY ts_rank(p.search, websearch_to_tsquery('english', $1)) DESC, p.latest_at DESC`
      : "ORDER BY p.latest_at DESC NULLS LAST";

    const [items, total] = await Promise.all([
      db.query(`SELECT ${PUBLICATION_COLUMNS} FROM publications p ${whereSql} ${order}
                LIMIT ${limit} OFFSET ${offset}`, params),
      db.query(`SELECT count(*)::int AS n FROM publications p ${whereSql}`, params),
    ]);
    res.json({ items: items.rows, total: total.rows[0].n, limit, offset });
  });

  app.get("/api/publications/:id", async (req, res) => {
    const id = req.params.id;
    if (!/^\d+$/.test(id)) return void res.status(400).json({ error: "invalid id" });

    const pub = await db.query(`SELECT ${PUBLICATION_COLUMNS} FROM publications p WHERE p.id = $1`, [id]);
    if (!pub.rows[0]) return void res.status(404).json({ error: "publication not found" });

    const [versions, editors, activity] = await Promise.all([
      db.query(
        `SELECT version, content_hash, content_cid, metadata_cid, publisher, published_at, block_number::int,
                tx_hash, metadata_status, title, description, tags, mime_type, size_bytes::int, file_name
         FROM versions WHERE publication_id = $1 ORDER BY version`,
        [id],
      ),
      db.query(`SELECT editor FROM editors WHERE publication_id = $1 AND allowed ORDER BY editor`, [id]),
      db.query(
        `SELECT name, args, block_number::int, block_time, tx_hash FROM events
         WHERE publication_id = $1 ORDER BY block_number DESC, log_index DESC LIMIT 100`,
        [id],
      ),
    ]);

    res.json({
      ...pub.rows[0],
      versions: versions.rows.map((v) => ({ ...v, content_url: storage.url(v.content_cid) })),
      editors: editors.rows.map((e) => e.editor),
      activity: activity.rows,
    });
  });

  app.get("/api/accounts/:address", async (req, res) => {
    const address = req.params.address;
    if (!isAddress(address)) return void res.status(400).json({ error: "invalid address" });
    const a = address.toLowerCase();
    const [owned, editing] = await Promise.all([
      db.query(`SELECT ${PUBLICATION_COLUMNS} FROM publications p WHERE p.owner = $1 ORDER BY p.id DESC`, [a]),
      db.query(
        `SELECT ${PUBLICATION_COLUMNS} FROM publications p JOIN editors e ON e.publication_id = p.id
         WHERE e.editor = $1 AND e.allowed ORDER BY p.id DESC`,
        [a],
      ),
    ]);
    res.json({ address: a, owned: owned.rows, editing: editing.rows });
  });

  /**
   * Fast, indexer-backed lookup. Clients that must not trust this server should call
   * `findByHash` on the contract directly (the web app does both).
   */
  app.get("/api/verify/:hash", async (req, res) => {
    const hash = req.params.hash.toLowerCase();
    if (!isBytes32(hash)) return void res.status(400).json({ error: "expected a 0x-prefixed 32-byte hash" });
    const { rows } = await db.query(
      `SELECT v.publication_id::text, v.version, v.publisher, v.published_at, v.content_cid, v.tx_hash,
              p.owner, p.version_count, p.retracted, p.title
       FROM versions v JOIN publications p ON p.id = v.publication_id WHERE v.content_hash = $1`,
      [hash],
    );
    const r = rows[0];
    if (!r) return void res.json({ status: "not-found", contentHash: hash });
    const status = r.retracted ? "verified-retracted" : r.version < r.version_count ? "verified-outdated" : "verified";
    res.json({ status, contentHash: hash, ...r });
  });

  app.get("/api/activity", async (req, res) => {
    const limit = clamp(Number(req.query.limit ?? 20), 1, 100);
    const { rows } = await db.query(
      `SELECT e.name, e.publication_id::text, e.args, e.block_number::int, e.block_time, e.tx_hash, p.title
       FROM events e LEFT JOIN publications p ON p.id = e.publication_id
       ORDER BY e.block_number DESC, e.log_index DESC LIMIT $1`,
      [limit],
    );
    res.json(rows);
  });

  // ───────────────────────────── IPFS proxy ─────────────────────────────
  const uploadLimiter = rateLimit(30, 60_000);

  app.post(
    "/api/ipfs",
    uploadLimiter,
    express.raw({ type: () => true, limit: deps.maxUploadBytes }),
    async (req, res) => {
      const body = req.body as Buffer;
      if (!Buffer.isBuffer(body) || body.length === 0) return void res.status(400).json({ error: "empty body" });
      const name = safeName(decodeURIComponent(String(req.header("x-file-name") ?? "content")));
      const mimeType = String(req.header("content-type") ?? "application/octet-stream").slice(0, 100);
      const { cid } = await storage.add(new Uint8Array(body), { name, mimeType });
      res.status(201).json({ cid, url: storage.url(cid) });
    },
  );

  app.get("/api/ipfs/:cid", async (req, res) => {
    let cid: string;
    try {
      cid = CID.parse(req.params.cid).toString();
    } catch {
      return void res.status(400).json({ error: "invalid CID" });
    }
    if (!(storage instanceof FileSystemStorage)) return void res.redirect(302, storage.url(cid));
    try {
      const bytes = await storage.get(cid);
      res.setHeader("content-type", await storage.mimeType(cid));
      res.setHeader("cache-control", "public, max-age=31536000, immutable"); // content-addressed
      res.setHeader("x-content-type-options", "nosniff");
      res.setHeader("content-security-policy", "sandbox"); // never execute uploaded HTML
      res.send(Buffer.from(bytes));
    } catch {
      res.status(404).json({ error: "not found" });
    }
  });

  // ───────────────────────────── errors ─────────────────────────────
  app.use((_req, res) => res.status(404).json({ error: "not found" }));
  app.use((err: Error & { status?: number; type?: string }, _req: Request, res: Response, _next: NextFunction) => {
    if (err.type === "entity.too.large") return void res.status(413).json({ error: "file too large" });
    console.error(err);
    res.status(err.status ?? 500).json({ error: "internal error" });
  });

  return app;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : undefined;
}

function clamp(n: number, min: number, max: number) {
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : min;
}

function safeName(name: string) {
  return name.replace(/[^\w.\- ]/g, "_").slice(0, 120) || "content";
}

/** Tiny fixed-window limiter; swap for a Redis-backed one if you run several instances. */
function rateLimit(max: number, windowMs: number) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const h = hits.get(key);
    if (!h || h.reset < now) hits.set(key, { n: 1, reset: now + windowMs });
    else if (++h.n > max) return void res.status(429).json({ error: "too many uploads, slow down" });
    next();
  };
}
