# Configuration

Every setting Amana reads. The development values are in `compose.yaml` (the sync service)
and in `client/.env.example` (the web app).

## Sync service

Read from the environment when the service starts (`sync/src/config.rs`; the identity provider and
the tokens in `crates/identity/src/config.rs`).

### Identity provider

issuerd or Keycloak: set the `ISSUERD_*` variables or the `KEYCLOAK_*` ones, not both.

| Variable | Required | Meaning |
| --- | --- | --- |
| `ISSUERD_URL` or `KEYCLOAK_URL` | one of them | Where the sync service reaches the identity provider, on the private network. |
| `ISSUERD_REALM` / `KEYCLOAK_REALM` | yes | The realm holding the organization's people and groups. |
| `ISSUERD_SYNC_CLIENT_ID` / `KEYCLOAK_SYNC_CLIENT_ID` | yes | The sync service's own client (client credentials): in the master realm for issuerd, in the realm itself for Keycloak (see [Keycloak](#keycloak)). |
| `ISSUERD_SYNC_CLIENT_SECRET` / `KEYCLOAK_SYNC_CLIENT_SECRET` | yes | Its secret. |
| `OIDC_ISSUER` | no | The issuer as people's browsers see it, written in their tokens. Defaults to the provider's URL followed by `/realms/` and the realm; set it when browsers reach the provider at another address. |
| `OIDC_AUDIENCE` | yes | The audience a token must carry to be accepted: the web app's client id. |
| `OIDC_JWKS_URL` | no | Where the signing keys are read. Defaults to the realm's `protocol/openid-connect/certs`. |

### Mail server

The mail server is optional. With it, the instance offers mail, the calendar and contacts. Without
it (`STALWART_URL` and `STALWART_ADMIN` unset), the sync service keeps the identity alone: signing
in, the directory, people and groups, for the apps the instance does offer, such as Timu. The
routes about mailboxes (delegates, departures, storage, aliases, domains), the calendar, remote
images, unsubscribing and `/jmap` then answer 404.

