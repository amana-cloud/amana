# Amana

Open-source webmail for an organization that hosts its own mail. People sign in
with the organization's identity provider (issuerd or Keycloak); nobody outside reads their messages.

> **Status: in development, not ready for production.** Amana runs locally on a development
> stack. Interfaces, configuration and stored data may still change without notice, and there is
> no upgrade path, backup procedure or production guide yet. Try it, read it, report what you
> find; do not trust it with an organization's mail for now.

The [documentation](docs/README.md) explains the architecture, the security model, the
configuration and the administration. To report a vulnerability, see [SECURITY.md](SECURITY.md);
to contribute, [CONTRIBUTING.md](CONTRIBUTING.md).

## How it fits together

```
 browser ──► client/ (React web app)
               │ sign-in (OpenID Connect)
               │            │ backend API, mail (JMAP)
               ▼            ▼
            issuerd ◄──── sync/ (Rust) ────►  Stalwart ──► ClamAV
       identity provider                     mail server    antivirus
```

| Part | Role |
| --- | --- |
| `client/` | The web app. Talks JMAP to the mail server, through the sync service, with the user's access token. See [client/README.md](client/README.md). |
| `sync/` | Keeps the mail server in step with the identity provider: an account for every user, a shared mailbox for every group. Also configures the mail server (mail domain, OIDC directory, antivirus, a limit on the messages each account sends in an hour) and the claims of the web app's tokens, and serves Amana's backend API (the administration: people, groups, access, temporary passwords, storage, aliases, the domains with the DNS records each needs, delegation and departures). It is also the mail server's only way in over HTTP: it relays `/jmap` as it came, streamed and with the person's own token, reading no message, and refuses passwords there, so the mail server's administration stays out of reach. The mail server is told to ban and rate-limit the address the relay names, the person's, not the relay's (behind a TLS proxy, give its address in `API_TRUSTED_PROXIES`); its HTTP must then be reachable from the sync service only. It also shares a person's folders with their delegates (never their personal ones), blocks signing in on a disabled account, and deletes a departed person's mailbox and account once their retention is over. The mail server is optional: without it, sync keeps the identity alone, and the instance offers only the apps it has, such as Timu (`modules` in `/api/instance`, see [docs/configuration.md](docs/configuration.md#mail-server)). The identity provider sits behind one Rust trait (`crates/identity/src/directory.rs`), implemented for issuerd and for Keycloak. |
| `crates/identity/` | The identity provider for Amana's Rust services: the directory trait and its issuerd and Keycloak implementations, the check of people's tokens, and the settings naming both. |
| `config/` | The configuration of the services around Amana, one folder each, mounted by `compose.yaml`: `issuerd/` (realm, web client, `amana-admin` role, development users and groups), `keycloak/` (the same realm for Keycloak, `docker-compose.keycloak.yml`, and Amana's sign-in page as a Keycloak login theme), `clamav/` (every message is scanned before it is accepted, received over SMTP or sent from the web app), `stalwart/`, `postgres/`, `livekit/`, and `helm/`, the Kubernetes chart. |
| `script/` | The stack's setup scripts (`setup-*.sh`, `generate-certs.sh`, run by `compose.yaml`), and the seeds: `seed-mail.ts` fills the development accounts with a few conversations, `seed-calendar.ts` their calendars around today with every case the calendar views draw, `seed-timu.py` their conversations in Timu. |

## Running it locally

Requirements: Docker with Compose, [Bun](https://bun.sh).

```sh
docker compose up -d            # database, mail server, identity provider, antivirus, sync
docker compose logs -f sync     # wait for the first sync to finish
bun script/seed-mail.ts        # optional: some mail to read (--reset starts over)
bun script/seed-calendar.ts    # optional: events around today for moi and camille (run again to move them)

cd client
cp .env.example .env.development # where the app finds the identity provider
bun install
bun run dev                     # http://127.0.0.1:5317
```

The first start of ClamAV downloads its signatures (about 300 MB) and can take a
few minutes.

issuerd keeps its data in PostgreSQL (the `postgres` service, not published on any port). A stack
started before that kept it in SQLite: issuerd starts over with new ids for the same people, which
the existing mailboxes would clash with. Start such a stack over with `docker compose down -v`,
which also deletes its mail.

Development accounts (all with the password `amana-dev`):

| User | Address | Group |
| --- | --- | --- |
| `moi` | moi@amana.test | `direction` |
| `camille` | camille@amana.test | `support` |
| `hugo` | hugo@amana.test | `support` |

Each group is also a shared mailbox (`direction@amana.test`, `support@amana.test`)
that its members can open.

Ports, all bound to `127.0.0.1`:

| Port | Service |
| --- | --- |
| 5317 | Web app (Vite dev server) |
| 8592 | Identity provider, admin console at `/admin/console` |
| 8580 | Mail server: JMAP and web admin, for development (the app goes through 8590) |
| 8590 | Sync service: backend API (`/api`) and the mail server's JMAP (`/jmap`), both also served by the Vite dev server |
| 2525 / 4650 | SMTP incoming / submission (TLS) |
| 9930 | IMAP (TLS), to compare with a regular mail client |

Port 8592 taken? Start the stack with another one for the identity provider,
and give the same to the app (`VITE_OIDC_ISSUER` in `client/.env.development`),
the seed script and the stack tests:

```sh
export ISSUERD_PORT=18592
docker compose up -d
bun script/seed-mail.ts
cd client && bun run test:e2e:stack   # starts the app with the matching issuer
```

To run the stack as an instance offering Timu alone, without the mail server, add its compose
file. The sync service then keeps the identity only, and the apps show Timu alone:

```sh
docker compose stop    # the full stack, if it runs: both use the same ports
docker compose -f compose.yaml -f docker-compose.timu-only.yml up -d
```

To run the stack on Keycloak instead of issuerd, add its compose file, and point the app at it
(`VITE_OIDC_ISSUER=http://keycloak.localhost:8592/realms/amana`):

```sh
docker compose stop    # the issuerd stack, if it runs: both use the same ports
docker compose -f compose.yaml -f docker-compose.keycloak.yml up -d
```

It is a compose project of its own (`amana-keycloak`), with its own mailboxes: the issuerd stack's
follow issuerd's ids, which Keycloak's would clash with. `docker compose start` brings the issuerd
stack back, once this one is stopped.

Its admin console is at `http://keycloak.localhost:8592/admin` (`admin` / `amana-dev`), and
`KEYCLOAK_PORT` plays the part of `ISSUERD_PORT`, for the seed script and the stack tests too:

```sh
KEYCLOAK_PORT=8592 bun script/seed-mail.ts
cd client && KEYCLOAK_PORT=8592 bun run test:e2e:stack
```

## Tests

```sh
cd client
bun run test:e2e          # what runs in the page alone: Chromium, Firefox, WebKit, mobile
bun run test:e2e:app      # against the running stack, on the fixtures (e2e/fixtures)
bun run test:e2e:stack    # against the running stack, with the accounts above
```

Details in [client/README.md](client/README.md#tests).

The sync service and the crates it shares have their own unit tests: `cargo test --workspace`.

Continuous integration (`.github/workflows/ci.yml`) runs the web app checks and build, the browser
tests in Chromium, the Rust workspace's format, lint and tests, and the app against the development
stack without the antivirus (`docker-compose.ci.yml`): `bun run test:e2e:app` and
`bun run test:e2e:stack`, each on a stack of its own.

## Production

Amana is not ready for production yet (see the status above). The notes below record the
deployment model it is being built for.

`compose.yaml` is a development stack only: it publishes the mail server's HTTP and runs it
with a recovery administrator, so that the seed script and the stack tests can reach it. In
production, only these face the internet:

| Public | For |
| --- | --- |
| A TLS proxy (443) | The web app's files on `/`, and `/api` and `/jmap` to the sync service (`API_LISTEN`). Give its address in `API_TRUSTED_PROXIES`. |
| The mail server's SMTP (25) | Mail from other servers. Also submission (465) and IMAP (993) if people use a regular mail client. |
| The identity provider's realm | People sign in on its pages, and the browser calls its OpenID Connect endpoints directly: discovery, token, userinfo, revocation and sign-out (`OIDC_ISSUER` is the address it uses). Its admin console and admin API stay private. |

The web app is static files, built with the identity provider's address baked in:

```sh
cd client
VITE_OIDC_ISSUER=https://id.example.org/realms/amana VITE_OIDC_CLIENT_ID=amana-web bun run build
```

Serve `client/dist/` with a fallback to `index.html` for any path that is not a file, as `/admin`,
`/calendar` and `/contacts` are the app's own routes. `VITE_OIDC_ACCOUNT_URL`, optional, links the provider's
account page (password, sessions) from the account panel.

Everything else stays on the private network:

- **The mail server's HTTP**, web admin included. The sync service reaches it at `STALWART_URL`, and
  relays the web app's JMAP to it. It must not be reachable from anywhere else: the mail server
  trusts the `X-Forwarded-For` the relay writes, and the same JMAP endpoint carries its
  administration.
- **The sync service's webhook listener** (`WEBHOOK_LISTEN`), which only issuerd calls.
- **The sync service itself**, apart from what the proxy passes on to it.

The development stack gives the sync service the mail server's recovery administrator
(`STALWART_RECOVERY_ADMIN`, in `STALWART_ADMIN`). Once the sync points the mail server's sign-in at
the identity provider, no other account signs in with a password; an administrator account of its
own signs in with an API key instead:

1. As the recovery administrator, create an account with the `Admin` role and no password.
2. Create an API key for it, with `allowedIps` set to the sync service's address: the `/jmap` relay
   passes bearer tokens on, so a key usable from anywhere would open the administration to anyone
   holding it.
3. Put the key in `STALWART_ADMIN`, in place of `user:password`.

Keep these secrets out of the repository, as those of `config/issuerd/provision.yaml` and
`config/keycloak/amana-realm.json`, which are for development only. With Keycloak, see what its realm
needs in [the configuration](docs/configuration.md#keycloak).

## License

[MIT](LICENSE), copyright (c) 2026 Mlanawo MBECHEZI.
