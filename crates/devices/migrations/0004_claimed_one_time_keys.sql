-- The one-time keys already handed out, for as long as their device lives: an upload sent again,
-- its first answer lost after a claim, does not hand the same key out twice.
CREATE TABLE claimed_one_time_key (
    subject text NOT NULL,
    device_id uuid NOT NULL,
    key_id text NOT NULL,
    claimed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, device_id, key_id),
    FOREIGN KEY (subject, device_id) REFERENCES device (subject, id) ON DELETE CASCADE
);
