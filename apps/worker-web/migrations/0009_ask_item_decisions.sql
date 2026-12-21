-- 0.13.0: the owner may skip individual items of an ask step, with an optional sealed reason.
-- `status` is NULL while pending (and on rows written before 0.13.0); once answered, kept items
-- are 'approved' and skipped items are 'skipped' (a rejected step also marks items carrying a
-- per-item note as 'skipped'). `note` is the owner's reason for skipping that item, sealed to the
-- CLI login that asked.
ALTER TABLE ask_item ADD COLUMN status TEXT CHECK (status IN ('approved', 'skipped'));
ALTER TABLE ask_item ADD COLUMN note TEXT;
