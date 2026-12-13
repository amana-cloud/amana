-- Who may post in a channel: everyone, or its managers only (an announcement channel), the others
-- answering in threads.
ALTER TABLE conversation
    ADD COLUMN posting text NOT NULL DEFAULT 'everyone' CHECK (posting IN ('everyone', 'managers')),
    ADD CHECK (kind = 'channel' OR posting = 'everyone');
