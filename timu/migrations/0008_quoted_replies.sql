ALTER TABLE message ADD COLUMN reply_to_id uuid REFERENCES message (id);
