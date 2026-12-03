-- Run as the Timu role against its database. Migration 0001 creates all three tables atomically.
SELECT pg_advisory_lock(18267501);
SELECT to_regclass('public.conversation') IS NULL AS needs_schema \gset
\if :needs_schema
\ir migrations/0001_conversations.sql
\endif
