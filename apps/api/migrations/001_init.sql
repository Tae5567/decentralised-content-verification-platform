-- VeriPress read model. The chain is the source of truth; every row here can be
-- rebuilt by replaying contract events from the deployment block.

-- array_to_string() is only STABLE, which generated columns reject; this wrapper is
-- safe to mark IMMUTABLE because we always pass a fixed separator.
CREATE FUNCTION tags_to_text(tags TEXT[]) RETURNS TEXT
  LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT array_to_string(tags, ' ') $$;

CREATE TABLE publications (
  id              BIGINT PRIMARY KEY,
  owner           TEXT        NOT NULL,
  pending_owner   TEXT,
  created_at      TIMESTAMPTZ NOT NULL,
  created_block   BIGINT      NOT NULL,
  created_tx      TEXT        NOT NULL,
  version_count   INTEGER     NOT NULL DEFAULT 0,
  latest_hash     TEXT,
  latest_at       TIMESTAMPTZ,
  retracted       BOOLEAN     NOT NULL DEFAULT FALSE,
  retracted_by    TEXT,
  retract_reason  TEXT,
  retracted_at    TIMESTAMPTZ,
  -- Denormalised from the latest version's IPFS manifest, for search/listing.
  title           TEXT,
  description     TEXT,
  tags            TEXT[]      NOT NULL DEFAULT '{}',
  search          TSVECTOR GENERATED ALWAYS AS (
                    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
                    setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
                    setweight(to_tsvector('english', tags_to_text(tags)), 'C')
                  ) STORED
);

CREATE INDEX publications_owner_idx  ON publications (owner);
CREATE INDEX publications_latest_idx ON publications (latest_at DESC);
CREATE INDEX publications_search_idx ON publications USING GIN (search);

CREATE TABLE versions (
  publication_id  BIGINT      NOT NULL REFERENCES publications (id),
  version         INTEGER     NOT NULL,
  content_hash    TEXT        NOT NULL UNIQUE,
  content_cid     TEXT        NOT NULL,
  metadata_cid    TEXT        NOT NULL DEFAULT '',
  publisher       TEXT        NOT NULL,
  published_at    TIMESTAMPTZ NOT NULL,
  block_number    BIGINT      NOT NULL,
  tx_hash         TEXT        NOT NULL,
  -- Manifest enrichment (fetched from IPFS asynchronously).
  metadata_status TEXT        NOT NULL DEFAULT 'pending'
                  CHECK (metadata_status IN ('pending', 'ok', 'none', 'failed', 'mismatch')),
  metadata_attempts INTEGER   NOT NULL DEFAULT 0,
  title           TEXT,
  description     TEXT,
  tags            TEXT[]      NOT NULL DEFAULT '{}',
  mime_type       TEXT,
  size_bytes      BIGINT,
  file_name       TEXT,
  PRIMARY KEY (publication_id, version)
);

CREATE INDEX versions_publisher_idx ON versions (publisher);
CREATE INDEX versions_pending_meta_idx ON versions (metadata_status) WHERE metadata_status = 'pending';

CREATE TABLE editors (
  publication_id  BIGINT  NOT NULL REFERENCES publications (id),
  editor          TEXT    NOT NULL,
  allowed         BOOLEAN NOT NULL,
  updated_block   BIGINT  NOT NULL,
  PRIMARY KEY (publication_id, editor)
);

CREATE INDEX editors_editor_idx ON editors (editor) WHERE allowed;

-- Append-only audit log of every contract event. The (tx_hash, log_index) key makes
-- replays idempotent: an event is applied to the tables above only when first inserted.
CREATE TABLE events (
  tx_hash         TEXT        NOT NULL,
  log_index       INTEGER     NOT NULL,
  block_number    BIGINT      NOT NULL,
  block_time      TIMESTAMPTZ NOT NULL,
  name            TEXT        NOT NULL,
  publication_id  BIGINT,
  args            JSONB       NOT NULL,
  PRIMARY KEY (tx_hash, log_index)
);

CREATE INDEX events_pub_idx   ON events (publication_id, block_number DESC);
CREATE INDEX events_block_idx ON events (block_number DESC, log_index DESC);

CREATE TABLE sync_state (
  key         TEXT PRIMARY KEY,
  last_block  BIGINT      NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
