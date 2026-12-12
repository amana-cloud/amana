BEGIN;

-- The devices code sets updated_at itself when it changes a device.
DROP TRIGGER device_set_timestamps ON device;
DROP FUNCTION device_set_timestamps();

COMMIT;