| Variable | Required | Meaning |
| --- | --- | --- |
| `STALWART_URL` | for mail | The mail server's HTTP, on the private network. |
| `STALWART_ADMIN` | with `STALWART_URL` | A mail server administrator, for its management API: `user:password`, or an API key (see [Production](../README.md#production)). |
| `MAIL_DOMAIN` | yes | The organization's main domain: everyone's address is `username@MAIL_DOMAIN`, with or without mail. |
| `MILTER` | no, with `STALWART_URL` | `host:port` of the antivirus milter the mail server calls on every message, received or sent. |
| `SEND_LIMIT` | no | Messages each account may send in an hour, from the web app or a mail client. Defaults to 100; `0` lifts the limit. |

### Modules

| Variable | Required | Meaning |
| --- | --- | --- |
| `TIMU_URL` | when Timu is deployed | Timu's address on the private network. Set, the instance offers Timu. |
| `TIMU_PUBLIC_URL` | no, with `TIMU_URL` | Timu's address as the apps reach it, when it is not under Amana's own (`/timu`): given to them in `/api/instance` as `timuUrl`. |

### Reconciliation

| Variable | Required | Meaning |
| --- | --- | --- |
| `SYNC_INTERVAL` | no | Seconds between two full rounds, besides those the webhooks trigger. Defaults to 30. |
| `WEBHOOK_LISTEN` | no | `address:port` issuerd's webhooks are received on. Without it, only the rounds run. Keycloak sends none: leave it unset. |
| `WEBHOOK_SECRET` | with `WEBHOOK_LISTEN` | The secret the webhooks are signed with. |
| `WEBHOOK_TLS_CERT`, `WEBHOOK_TLS_KEY` | no, together | A certificate and key to receive the webhooks over HTTPS. |

### Backend API and relay

| Variable | Required | Meaning |
| --- | --- | --- |
| `API_LISTEN` | no | `address:port` of `/api` and `/jmap`. Without it, the service only reconciles. |
| `AMANA_DATABASE_URL` | for device management and sessions | PostgreSQL connection to Amana's own database, for `/api/me/devices` and the sign-in's sessions. The service creates and updates its tables at startup, so the role must own the database. The Timu service can be offline. |
| `API_TRUSTED_PROXIES` | no | Comma-separated addresses of the proxies in front, whose `X-Forwarded-For` is believed. |
| `WEB_URL` | no | The web app's address, when it is served at an address of its own rather than this service's: it may call the API from there (CORS), and is sent back there after signing in. |

`GET /api/instance` answers without a token with the issuer and the web app's client id
(`OIDC_ISSUER`, `OIDC_AUDIENCE`): the mobile app, given only Amana's address, signs in with them.
When the service signs people in itself, it adds `signIn: { version: 1, path: "/api/auth", password }`
and `publicUrl`, Amana's address as `PUBLIC_URL` gives it. The desktop and mobile apps, given
another address of the service such as its own port behind the proxy, go there instead, when it
answers and gives the same address; the web app is already served there.
With Amana's database, it gives the instance's settings too, as an administrator set them in the
administration (`PUT /api/admin/settings`): its name, in `name`, which the apps show in place of
the address, and its logo, in `logoUrl`, an HTTPS address.
It also names the apps the instance offers, in `modules`: `mail`, `calendar` and `contacts` with
the mail server, `timu` with `TIMU_URL`. An instance with Timu alone answers `"modules": ["timu"]`.
With `TIMU_PUBLIC_URL`, it gives in `timuUrl` where the apps call Timu.

### Signing in through the sync service

The sync service can sign people in itself (a backend for frontend): it is then the identity
provider's client, keeps the provider's tokens, and gives the apps that use it a session token
they send as a bearer token, under `/api/auth` (see `crates/sessions`). The web app uses it when it
is offered; the desktop app is to follow, and the mobile app's way back is still to be settled. The identity
provider then needs one redirect URI, `PUBLIC_URL` followed by `/api/auth/callback`, whatever the
apps. Set the four variables together, with `API_LISTEN` and `AMANA_DATABASE_URL`:

| Variable | Meaning |
| --- | --- |
| `PUBLIC_URL` | Amana's address as the browser opens it, `https://` (plain `http://` only for `127.0.0.1` or `localhost`). The web app is sent back to it after signing in, or to `WEB_URL` when set. |
| `OIDC_LOGIN_CLIENT_ID`, `OIDC_LOGIN_CLIENT_SECRET` | The confidential client the service signs people in as (`amana-sessions` in the development realm). |
| `SESSION_KEY` | 32 random bytes in base64 (`openssl rand -base64 32`), kept outside the database: the provider's tokens are sealed with it there. Changing it ends every session. |

At start, the service gives that client the claims and scopes of the web app's client, and the
web app's client as an audience: its tokens are accepted wherever the web app's are.

## Web app

Read by Vite when it builds or serves the app: in development from `client/.env.development`
(copied from `client/.env.example`), in a build from the environment at build time.

| Variable | Meaning |
| --- | --- |
| `VITE_OIDC_ISSUER` | The identity provider's issuer, as the browser reaches it. |
| `VITE_OIDC_CLIENT_ID` | The web app's client id in the realm (the sync service's `OIDC_AUDIENCE`). |
| `VITE_OIDC_ACCOUNT_URL` | Optional: the provider's page where people change their password and see their sessions, linked from the account panel. |
| `VITE_API_URL` | Optional: the sync service's address, when the app is served at an address of its own. |
| `VITE_TIMU_URL` | Optional: Timu's address, when the app is served at an address of its own. Defaults to `VITE_API_URL`. |

Without them, signing in cannot reach the identity provider. When the sync service signs people in
itself (`signIn` in `/api/instance`), the app signs in through it instead, and needs neither its
address registered at the provider nor the provider's CORS: sessions opened before keep working
until they end.

The app calls `/api` and `/jmap` on its own origin. In development, Vite passes both on to the sync
service on port 8590; in production, the TLS proxy does. Served at an address of its own, it calls
the sync service at `VITE_API_URL` and Timu at `VITE_TIMU_URL` instead, which then need its address
as `WEB_URL`; the app's Content-Security-Policy allows those two addresses.

## Database

Amana needs a PostgreSQL server (tested with PostgreSQL 18). Each service that stores data has a
database and a role of its own on it, and reaches no other: issuerd, the sync service (`amana`,
for the account devices, through `AMANA_DATABASE_URL`), [Timu](../timu/README.md) and the mail
server.

In the development stack (`compose.yaml`), `postgres-setup` makes them at every start, from
`DATABASES`: `name:password`
pairs, space-separated, each name being both the role and the database it owns. What exists is kept,
what is missing is created, and each role's password is set to the one given. A service that needs a
database adds itself there and waits for `postgres-setup` to complete. On a server of your own, make
the same databases and roles once, by hand or with `script/setup-postgres.sh` (it reads `DATABASES`, and the
usual `PGHOST`, `PGUSER` and `PGPASSWORD`).

## Object storage

Amana needs an S3-compatible object storage for files, of your choosing in production; the
development stack runs [RustFS](https://github.com/rustfs/rustfs). Each service that stores files
has a bucket of its own.

In the development stack, `rustfs-setup` makes the buckets at every start, from `BUCKETS`
(space-separated names), with the credentials in `S3_ACCESS_KEY` and `S3_SECRET_KEY` and the
storage at `S3_URL`: what exists is kept, what is missing is created. On a storage of your own, make
the same buckets once, by hand or with `script/setup-rustfs.sh`.

## Mail server storage

`config/stalwart/config.json` tells the mail server where its data lives: the `stalwart` database, which
holds its mailboxes, the search index, accounts and settings. The rest of its configuration lives
there too, set by the sync service at each start. On a server of your own, give it your database's
host and the `stalwart` role's password.

The messages themselves, attachments included (an attachment is part of its message), are kept in
an S3 bucket. The mail server reads where at start only, and moves no message from one storage to
another: `script/setup-stalwart.sh` sets it before the server first starts, by starting it in recovery mode
on its database for the time of one request. It runs in the mail server's image, with
`config/stalwart/config.json`, and reads:

| Variable | Meaning |
| --- | --- |
| `S3_URL` | The storage's address. |
| `S3_REGION` | Its region; `us-east-1` when unset. |
| `S3_BUCKET` | The bucket, which must exist. |
| `S3_ACCESS_KEY` | The access key. |

The mail server itself reads the secret key from its own `S3_SECRET_KEY`, at run time: it is not
stored in its database. The script leaves a server already set up alone, and refuses one that keeps
its messages elsewhere (in another bucket, or in its database once it has accounts), as they would
become unreadable: start such a development stack over (`docker compose down -v`).

Its search uses PostgreSQL's full-text search, which needs `config/postgres/stalwart.sql` run on the
`stalwart` database as a superuser (`postgres-setup` does it in the development stack). The mail
server indexes a message in the language it detects in it, but searches in the one it detects in
the query, English for most short queries: a search of a few French words would find nothing. The
script makes every language split words the same way, without stemming, so that a search finds the
words of a message whatever its language. A prefix search (`messag*`) finds the other forms of a
word.

A search finds an address by the full address (`from:camille@amana.test`), by a part of it such
as its domain (`from:amana.test`, since the mail server's version 1.2.2), or by a word of the name
shown with it (`from:camille`).

## Identity provider

`config/issuerd/issuerd.toml` and `config/issuerd/provision.yaml` set up the development realm: the web app's
client, the sync service's client, the `amana-admin` role, the webhooks and a few people and
groups. issuerd stores them in its PostgreSQL database (`[storage.postgres]`). On PostgreSQL,
issuerd does not make its `master` realm by itself, as it does on SQLite: the provision file
defines it, with its realm-management roles and its `admin` user, and the sync service's client
lives there. `config/keycloak/amana-realm.json` sets up the same realm in Keycloak, for the stack of
`docker-compose.keycloak.yml`. Their secrets and passwords are for development only.

### Keycloak

Keycloak 24 or later, for its user profile and the subgroup counts the sync reads (tested with
26.8). The realm needs:

- **The web app's client**: public, standard flow with PKCE (`S256`), its address as redirect URI
  and web origin, and as post-logout redirect URI. Its id is `OIDC_AUDIENCE`.
- **The sync service's client**: confidential, service accounts on, the standard flow off. Its
  service account holds these roles of the realm's `realm-management` client: `view-users`,
  `manage-users`, `view-realm`, `manage-realm`, `view-clients`, `manage-clients`. Recent Keycloak
  versions also ask the admin API's callers for the `kc-admin-api` client scope: where the realm
  has it, make it one of the client's default scopes, or the sync is refused (401).
- **The sign-in client**, if the sync service signs people in (`OIDC_LOGIN_CLIENT_ID`), which
  the mobile app needs, as it signs in through the sync service only:
  confidential, standard flow with PKCE (`S256`), direct access grants on (the desktop and mobile
  apps sign in with a password through it; off, the sync service sees it at start and they sign
  in on the provider's page), `PUBLIC_URL` followed
  by `/api/auth/callback` as its redirect URI and `PUBLIC_URL/` as its post-logout redirect URI,
  `offline_access` among its optional scopes. A realm imported before has no such client: create it
  in the admin console.
- **The `amana-admin` realm role**, given to the organization's administrators.

At start, the sync adds what the web app's tokens need to its client: the client itself as
audience (Keycloak leaves it out of access tokens), the realm roles in userinfo, where the web app
reads them, and the groups by name, and gives the client the mail server's scopes
(`urn:ietf:params:oauth:scope:mail`, `…:calendars`, `…:contacts`), made client scopes of the realm
when missing: the apps ask for them, and the mail server refuses a token without one. It also declares its two user attributes in the realm's user
profile, seen and changed by admins only (`amana_delegates`, `amana_departure`): Keycloak drops
attributes the profile does not declare.

Keycloak requires a first and a last name by default, while Amana leaves both optional: a person
added without one is asked for it when they first sign in. To spare them, make both optional in
the realm's user profile, as the development realm does.

Amana's sign-in page is `config/keycloak/themes/amana`, a login theme over Keycloak's own: copy the
directory into Keycloak's `themes/`, and make `amana` the realm's login theme. The name beside the
mark is the realm's HTML display name. To make the page the organization's own, replace
`login/resources/img/logo.svg` (the mark, also the tab's icon) and change the colors at the top of
`login/resources/css/amana.css`.

A mapper the sync added and an admin changed afterwards is kept as it is: the sync says so at
start and goes on.

Keycloak sends no webhooks: the sync follows changes made in its console at each round
(`SYNC_INTERVAL`), and those made through Amana at once.
