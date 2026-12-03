BEGIN;

-- An emoji someone put on a message: once each per person and emoji.
CREATE TABLE reaction (
    message_id uuid NOT NULL REFERENCES message (id),
    subject text NOT NULL CHECK (subject <> ''),
    emoji text NOT NULL CHECK (emoji <> '' AND octet_length(emoji) <= 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (message_id, emoji, subject)
);

COMMIT;
