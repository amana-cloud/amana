-- The organization's own emojis: an image under a :name:, added by anyone, taken off by whoever
-- added it or an administrator.
CREATE TABLE custom_emoji (
    name text PRIMARY KEY CHECK (name ~ '^[a-z0-9_+-]{1,32}$'),
    id uuid NOT NULL UNIQUE DEFAULT uuidv7(),
    uploader_subject text NOT NULL CHECK (uploader_subject <> ''),
    content_type text NOT NULL,
    size integer NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
