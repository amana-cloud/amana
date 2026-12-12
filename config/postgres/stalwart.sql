-- Run by postgres-setup on the stalwart database, as the superuser, at every start.
--
-- The mail server indexes each message with the text search configuration of the language it
-- detects (french for a French message) but searches with the one it detects in the query, English
-- for most short queries: "Bienvenue sur Amana" is indexed as 'bienvenu' 'aman' and searched as
-- 'bienvenu' & 'sur' & 'amana', which finds nothing. Stalwart treats this as expected
-- (https://support.stalw.art/t/1370), and 1.2.4 still does it. Here every configuration it can name ("english", "french",
-- ...) is a copy of "simple", found before pg_catalog's in the role's search_path: index and query
-- split words the same way, whatever the language, without stemming.
DO $$
DECLARE
    config text;
BEGIN
    FOR config IN
        SELECT cfgname FROM pg_ts_config
        WHERE cfgnamespace = 'pg_catalog'::regnamespace AND cfgname <> 'simple'
    LOOP
        IF NOT EXISTS (
            SELECT FROM pg_ts_config WHERE cfgnamespace = 'public'::regnamespace AND cfgname = config
        ) THEN
            EXECUTE format('CREATE TEXT SEARCH CONFIGURATION public.%I (COPY = pg_catalog.simple)', config);
        END IF;
    END LOOP;
END
$$;

ALTER ROLE stalwart IN DATABASE stalwart SET search_path = public, pg_catalog;
