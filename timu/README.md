# Timu HTTP API

Use the Amana bearer token for every route except `GET /timu/health`.
`GET /timu/me` returns the signed-in user's ID.

| Method and path | Request or result |
| --- | --- |
| POST /timu/conversations | `{"kind":"direct","members":["user-id"]}` opens a private conversation. Returns 201 on creation or 200 when the same people already share one. |
| POST /timu/conversations | `{"kind":"channel","name":"Support","visibility":"private","members":["user-id"]}` creates a named channel and returns 201. |
| GET /timu/conversations | Lists the caller's conversations with their IDs, names and members. |
| GET /timu/conversations/public | Lists public channels the caller can join, with ID and name. |
| POST /timu/conversations/{id}/join | Join a public channel. Repeated joins return the same membership. |
| PATCH /timu/conversations/{id} | The creator can change `visibility` and add colleagues with `add_members`. Both fields are optional. |
| POST /timu/conversations/{id}/messages | Send UTF-8 text with `{"body":"Salut Léa"}`. Add `"parent_id":"019ac8cc-7467-7de1-87e3-f137ebdf0c64"` to reply to a top-level message in this conversation. Add `"attachments":["…"]` to carry files sent with the route below; the text may then be empty. Returns the stored message with status 201. |
| POST /timu/conversations/{id}/attachments?name=devis.pdf | Sends a file to the conversation: the request's body, of its `Content-Type`. Returns `{"id","name","content_type","size"}` with status 201, 413 over 25 MB, 422 when the antivirus finds a threat. |
| GET /timu/conversations/{id}/attachments/{attachment} | A file of the conversation, to its members. PNG, JPEG, GIF and WebP images are served to be shown, other files to be downloaded, none of them run on the page's origin. |
| GET /timu/conversations/{id}/messages | Lists the conversation's top-level messages. Each includes the author's subject, the timestamp in Unix milliseconds (`created_at_ms`), and its thread's `reply_count` and `last_reply_at_ms`. |
| GET /timu/conversations/{id}/messages/{root}/replies | The thread: the top-level message, then its replies, oldest first. |
| POST /timu/conversations/{id}/messages/{root}/read | The thread was seen: clears the caller's notifications of its replies. Returns 204. |
| POST /timu/conversations/{id}/messages/{message}/reactions | `{"emoji":"👍","active":true}` puts an emoji on a message, `"active":false` takes the caller's off. Returns 204. Messages list theirs as `reactions`: `[{"emoji","subjects"}]`. |
| POST /timu/conversations/{id}/read | `{"message_id":"…"}` marks the conversation read up to that message, and clears the caller's notifications it covers. Returns 204. |
| GET /timu/unread | The caller's conversations with unread messages: `{"conversation_id","unread","mentions"}`. |
| GET /timu/notifications | The caller's notifications, newest first (50, `?before=` for more), read ones included. |
| POST /timu/notifications/read | `{"ids":["…"]}` marks those notifications read, `{}` all of them. Returns 204. |
| GET /timu/events | The caller's changes as they happen, as server-sent events. See below. |

A message can name members with `"mentions":["user-id"]`: each gets a `mention` notification.
A reply gives a `reply` notification to the thread's author and to those who replied before.
In a direct conversation, every other member gets a `direct` notification of each message.
Someone who joins a conversation starts with its history read.

`GET /timu/events` streams what changes in the caller's conversations, each event named by its
kind and carrying only identifiers, to read again through the routes above:

| Event | Data | When |
| --- | --- | --- |
| `message` | `conversation_id`, `message_id`, and `parent_id` for a reply | A message was sent. |
| `reaction` | `conversation_id`, `message_id` | An emoji was put on a message or taken off. |
| `conversation` | `conversation_id` | A conversation was opened, joined, or its settings or members changed. |
| `read` | `conversation_id`, absent for notifications | The caller read something, in another tab or device. |
| `resync` | `{}` | Some events may have been missed: read everything again. |

Members hear of a change once it is committed, whichever instance of Timu they are connected to:
changes go through PostgreSQL's `NOTIFY` on the `timu` channel. A quiet stream gets a comment every
20 seconds. The stream ends after five minutes, and the caller's token is checked again when it is
opened again; what changed in between is not replayed, so a client reads everything again after
opening a new stream. A proxy in front of Timu must pass the stream as it comes, without buffering it.

Messages are limited to 16 KiB of UTF-8 text and 10 attachments. An attachment is the uploader's
alone until a message carries it, and is removed after a day if none does. Messages list theirs as
`attachments`.

Messages are limited to 16 KiB of UTF-8 text. Only members can read or post in a conversation.
Channels default to `private`. A `public` channel is discoverable by anyone signed in to the organization.
Joining grants access to the full history. Making a channel private keeps its current members.
Channels created before visibility settings stay private and have no recorded creator.
The caller is included automatically. Member IDs come from sync's directory.
Conversation and message IDs are UUIDv7 strings generated by PostgreSQL 18.
Lists return up to 50 entries, highest ID first. Pass the last ID as `?before=...` for the next page.

Compose sets up Timu's PostgreSQL database for development. For a separate deployment, run
`psql -X -v ON_ERROR_STOP=1 -f timu/setup.sql` as Timu's role in its own database, then point
`TIMU_DATABASE_URL` at that database. The API listens on `TIMU_LISTEN` (default `127.0.0.1:8591`)
and uses `SYNC_URL` (default `http://127.0.0.1:8590`).

Attachments are kept in an S3 bucket: `TIMU_S3_URL`, `TIMU_S3_BUCKET`, `TIMU_S3_REGION` (default
`us-east-1`), `TIMU_S3_ACCESS_KEY` and `TIMU_S3_SECRET_KEY`. Without `TIMU_S3_BUCKET`, attachments are
refused. With `TIMU_CLAMD` (clamd's `host:port`), every file is scanned before it is stored.

From the repository root, run `python3 scripts/seed-timu.py` to populate the local development accounts
with five public and private channels and their message histories.

To exercise the API against a fresh database, set `TIMU_TEST_DATABASE_URL` to an empty disposable
PostgreSQL database and run `cargo test -p amana-timu -- --ignored`.
