-- The accounts with published devices last seen disabled: their devices are served to no one, and
-- the other devices hear that they changed when an account is disabled and when it is enabled again.
CREATE TABLE disabled_account (
    subject text PRIMARY KEY,
    since timestamptz NOT NULL DEFAULT now()
);
