BEGIN;

CREATE TABLE conversation (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('channel', 'direct')),
    name text,
    directory_group_id text UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (kind = 'channel' AND name IS NOT NULL AND btrim(name) <> '') OR
        (kind = 'direct' AND name IS NULL AND directory_group_id IS NULL)
    )
);

-- A subject is the stable user ID returned by sync.
CREATE TABLE conversation_member (
    conversation_id bigint NOT NULL REFERENCES conversation (id),
    subject text NOT NULL CHECK (subject <> ''),
    PRIMARY KEY (conversation_id, subject)
);
CREATE INDEX conversation_member_by_subject ON conversation_member (subject, conversation_id);

CREATE TABLE message (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    conversation_id bigint NOT NULL REFERENCES conversation (id),
    author_subject text NOT NULL CHECK (author_subject <> ''),
    body bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    parent_id bigint,
    -- Only top-level messages are reply targets, and only within their own conversation.
    root_id bigint GENERATED ALWAYS AS (CASE WHEN parent_id IS NULL THEN id END) STORED,
    UNIQUE (conversation_id, root_id),
    FOREIGN KEY (conversation_id, parent_id) REFERENCES message (conversation_id, root_id)
);
CREATE INDEX message_history ON message (conversation_id, id);

COMMIT;
