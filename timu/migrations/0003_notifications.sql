BEGIN;

-- The last message a member has read: what comes after it is unread.
ALTER TABLE conversation_member ADD COLUMN last_read uuid;

-- History from before the column existed counts as read.
UPDATE conversation_member cm SET last_read = (
    SELECT id FROM message WHERE conversation_id = cm.conversation_id ORDER BY id DESC LIMIT 1
);

-- Someone who joins starts at the latest message: the history before it is not news to them.
CREATE FUNCTION conversation_member_starts_read() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.last_read IS NULL THEN
        NEW.last_read := (SELECT id FROM message WHERE conversation_id = NEW.conversation_id ORDER BY id DESC LIMIT 1);
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER conversation_member_starts_read BEFORE INSERT ON conversation_member
    FOR EACH ROW EXECUTE FUNCTION conversation_member_starts_read();

-- What a message brings to someone: a mention of them, a reply in a thread they wrote in, or a
-- message in one of their direct conversations. One per person and message, read once they have seen it.
CREATE TABLE notification (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    recipient text NOT NULL CHECK (recipient <> ''),
    kind text NOT NULL CHECK (kind IN ('mention', 'reply', 'direct')),
    conversation_id uuid NOT NULL REFERENCES conversation (id),
    message_id uuid NOT NULL REFERENCES message (id),
    read_at timestamptz,
    UNIQUE (recipient, message_id)
);
CREATE INDEX notification_by_recipient ON notification (recipient, id DESC);
CREATE INDEX notification_unread ON notification (recipient, conversation_id) WHERE read_at IS NULL;

-- A thread: the replies to a message, in order.
CREATE INDEX message_replies ON message (parent_id, id) WHERE parent_id IS NOT NULL;

COMMIT;
