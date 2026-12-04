BEGIN;

CREATE TABLE call_invitation (
    call_id uuid NOT NULL REFERENCES active_call(id) ON DELETE CASCADE,
    recipient text NOT NULL,
    caller text NOT NULL,
    expires_at timestamptz NOT NULL DEFAULT now() + interval '30 seconds',
    PRIMARY KEY (call_id, recipient)
);
CREATE INDEX call_invitation_recipient ON call_invitation(recipient, expires_at);

COMMIT;
