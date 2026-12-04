-- Only active calls are kept. Each new call gets a fresh room name.
CREATE TABLE active_call (
    conversation_id uuid PRIMARY KEY REFERENCES conversation(id) ON DELETE CASCADE,
    id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid()
);
