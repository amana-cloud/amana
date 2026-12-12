-- Timu sets how long an invitation to a call lasts when it sends it.
ALTER TABLE call_invitation ALTER COLUMN expires_at DROP DEFAULT;
