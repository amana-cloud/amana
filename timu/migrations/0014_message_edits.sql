-- A message changed by its author, and one deleted: emptied, kept only while a thread answers it.
ALTER TABLE message
    ADD COLUMN edited_at timestamptz,
    ADD COLUMN deleted_at timestamptz;
