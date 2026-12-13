-- A device's own secret, given once when it is first registered (only its SHA-256 is kept): the
-- routes that act as the device (its inbox, its keys, what it sends) ask for it, so another session
-- of the account cannot. A device registered before it has none and starts again as a new device.
-- `last_position` is the position of the last message given to the device: it orders its inbox.
ALTER TABLE device
    ADD COLUMN secret bytea,
    ADD COLUMN last_position bigint NOT NULL DEFAULT 0;

-- Messages from one device to another (the keys of encrypted conversations travel this way), kept
-- until the device acknowledges them by asking past their position, or until they expire.
CREATE TABLE to_device (
    subject text NOT NULL,
    device_id uuid NOT NULL,
    position bigint NOT NULL,
    -- The crypto user ID and the device that sent it.
    sender text NOT NULL,
    sender_device uuid NOT NULL,
    type text NOT NULL,
    content jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, device_id, position),
    FOREIGN KEY (subject, device_id) REFERENCES device (subject, id) ON DELETE CASCADE
);
CREATE INDEX to_device_by_age ON to_device (created_at);

-- The sendings already made, by sending device and transaction: sent again, they change nothing.
CREATE TABLE to_device_txn (
    subject text NOT NULL,
    device_id uuid NOT NULL,
    txn text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, device_id, txn)
);
CREATE INDEX to_device_txn_by_age ON to_device_txn (created_at);

-- The crypto user IDs whose devices changed, numbered in the order the changes were committed.
CREATE TABLE device_list_change (
    stream bigserial PRIMARY KEY,
    user_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_list_change_by_age ON device_list_change (created_at);

-- Every device published so far has no secret: it can read no message, and is no longer served to
-- the others. They hear that these people's devices changed, and ask for them again.
INSERT INTO device_list_change (user_id) SELECT DISTINCT keys->>'user_id' FROM device WHERE keys IS NOT NULL;

-- The last change dropped for its age: a device whose cursor is older missed some, and hears that
-- every person's devices may have changed.
CREATE TABLE device_list_expired (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    up_to bigint NOT NULL
);
