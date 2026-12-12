-- The devices of each account: their name and, once published, their identity keys.
CREATE TABLE device (
    subject text NOT NULL,
    id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    ed25519 text,
    curve25519 text,
    PRIMARY KEY (subject, id),
    CONSTRAINT device_identity_keys CHECK (
        (ed25519 IS NULL) = (curve25519 IS NULL)
        AND ed25519 ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
        AND curve25519 ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    )
);
