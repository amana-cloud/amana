-- Run with psql -v ON_ERROR_STOP=1 against a Timu database with the migrations applied.
BEGIN;
DO $$
DECLARE
    channel uuid;
    dm uuid;
    root uuid;
    reply uuid;
BEGIN
    INSERT INTO conversation (kind, name, directory_group_id) VALUES ('channel', 'Support', 'support') RETURNING id INTO channel;
    INSERT INTO conversation (kind, name) VALUES ('channel', 'Lunch');
    INSERT INTO conversation (kind) VALUES ('direct') RETURNING id INTO dm;
    INSERT INTO conversation_member VALUES (dm, 'alice'), (dm, 'lea'), (dm, 'paul');
    INSERT INTO message (conversation_id, author_subject, body) VALUES (dm, 'alice', 'Hello') RETURNING id INTO root;
    INSERT INTO message (conversation_id, author_subject, body, parent_id) VALUES (dm, 'lea', 'Hi', root) RETURNING id INTO reply;

    IF uuid_extract_version(dm) IS DISTINCT FROM 7 OR uuid_extract_version(root) IS DISTINCT FROM 7 THEN
        RAISE EXCEPTION 'expected generated UUIDv7 identifiers';
    END IF;

    BEGIN
        INSERT INTO conversation (kind, name) VALUES ('direct', 'Support');
        RAISE EXCEPTION 'a direct conversation accepted a channel name';
    EXCEPTION WHEN check_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO conversation (kind, name, directory_group_id) VALUES ('channel', 'Other', 'support');
        RAISE EXCEPTION 'a directory group has two channels';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO conversation_member VALUES (dm, 'lea');
        RAISE EXCEPTION 'duplicate member';
    EXCEPTION WHEN unique_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO message (conversation_id, author_subject, body, parent_id) VALUES (channel, 'alice', 'Other channel', root);
        RAISE EXCEPTION 'cross-conversation reply';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
    BEGIN
        INSERT INTO message (conversation_id, author_subject, body, parent_id) VALUES (dm, 'paul', 'Nested', reply);
        RAISE EXCEPTION 'nested reply';
    EXCEPTION WHEN foreign_key_violation THEN NULL;
    END;
END $$;
ROLLBACK;

BEGIN;
DO $$
DECLARE
    created timestamptz;
    modified timestamptz;
    device_id uuid := gen_random_uuid();
BEGIN
    INSERT INTO device (subject, id, name, created_at) VALUES ('model-test', device_id, 'Browser', '2020-01-01Z')
        RETURNING created_at, updated_at INTO created, modified;
    IF created <> '2020-01-01Z' OR modified <> created THEN RAISE EXCEPTION 'incorrect initial timestamps'; END IF;
    UPDATE device SET name = 'Desktop', created_at = now() WHERE id = device_id AND subject = 'model-test'
        RETURNING created_at, updated_at INTO created, modified;
    IF created <> '2020-01-01Z' OR modified <= created THEN RAISE EXCEPTION 'incorrect update timestamps'; END IF;
END $$;
ROLLBACK;
