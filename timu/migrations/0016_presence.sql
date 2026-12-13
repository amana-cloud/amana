-- Who is around: when each person's app last said they were active, whether they chose to appear
-- away, and the status they set (an emoji and a few words, until a time).
CREATE TABLE presence (
    subject text PRIMARY KEY CHECK (subject <> ''),
    seen_at timestamptz,
    away boolean NOT NULL DEFAULT false,
    status_emoji text NOT NULL DEFAULT '' CHECK (length(status_emoji) <= 32),
    status_text text NOT NULL DEFAULT '' CHECK (char_length(status_text) <= 100),
    status_until timestamptz
);
