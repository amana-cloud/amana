-- The instance's settings, given in the administration, one column each: a single row, made the
-- first time one is given (sync/src/instance.rs keeps it single).
CREATE TABLE settings (
    -- What the apps call the server, in place of its address; none, they show the address.
    name text,
    -- The organization's logo, as the apps show it beside the name; none, they show its initials.
    logo_url text
);
