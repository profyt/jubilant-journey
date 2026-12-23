-- One row per user. Every push locks it, so a user's revisions become visible
-- in order: a reader that saw revision N can never miss a lower one.
CREATE TABLE sync_users (
  user_id text PRIMARY KEY,
  rev bigint NOT NULL DEFAULT 0
);

CREATE TABLE sync_docs (
  user_id text NOT NULL REFERENCES sync_users ON DELETE CASCADE,
  collection text NOT NULL,
  id text NOT NULL,
  rev bigint NOT NULL,
  deleted boolean NOT NULL,
  -- json, not jsonb: jsonb rejects \u0000, which is legal in a client's string.
  doc json NOT NULL,
  PRIMARY KEY (user_id, collection, id)
);

CREATE UNIQUE INDEX sync_docs_feed ON sync_docs (user_id, rev);

CREATE TABLE sync_applied_ops (
  user_id text NOT NULL REFERENCES sync_users ON DELETE CASCADE,
  op_id text NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, op_id)
);
