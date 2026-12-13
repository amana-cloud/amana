-- What an account keeps for its devices, by type (Matrix's account data): above all its secrets,
-- encrypted by its recovery key on a device (the private cross-signing keys, the key backup's key),
-- which the server can neither read nor check.
CREATE TABLE account_data (
    subject text NOT NULL,
    type text NOT NULL,
    content jsonb NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, type)
);
