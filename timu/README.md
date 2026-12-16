# Timu HTTP API

The client routes use the Amana bearer token. Health is public and the LiveKit webhook authenticates with its own signature.
`GET /timu/me` returns the signed-in user's ID, `admin` when they administer the organization, and `encryption` when they may encrypt conversations end to end.

| Method and path | Request or result |
| --- | --- |
| POST /timu/conversations | `{"kind":"direct","members":["user-id"]}` opens a private conversation. Returns 201 on creation or 200 when the same people already share one. Add `"encrypted":true` to open it encrypted end to end, for good; asked of the one they already share, it is encrypted from now on. |
| POST /timu/conversations | `{"kind":"channel","name":"Support","description":"…","visibility":"private","members":["user-id"]}` creates a named channel, its creator its manager, and returns 201. A private channel is created encrypted end to end, for good, with `"encrypted":true`; a public one never is: 400. |
| GET /timu/search?q=texte | Searches the text of messages and replies in conversations the caller belongs to. Matches a literal substring regardless of case; encrypted messages, which Timu cannot read, are not searched. Each result includes the conversation, message and parent IDs, author, timestamp and an excerpt. Returns up to 25 matches newest first. Pass the last message ID as `before` for the next page. |
| GET /timu/conversations | Lists the caller's conversations with their IDs, names, `description`, `archived`, members and `managers`, and `encrypted`, with who encrypted it (`encrypted_by`) and when (`encrypted_at_ms`), for the apps to say so where it happened. |
| GET /timu/conversations/public | Lists public channels the caller can join, not archived, with ID, name and description. |
| GET /timu/admin/channels | Every channel, private ones included, for the organization's administrators (403 to others): ID, name, description, visibility, `archived`, `member_count`, and whether the caller is a `member`. |
| GET /timu/conversations/{id} | One conversation, as listed above, to its members; a channel to the organization's administrators too. |
| POST /timu/conversations/{id}/join | Join a public channel. Repeated joins return the same membership. |
| PATCH /timu/conversations/{id} | A channel's managers, and the organization's administrators (members or not), change `name`, `description`, `visibility` and `posting` (`everyone`, or `managers` for an announcement channel), add colleagues with `add_members`, take people out with `remove_members`, name managers among the members with `add_managers` and `remove_managers`, and archive it or bring it back with `archived`. Every field is optional. An archived channel answers 409 to any other change until `"archived":false` brings it back. A direct conversation is managed by nobody. |
| POST /timu/conversations/{id}/leave | A member leaves a channel: 204. A direct conversation is not left: 400. |
| POST /timu/conversations/{id}/encryption | A member encrypts a private conversation end to end, for good: what was said before stays as it was, what is said from now on is encrypted. It answers the conversation with `"encrypted":true`, `encrypted_by` and `encrypted_at_ms`, for the apps to say so where it happened; already encrypted, it stays as it is. 409 for a public channel or an archived one, 404 to anyone else and when encryption is not offered. |
| DELETE /timu/conversations/{id} | An administrator of the organization deletes a channel, with its messages, reactions, notifications and files: 204. 403 to anyone else. |
| POST /timu/conversations/{id}/messages | Send UTF-8 text with `{"body":"Salut Léa"}`. Add `"parent_id":"019ac8cc-7467-7de1-87e3-f137ebdf0c64"` to post in that message’s thread. Use `reply_to_id` to quote a message in the current conversation or thread. The response includes the original author and excerpt in `quote`. Add `"attachments":["…"]` to carry files sent with the route below; the text may then be empty. In an encrypted conversation, send `{"encrypted":{…},"franking_tag":"…"}` instead of `body`: the message as the sender's device encrypted it, Matrix's `m.room.encrypted` content with `"algorithm":"m.megolm.v1.aes-sha2"`, at most 64 KiB, and its franking tag (below); text is refused there, as an encrypted message is in any other. Messages read back carry it as `encrypted`, with an empty `body`, and so does the `quote` of a reply to one. Returns the stored message with status 201. |
| POST /timu/conversations/{id}/attachments?name=devis.pdf | Sends a file to the conversation: the request's body, of its `Content-Type`. Returns `{"id","name","content_type","size"}` with status 201, 413 over 25 MB, 422 when the antivirus finds a threat. |
| GET /timu/conversations/{id}/attachments/{attachment} | A file of the conversation, to its members. PNG, JPEG, GIF and WebP images are served to be shown, other files to be downloaded, none of them run on the page's origin. |
| GET /timu/conversations/{id}/messages | Lists the conversation's top-level messages. Each includes the author's subject, the timestamp in Unix milliseconds (`created_at_ms`), and its thread's `reply_count` and `last_reply_at_ms`. |
| GET /timu/conversations/{id}/messages/{root}/replies | The top-level message followed by its replies, oldest first, up to 500 entries. An optional `from` reply ID starts the reply list at that ID and keeps the top-level message. |
| PATCH /timu/conversations/{id}/messages/{message} | `{"body":"…"}`, or `{"encrypted":{…},"franking_tag":"…"}` in an encrypted conversation: its author changes a message's text. It answers the message, with `edited_at_ms`. 403 to anyone else. |
| DELETE /timu/conversations/{id}/messages/{message} | Its author deletes a message, and in a channel the organization's administrators: its text, files, reactions and notifications go. It stays, emptied and marked `deleted`, while its thread has replies; otherwise it leaves the history. 204. |
| POST /timu/conversations/{id}/messages/{root}/read | The thread was seen: clears the caller's notifications of its replies. Returns 204. |
| POST /timu/conversations/{id}/messages/{message}/reactions | `{"emoji":"👍","active":true}` puts an emoji on a message, `"active":false` takes the caller's off. Returns 204. Messages list theirs as `reactions`: `[{"emoji","subjects"}]`. |
| POST /timu/conversations/{id}/read | `{"message_id":"…"}` marks the conversation read up to that message, and clears the caller's notifications it covers. Returns 204. |
| PATCH /timu/conversations/{id}/preferences | A member chooses how they hear the conversation: `{"notify":"all"}` (every message), `"mentions"` (mentions and replies where they wrote), `"none"`, or `"default"` (every message of a direct conversation, the mentions of a channel); `{"muted":true}` hears nothing of it. 204. Their conversations list `notify` and `muted`. |
| GET /timu/do-not-disturb | When the person is not to be disturbed: `{"paused_until_ms","schedule":{"from":"22:00","to":"08:00","days":[1,2,3,4,5],"zone":"Europe/Paris"}}`, each null when unset. |
| PUT /timu/do-not-disturb | The same, to change it: 204. Notifications are still kept; the apps keep them silent meanwhile. |
| POST /timu/presence | The person's app says they are using it: active for the next two and a half minutes. Apps say so every minute while someone uses them. 204. |
| GET /timu/presence | The person's colleagues and themselves: `{"subject","active","status"?:{"emoji","text","until_ms"}}`, for those Timu knows of. Someone who chose to appear away is not active; a status past its end is gone. |
| PUT /timu/me/status | `{"emoji":"🌴","text":"En congé","until_ms":null}` sets the person's status: an emoji, at most 100 characters, until a time or not. 204. |
| DELETE /timu/me/status | Clears it. 204. |
| PUT /timu/me/away | `{"away":true}`: the person appears away whatever their apps say, until `false`. 204. |
| GET /timu/emoji | The organization's own emojis: `[{"name","uploader_subject"}]`, by name. |
| POST /timu/emoji?name=shipit | Adds one: the request's body, a PNG, JPEG, GIF or WebP image of at most 128 KB, under a name of lowercase letters, digits, `_`, `+` or `-`. Scanned like attachments. 201; 409 when the name is taken. Messages and reactions name it `:shipit:`. |
| GET /timu/emoji/{name} | Its image, to anyone signed in. |
| DELETE /timu/emoji/{name} | Whoever added it, or an administrator of the organization, takes it off: 204. |
| GET /timu/unread | The caller's conversations with unread messages: `{"conversation_id","unread","mentions"}`. |
| GET /timu/notifications | The caller's notifications, newest first (50, `?before=` for more), read ones included. |
| POST /timu/notifications/read | `{"ids":["…"]}` marks those notifications read, `{}` all of them. Returns 204. |
| GET /timu/events | The caller's changes as they happen, as server-sent events. See below. |

