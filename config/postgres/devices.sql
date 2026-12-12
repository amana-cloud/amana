-- Keep registrations from earlier Timu installations. Only this table is shared with sync.
\getenv devices_password ACCOUNT_DEVICES_PASSWORD
SELECT 'CREATE ROLE account_devices LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname='account_devices') \gexec
SELECT format('ALTER ROLE account_devices WITH LOGIN PASSWORD %L', :'devices_password') \gexec
SET ROLE timu;
SELECT pg_advisory_lock(18267501);
SELECT to_regclass('public.device') IS NULL AS needs_devices \gset
\if :needs_devices
\ir 0001_devices.sql
\endif
SELECT NOT EXISTS (
    SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='device' AND column_name='ed25519'
) AS needs_device_keys \gset
\if :needs_device_keys
\ir 0002_identity_keys.sql
\endif
SELECT EXISTS (
    SELECT FROM pg_trigger WHERE tgname='device_set_timestamps'
) AS needs_no_timestamp_trigger \gset
\if :needs_no_timestamp_trigger
\ir 0003_no_timestamp_trigger.sql
\endif
SELECT pg_advisory_unlock(18267501);
RESET ROLE;
GRANT CONNECT ON DATABASE timu TO account_devices;
GRANT USAGE ON SCHEMA public TO account_devices;
GRANT SELECT, INSERT, UPDATE, DELETE ON device TO account_devices;
