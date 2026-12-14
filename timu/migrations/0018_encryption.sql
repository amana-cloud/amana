-- A conversation encrypted end to end, at its creation or since, for good: from when, and by whom.
ALTER TABLE conversation
    ADD COLUMN encrypted_at timestamptz,
    ADD COLUMN encrypted_by text;

-- A message sent encrypted: its body is the encrypted event (Megolm), which Timu cannot read, and
-- its franking tag, which lets one who reads it prove what its author said when reporting it.
ALTER TABLE message
    ADD COLUMN encrypted boolean NOT NULL DEFAULT false,
    ADD COLUMN franking_tag bytea;

-- A file sent to an encrypted conversation: encrypted by its sender, its name and type in the
-- message that carries it.
ALTER TABLE attachment ADD COLUMN encrypted boolean NOT NULL DEFAULT false;

-- What a conversation brings its members, not one of its messages: that it is encrypted from now on.
ALTER TABLE notification ALTER COLUMN message_id DROP NOT NULL;
ALTER TABLE notification DROP CONSTRAINT notification_kind_check;
ALTER TABLE notification ADD CONSTRAINT notification_kind_check
    CHECK (kind IN ('mention', 'reply', 'direct', 'message', 'encrypted'));