A message can name members with `"mentions":["user-id"]`: each gets a `mention` notification.
It can also name the directory's groups with `"groups":["group-id"]` (those of their members in the
conversation), everyone in it with `"broadcast":"channel"`, or those of them around with
`"broadcast":"here"`: each of them gets a `mention` notification too, at any level but nothing or muted.
A reply gives a `reply` notification to the thread's author and to those who replied before.
A member who hears every message of a channel gets a `message` notification of each one; one who
muted a conversation, or hears nothing of it, gets none.
In a direct conversation, every other member gets a `direct` notification of each message.
Someone who joins a conversation starts with its history read.

`GET /timu/events` streams what changes in the caller's conversations, each event named by its
kind and carrying only identifiers, to read again through the routes above:

| Event | Data | When |
| --- | --- | --- |
| `message` | `conversation_id`, `message_id`, and `parent_id` for a reply | A message was sent. |
| `reaction` | `conversation_id`, `message_id` | An emoji was put on a message or taken off. |
| `conversation` | `conversation_id` | A conversation was opened, joined, or its settings or members changed. |
| `call` | `conversation_id` | The active call started or ended. |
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
An archived channel is read only: sending a message, a reaction, a file or typing answers 409.
In a channel whose `posting` is `managers`, only its managers and the organization's administrators
post messages; the other members answer in threads, a top-level message answering 403.
Someone taken out of a conversation, or who leaves it, hears a `conversation` event of it once.
Channels default to `private`. A `public` channel is discoverable by anyone signed in to the organization.
Joining grants access to the full history. Making a channel private keeps its current members.
Channels created before visibility settings stay private and have no recorded creator.
The caller is included automatically. Member IDs come from sync's directory.
Conversation and message IDs are UUIDv7 strings generated by PostgreSQL 18.
Lists return up to 50 entries, highest ID first. Pass the last ID as `?before=...` for the next page.

