-- Messages from one device to another (the keys of encrypted conversations travel this way), kept
-- until the device acknowledges them by asking for what comes after.
CREATE TABLE to_device (
    id bigserial PRIMARY KEY,
    subject text NOT NULL,
    device_id uuid NOT NULL,
    -- The crypto user ID of the account that sent it.
    sender text NOT NULL,
    type text NOT NULL,
    content jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (subject, device_id) REFERENCES device (subject, id) ON DELETE CASCADE
);
CREATE INDEX to_device_for_device ON to_device (subject, device_id, id);

-- The sendings already made, by account and transaction: sent again, they change nothing.
CREATE TABLE to_device_txn (
    subject text NOT NULL,
    txn text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, txn)
);

-- The crypto user IDs whose devices changed, in the order they did.
CREATE TABLE device_list_change (
    stream bigserial PRIMARY KEY,
    user_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
