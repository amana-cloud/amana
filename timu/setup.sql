-- Run as the Timu role against its database. Migration 0001 creates all three tables atomically.
SELECT pg_advisory_lock(18267501);
SELECT to_regclass('public.conversation') IS NULL AS needs_schema \gset
\if :needs_schema
\ir migrations/0001_conversations.sql
\endif
SELECT NOT EXISTS (
    SELECT FROM information_schema.columns
    WHERE table_schema='public' AND table_name='conversation' AND column_name='visibility'
) AS needs_visibility \gset
\if :needs_visibility
\ir migrations/0002_channel_visibility.sql
\endif
SELECT to_regclass('public.notification') IS NULL AS needs_notifications \gset
\if :needs_notifications
\ir migrations/0003_notifications.sql
\endif
SELECT to_regclass('public.reaction') IS NULL AS needs_reactions \gset
\if :needs_reactions
\ir migrations/0004_reactions.sql
\endif
SELECT to_regclass('public.attachment') IS NULL AS needs_attachments \gset
\if :needs_attachments
\ir migrations/0005_attachments.sql
\endif
SELECT to_regclass('public.active_call') IS NULL AS needs_calls \gset
\if :needs_calls
\ir migrations/0006_calls.sql
\endif
SELECT to_regclass('public.call_invitation') IS NULL AS needs_call_invitations \gset
\if :needs_call_invitations
\ir migrations/0007_call_invitations.sql
\endif
SELECT NOT EXISTS (
    SELECT FROM information_schema.columns
    WHERE table_schema='public' AND table_name='message' AND column_name='reply_to_id'
) AS needs_quoted_replies \gset
\if :needs_quoted_replies
\ir migrations/0008_quoted_replies.sql
\endif
SELECT EXISTS (
    SELECT FROM pg_trigger WHERE tgname='conversation_member_starts_read'
) AS needs_members_start_read_in_timu \gset
\if :needs_members_start_read_in_timu
\ir migrations/0009_members_start_read_in_timu.sql
\endif
SELECT EXISTS (
    SELECT FROM information_schema.columns
    WHERE table_schema='public' AND table_name='call_invitation' AND column_name='expires_at' AND column_default IS NOT NULL
) AS needs_ring_in_timu \gset
\if :needs_ring_in_timu
\ir migrations/0010_ring_in_timu.sql
\endif
SELECT to_regclass('public.device') IS NULL AS needs_devices \gset
\if :needs_devices
\ir ../crates/devices/migrations/0001_devices.sql
\endif
SELECT NOT EXISTS (
    SELECT FROM information_schema.columns WHERE table_schema='public' AND table_name='device' AND column_name='ed25519'
) AS needs_device_keys \gset
\if :needs_device_keys
\ir ../crates/devices/migrations/0002_identity_keys.sql
\endif
SELECT EXISTS (
    SELECT FROM pg_trigger WHERE tgname='device_set_timestamps'
) AS needs_no_timestamp_trigger \gset
\if :needs_no_timestamp_trigger
\ir ../crates/devices/migrations/0003_no_timestamp_trigger.sql
\endif
