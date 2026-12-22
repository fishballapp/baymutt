-- 0.14.0: `secrets` steps gain `copy` and `move`, copying or moving a secret's current value from
-- another environment or name in the same org without the agent reading it. `ask_item` is rebuilt
-- to widen `op`'s CHECK constraint and record the source slot and `overwrite` flag.
CREATE TABLE ask_item_new (
  ask_id TEXT NOT NULL,
  step_position INTEGER NOT NULL,
  position INTEGER NOT NULL,
  op TEXT NOT NULL CHECK (op IN (
    'create', 'delete', 'restore', 'read', 'give-back',
    'set', 'paste', 'generate', 'rollback', 'copy', 'move')),
  environment_id TEXT NOT NULL,
  environment_name TEXT,
  environment_sealed_name TEXT,
  secret_name TEXT,
  secret_sealed_name TEXT,
  sealed_hint TEXT,
  version INTEGER,
  proposed_value TEXT,
  status TEXT CHECK (status IN ('approved', 'skipped')),
  note TEXT,
  source_environment_id TEXT,
  source_secret_name TEXT,
  source_secret_sealed_name TEXT,
  overwrite INTEGER CHECK (overwrite IN (0, 1)),
  PRIMARY KEY (ask_id, step_position, position),
  FOREIGN KEY (ask_id, step_position) REFERENCES ask_step (ask_id, position) ON DELETE CASCADE,
  CHECK ((op IN ('copy', 'move')) = (source_environment_id IS NOT NULL)),
  CHECK ((op IN ('copy', 'move')) = (source_secret_name IS NOT NULL)),
  CHECK ((op IN ('copy', 'move')) = (source_secret_sealed_name IS NOT NULL)),
  CHECK ((op IN ('copy', 'move')) = (overwrite IS NOT NULL))
) STRICT;

INSERT INTO ask_item_new (
  ask_id, step_position, position, op, environment_id, environment_name,
  environment_sealed_name, secret_name, secret_sealed_name, sealed_hint,
  version, proposed_value, status, note
)
SELECT
  ask_id, step_position, position, op, environment_id, environment_name,
  environment_sealed_name, secret_name, secret_sealed_name, sealed_hint,
  version, proposed_value, status, note
FROM ask_item;

DROP TABLE ask_item;
ALTER TABLE ask_item_new RENAME TO ask_item;

CREATE INDEX ask_item_environment_idx ON ask_item (environment_id);
CREATE INDEX ask_item_source_environment_idx ON ask_item (source_environment_id)
  WHERE source_environment_id IS NOT NULL;