Timu keeps its data in its own PostgreSQL database, set by `TIMU_DATABASE_URL`, whose role owns it.
At startup it brings its tables up to date from `timu/migrations`, recording each migration it ran;
a database set up by the former `setup.sql` is taken over as it is. The API listens on `TIMU_LISTEN` (default `127.0.0.1:8591`)
and uses `SYNC_URL` (default `http://127.0.0.1:8590`). When the web app is served at an address of its
own, `WEB_URL` gives it, and Timu answers its calls from there (CORS).

Attachments are kept in an S3 bucket: `TIMU_S3_URL`, `TIMU_S3_BUCKET`, `TIMU_S3_REGION` (default
`us-east-1`), `TIMU_S3_ACCESS_KEY` and `TIMU_S3_SECRET_KEY`. Without `TIMU_S3_BUCKET`, attachments are
refused. With `TIMU_CLAMD` (clamd's `host:port`), every file is scanned before it is stored.

With `TIMU_ENCRYPTION=on`, a private conversation may be encrypted end to end, at its creation or by
a member since (Megolm, the keys shared between the members' devices through sync): what was said
before stays as it was, the server having read it. Leave it off until every app of the deployment reads
encrypted conversations. An encrypted conversation's messages and files are encrypted by their
senders' devices: Timu keeps the files nameless, untyped and unscanned, shows no text of the
messages in notifications nor quotes, and does not search them. Who wrote, when, in which thread,
who is mentioned and the reactions stay readable, as in Matrix. An encrypted channel stays private
and is managed by its managers alone: an administrator who added themselves would be given its keys.

Each encrypted message carries a franking tag, so that one who reads it can prove what its author
said when reporting it, and reveal nothing else of the conversation. Its sender's app puts a random
32-byte key, in base64, as `franking_key` in the message's content before encrypting it, and sends
the HMAC-SHA256, under that key, of the rest of the content as canonical JSON (members sorted by
name, no spaces), in base64, as `franking_tag`. Timu keeps the tag with the message, the one of its
latest text once changed. A report gives the decrypted content, key included: Timu recomputes the
tag and compares.

From the repository root, run `python3 script/seed-timu.py` to populate the local development accounts
with five public and private channels, direct conversations, a long history over several days, a
thread, reactions, a quoted message and a mention; each run leaves the last 80 minutes unread for moi
and camille.

To exercise the API against a fresh database, set `TIMU_TEST_DATABASE_URL` to an empty disposable
PostgreSQL database and run `cargo test -p amana-timu -- --ignored`.

## Calls in direct conversations

A direct conversation has at most one active call. Each call has a fresh room named
`timu-<call UUID>`. These routes use the same Amana bearer and membership check as chat.

| Method and path | Result |
| --- | --- |
| GET /timu/calls/incoming | Unexpired invitations for the signed-in member, including caller, conversation, call ID and expiry. |
| POST /timu/calls/{call}/dismiss | Silence this invitation for the signed-in member. Returns 204. |
| GET /timu/conversations/{id}/call | `{"enabled":true,"id":null}` when idle, otherwise the active call ID. |
| POST /timu/conversations/{id}/call | Start or return the active call and return its UUID as a JSON string. |
| POST /timu/conversations/{id}/call/{call}/join | A browser WebSocket URL and a participant token valid for admission for 60 seconds. |

Starting a call invites the other members for 30 seconds. An open Amana tab shows the
incoming call across apps and plays a ringtone when browser audio is allowed. Opening
the conversation, dismissing the alert, or joining the call silences that member's invitation
across tabs. Closing the room clears its invitations. A closed browser receives no push.

A `call` SSE event carries the conversation ID. Clients read the current call again after
an event or reconnect. Leaving disconnects only that participant. LiveKit closes an unused
room after 90 seconds, or after a short grace period for the last participant to reconnect.
LiveKit calls `POST /timu/livekit/webhook` with its signed event. Timu checks the signature and
body hash, removes the matching call on `room_finished`, and checks the room list every 30
seconds to recover missed closures. A failed room-list request leaves calls available.

Compose includes a loopback-only development server. To enable calls on an installation, set
`LIVEKIT_API_URL` (HTTP(S), reachable from Timu), `LIVEKIT_PUBLIC_URL` (WSS, reachable from
browsers), `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` on Timu. Leaving all four unset disables
calls. Configure the matching key and a new random secret on LiveKit. Disable room auto-creation
(`room.auto_create: false`) so old participant tokens cannot recreate closed rooms. Configure
the webhook URL above using Timu's reachable address. Only the server holds the signing secret.

Serve the web client over HTTPS for camera and microphone access. Publish the LiveKit signalling
endpoint over TLS, advertise a reachable media IP and allow the configured ICE UDP and TCP
ports. For networks that block UDP and permit outbound traffic only on TCP 443, configure
TURN/TLS on a reachable hostname with a trusted certificate and expose port 443. When the
embedded TURN server relays to an SFU on a private address, list the SFU address as a single-host
CIDR in `turn.allow_restricted_peer_cidrs`. Validate
from a second network with UDP blocked and check the selected ICE pair uses a relay and that
both participants receive media. See the [LiveKit deployment guide](https://docs.livekit.io/transport/self-hosting/deployment/).
