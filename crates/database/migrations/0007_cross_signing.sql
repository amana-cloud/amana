-- Each account's cross-signing keys (Matrix's master, self-signing and user-signing keys), as the
-- account signed them: the master key is its identity, the self-signing key signs its devices and
-- the user-signing key the identities of the people it verified. A key replaced is kept, with when
-- it was: the current one has none.
CREATE TABLE cross_signing_key (
    subject text NOT NULL,
    -- The account's crypto user ID, as the key names it: the others look it up by it.
    user_id text NOT NULL,
    usage text NOT NULL CHECK (usage IN ('master', 'self_signing', 'user_signing')),
    -- Its Ed25519 public key, unpadded base64.
    public_key text NOT NULL,
    key jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    replaced_at timestamptz
);
CREATE UNIQUE INDEX cross_signing_key_current ON cross_signing_key (subject, usage) WHERE replaced_at IS NULL;
CREATE INDEX cross_signing_key_by_user ON cross_signing_key (user_id) WHERE replaced_at IS NULL;

-- Signatures added to a published key after it was published: a device signed by its account's
-- self-signing key, a master key signed by one of its account's devices, or another person's master
-- key signed by a user-signing key. Served with the key they sign; the last kind only to whoever
-- signed it.
CREATE TABLE key_signature (
    -- The crypto user ID of the key signed, and the key: a device ID, or a cross-signing public key.
    target_user text NOT NULL,
    target_key text NOT NULL,
    -- Who signed it, and with which key (`ed25519:<key ID>`).
    signer_user text NOT NULL,
    signer_key text NOT NULL,
    signature text NOT NULL,
    -- SHA-256 of what it signs, the key without its signatures: a device publishing its keys again
    -- with another payload no longer carries it.
    signed text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (target_user, target_key, signer_user, signer_key)
);

-- A change only one account's devices hear of: a person's identity that account verified. The
-- others do not learn whom it verified.
ALTER TABLE device_list_change ADD COLUMN visible_to text;

-- When a password was given to replace an account's keys, for a quarter of an hour: a few at most
-- in that time, whichever instance of the service checks them.
CREATE TABLE password_attempt (
    subject text NOT NULL,
    at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX password_attempt_by_subject ON password_attempt (subject, at);
