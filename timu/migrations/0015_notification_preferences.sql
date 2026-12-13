-- How each member hears a conversation: every message, mentions and replies, or nothing (unset: every
-- message of a direct conversation, the mentions of a channel), and whether they muted it.
ALTER TABLE conversation_member
    ADD COLUMN notify text CHECK (notify IN ('all', 'mentions', 'none')),
    ADD COLUMN muted boolean NOT NULL DEFAULT false;

-- A channel message heard by a member who hears every message.
ALTER TABLE notification DROP CONSTRAINT notification_kind_check;
ALTER TABLE notification ADD CONSTRAINT notification_kind_check
    CHECK (kind IN ('mention', 'reply', 'direct', 'message'));

-- When a person is not to be disturbed: paused until a time, and every week between two hours.
-- Kept here so that every device of theirs follows it; the apps keep the notifications silent.
CREATE TABLE do_not_disturb (
    subject text PRIMARY KEY CHECK (subject <> ''),
    paused_until timestamptz,
    schedule jsonb
);
