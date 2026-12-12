-- The deployment's name in crypto user IDs (@<sha256 of the subject>:<name>), fixed at first use:
-- a later change of the mail domain keeps everyone's crypto identity.
CREATE TABLE server_name (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 253)
);

-- A forgotten device never comes back under its ID: it starts again as a new, unverified one.
CREATE TABLE forgotten_device (
    subject text NOT NULL,
    id uuid NOT NULL,
    forgotten_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, id)
);

-- Keys published under the former crypto user ID served no exchange: every device publishes again.
UPDATE device SET ed25519 = NULL, curve25519 = NULL;

-- The signed device keys as the device published them, read by the other devices.
ALTER TABLE device
    ADD COLUMN keys jsonb,
    ADD CONSTRAINT device_keys_published CHECK ((keys IS NULL) = (ed25519 IS NULL));

CREATE TABLE one_time_key (
    subject text NOT NULL,
    device_id uuid NOT NULL,
    key_id text NOT NULL,
    key jsonb NOT NULL,
    PRIMARY KEY (subject, device_id, key_id),
    FOREIGN KEY (subject, device_id) REFERENCES device (subject, id) ON DELETE CASCADE
);

-- One per device and algorithm, replaced by the next one the device publishes.
CREATE TABLE fallback_key (
    subject text NOT NULL,
    device_id uuid NOT NULL,
    algorithm text NOT NULL,
    key_id text NOT NULL,
    key jsonb NOT NULL,
    used boolean NOT NULL DEFAULT false,
    PRIMARY KEY (subject, device_id, algorithm),
    FOREIGN KEY (subject, device_id) REFERENCES device (subject, id) ON DELETE CASCADE
);
