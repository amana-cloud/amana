# Architecture

Amana is five parts. Only the web app and the sync service are Amana's own code; the identity
provider, the mail server, the antivirus and the database are existing software that Amana
configures.

```
 browser ──► web app (client/, React)
               │ sign-in: OpenID Connect, in the browser
               │            │ /api (Amana's backend) and /jmap (mail)
               ▼            ▼
      identity provider ◄── sync service (sync/, Rust) ──► mail server ──► antivirus
     (issuerd or Keycloak)                                  (Stalwart)      (ClamAV)
              │
              ▼
          database
        (PostgreSQL)
```

## The parts

**Web app** (`client/`). A single-page React app: mail, calendar, contacts and the administration.
It signs people in with the identity provider (authorization code with PKCE) and keeps their access
token in the browser. It speaks JMAP to the mail server for mail, calendars and contacts, and calls
Amana's backend API for what JMAP does not cover (the administration, delegation, the
organization's directory).

**Sync service** (`sync/`). One Rust binary with three jobs:

1. *Reconciling.* Every person of the identity provider gets a mail account, every group a shared
   mailbox, every member access to their groups' mailboxes, every delegate access to the folders
   they were given. It runs on start, at each change the identity provider reports (webhooks), and
   every `SYNC_INTERVAL` seconds as a safety net. It also sets up the mail server once: the mail
   domain, the OpenID Connect directory the mail server checks tokens against, the antivirus milter,
   the limit on the messages each account sends in an hour.
2. *Backend API* (`/api`). The administration, the person's own delegation settings, and the
   organization's directory everyone may write to (the people still there and the shared mailboxes,
   with their addresses: nothing else of the identity provider). Admin routes check the person's
   token and the admin role, then act with the sync service's own rights on the identity provider:
   a person's token never reaches the provider's admin API.
3. *Relay* (`/jmap`). The mail server's only way in over HTTP. Requests go through as they came,
   streamed, with the person's own token; the relay reads no message and holds no rights of its
   own. It refuses passwords, so the mail server's administration, which shares the JMAP endpoint,
   cannot be reached from outside.

**Identity provider** (issuerd or Keycloak). Who the people and groups are, who is an administrator
(the `amana-admin` role), and the sign-in pages. The sync service reaches it through one Rust trait
(`crates/identity/src/directory.rs`), implemented for each (`issuerd.rs`, `keycloak.rs`): another provider can
be added by implementing that trait.

**Mail server** (Stalwart). Stores the mail, calendars and contacts, sends and receives over SMTP,
serves JMAP, and checks every request's token itself. Amana relies on its management API (JMAP,
`urn:stalwart:jmap`) to set accounts up, so it cannot be swapped for another server today.

**Antivirus** (ClamAV). Called by the mail server as a milter on every message: received over SMTP,
or sent from the web app.

**Database** (PostgreSQL). One server, with a database and a role of its own for each service that
needs one: issuerd, the sync service (`amana`, for the account devices), [Timu](../timu/README.md)
and the mail server, which keeps its mailboxes, search index and settings there. A service reaches its own database only, and never
reads another's tables.

**Object storage** (S3: RustFS in development). The files, one bucket for each service that stores
some: the mail server's messages, attachments included.

## A request, end to end

Opening a conversation:

1. The browser asks `/jmap` with the person's access token.
2. The relay passes the request on unchanged, adding the person's address in `X-Forwarded-For` so
   the mail server bans and rate-limits that address, not the relay's.
3. The mail server checks the token against the identity provider's keys and applies the person's
   rights: their own account, their groups' shared mailboxes, the folders delegated to them.

Adding a person from the administration:

1. The browser calls `POST /api/admin/users` with the admin's token.
2. The sync service checks the token, the admin role and that the admin is still enabled, checks
   that the address is free, then creates the person in the identity provider with its own rights.
3. The change wakes the reconciliation: the mail server gets the new account at once.

## What each part keeps

| Data | Kept by |
| --- | --- |
| People, groups, admin role, delegations, planned departures | Identity provider |
| Mail, folders, calendars, contacts, signatures, storage limits, aliases | Mail server |
| The person's filters and automatic reply | Mail server (one Sieve script, `amana`, written by the web app) |
| The "personal" mark on a folder | Mail server (folder metadata, written by the web app) |
| Reading settings, new mail notifications on or off, sender rules, reminders already shown | The browser (local storage) |
| The account devices, their published keys, the messages between devices | Amana's database (the sync service) |
| The sessions of the apps signed in through the sync service, the provider's tokens sealed | Amana's database (the sync service) |

Apart from the account devices (their keys and the messages between them) and the sessions of the
apps it signs in, in Amana's own database, the sync service keeps nothing of its own: everything it needs is read again from the
identity provider and the mail server on each round.
