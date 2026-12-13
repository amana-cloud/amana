-- A channel's topic, its archiving, and who manages it: its creator first, then those they name.
ALTER TABLE conversation
    ADD COLUMN description text NOT NULL DEFAULT '' CHECK (length(description) <= 1000),
    ADD COLUMN archived_at timestamptz,
    ADD CHECK (kind = 'channel' OR (description = '' AND archived_at IS NULL));

ALTER TABLE conversation_member ADD COLUMN manager boolean NOT NULL DEFAULT false;

UPDATE conversation_member m SET manager = true
FROM conversation c
WHERE c.id = m.conversation_id AND c.kind = 'channel' AND c.owner_subject = m.subject;
