# Configuration

Every setting Amana reads. The development values are in `docker-compose.yml` (the sync service)
and in `client/.env.example` (the web app).

## Sync service

Read from the environment when the service starts (`sync/src/config.rs`).

### Identity provider

| Variable | Required | Meaning |
| --- | --- | --- |
| `ISSUERD_URL` | yes | Where the sync service reaches the identity provider, on the private network. |
| `ISSUERD_REALM` | yes | The realm holding the organization's people and groups. |
| `ISSUERD_SYNC_CLIENT_ID` | yes | The sync service's own client in that realm (client credentials). |
| `ISSUERD_SYNC_CLIENT_SECRET` | yes | Its secret. |
| `OIDC_ISSUER` | no | The issuer as people's browsers see it, written in their tokens. Defaults to `ISSUERD_URL/realms/ISSUERD_REALM`; set it when browsers reach the provider at another address. |
| `OIDC_AUDIENCE` | yes | The audience a token must carry to be accepted: the web app's client id. |
| `OIDC_JWKS_URL` | no | Where the signing keys are read. Defaults to the realm's `protocol/openid-connect/certs`. |

### Mail server

| Variable | Required | Meaning |
| --- | --- | --- |
| `STALWART_URL` | yes | The mail server's HTTP, on the private network. |
| `STALWART_ADMIN` | yes | A mail server administrator, for its management API: `user:password`, or an API key (see [Production](../README.md#production)). |
| `MAIL_DOMAIN` | yes | The organization's main mail domain: everyone's address is `username@MAIL_DOMAIN`. |
| `MILTER` | no | `host:port` of the antivirus milter the mail server calls on every message, received or sent. |
| `SEND_LIMIT` | no | Messages each account may send in an hour, from the web app or a mail client. Defaults to 100; `0` lifts the limit. |

### Reconciliation

| Variable | Required | Meaning |
| --- | --- | --- |
| `SYNC_INTERVAL` | no | Seconds between two full rounds, besides those the webhooks trigger. Defaults to 30. |
| `WEBHOOK_LISTEN` | no | `address:port` the identity provider's webhooks are received on. Without it, only the rounds run. |
| `WEBHOOK_SECRET` | with `WEBHOOK_LISTEN` | The secret the webhooks are signed with. |
| `WEBHOOK_TLS_CERT`, `WEBHOOK_TLS_KEY` | no, together | A certificate and key to receive the webhooks over HTTPS. |

### Backend API and relay

| Variable | Required | Meaning |
| --- | --- | --- |
| `API_LISTEN` | no | `address:port` of `/api` and `/jmap`. Without it, the service only reconciles. |
| `API_TRUSTED_PROXIES` | no | Comma-separated addresses of the proxies in front, whose `X-Forwarded-For` is believed. |
| `ADMIN_ROLE` | no | The realm role that makes an administrator. Defaults to `amana-admin`; the web app expects that name, so leave it. |

## Web app

Read by Vite when it builds or serves the app: in development from `client/.env.development`
(copied from `client/.env.example`), in a build from the environment at build time.

| Variable | Meaning |
| --- | --- |
| `VITE_OIDC_ISSUER` | The identity provider's issuer, as the browser reaches it. |
| `VITE_OIDC_CLIENT_ID` | The web app's client id in the realm (the sync service's `OIDC_AUDIENCE`). |
| `VITE_OIDC_ACCOUNT_URL` | Optional: the provider's page where people change their password and see their sessions, linked from the account panel. |

Without them, the demo still works, but signing in cannot reach the identity provider.

The app calls `/api` and `/jmap` on its own origin. In development, Vite passes both on to the sync
service on port 8590; in production, the TLS proxy does.

## Identity provider

`issuerd/issuerd.toml` and `issuerd/provision.yaml` set up the development realm: the web app's
client, the sync service's client, the `amana-admin` role, the webhooks and a few people and
groups. Their secrets and passwords are for development only.
