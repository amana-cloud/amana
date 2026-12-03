BEGIN;

ALTER TABLE conversation
    ADD COLUMN visibility text NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
    ADD COLUMN owner_subject text,
    ADD CHECK (kind = 'channel' OR (visibility = 'private' AND owner_subject IS NULL));

CREATE INDEX conversation_public_channels ON conversation (id) WHERE visibility = 'public';

COMMIT;
