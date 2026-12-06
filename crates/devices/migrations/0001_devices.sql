BEGIN;

CREATE TABLE device (
    subject text NOT NULL,
    id uuid NOT NULL,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (subject, id)
);

CREATE FUNCTION device_set_timestamps() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.updated_at := NEW.created_at;
    ELSE
        NEW.created_at := OLD.created_at;
        NEW.updated_at := greatest(OLD.updated_at, clock_timestamp());
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER device_set_timestamps BEFORE INSERT OR UPDATE ON device
    FOR EACH ROW EXECUTE FUNCTION device_set_timestamps();

COMMIT;
