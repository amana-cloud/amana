-- Account devices are kept in Amana's own database: their former table here is no longer used.
-- CASCADE removes only the keys of other tables that pointed to it.
DROP TABLE IF EXISTS device CASCADE;
DROP FUNCTION IF EXISTS device_set_timestamps();
