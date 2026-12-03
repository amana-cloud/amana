BEGIN;

-- A file sent to a conversation. Its content is in object storage, under the attachment's id. It
-- belongs to a message once sent with one; until then only its uploader sees it, for a day.
CREATE TABLE attachment (
    id uuid PRIMARY KEY DEFAULT uuidv7(),
    conversation_id uuid NOT NULL REFERENCES conversation (id),
    uploader_subject text NOT NULL CHECK (uploader_subject <> ''),
    name text NOT NULL CHECK (name <> '' AND length(name) <= 255),
    content_type text NOT NULL CHECK (content_type <> '' AND length(content_type) <= 255),
    size bigint NOT NULL CHECK (size > 0),
    message_id uuid REFERENCES message (id),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX attachment_by_message ON attachment (message_id, id) WHERE message_id IS NOT NULL;
CREATE INDEX attachment_unsent ON attachment (created_at) WHERE message_id IS NULL;

COMMIT;
