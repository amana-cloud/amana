BEGIN;

ALTER TABLE device
    ADD COLUMN ed25519 text,
    ADD COLUMN curve25519 text,
    ADD CONSTRAINT device_identity_keys CHECK (
        (ed25519 IS NULL) = (curve25519 IS NULL)
        AND ed25519 ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
        AND curve25519 ~ '^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$'
    );

COMMIT;
