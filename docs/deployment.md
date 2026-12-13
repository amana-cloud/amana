# Deployment

This page describes the deployment shape Amana needs and the state of the Kubernetes work. It is not yet a production runbook. The Helm chart at `config/helm/` is only a scaffold and currently creates no Kubernetes resources.

## Deployment status

The checked-in `compose.yaml` is a local development stack. It uses development-only passwords, local test domains, HTTP endpoints, loopback port bindings, and development TLS certificates. It is useful for running and testing the application locally, but it does not provide production defaults, backups, or an upgrade procedure.

The production deployment path is not implemented yet. Do not use the chart to deploy Amana or entrust it with production mail until its resources and operational procedures are complete.

## Services and dependencies

Amana's own services are the web application (`client/`), the `sync` backend, and the `timu` service. The deployment also needs the mail server, an identity provider, PostgreSQL, S3-compatible object storage, an antivirus service, and LiveKit for real-time audio and video.

| Service | Role | Depends on |
| --- | --- | --- |
| Web application | Mail, calendar, contacts, and administration UI | Identity provider in the browser; `sync` for `/api` and `/jmap` |
| `sync` | Directory reconciliation, administration API, and JMAP relay | Identity provider, Stalwart, PostgreSQL-backed service configuration |
| `timu` | Timu API and LiveKit webhook receiver | PostgreSQL, RustFS or other S3 storage, ClamAV, LiveKit |
| Stalwart | Mail, calendar, contacts, SMTP, and JMAP | PostgreSQL, S3 storage, ClamAV milter, OIDC issuer |
| Issuerd or Keycloak | User sign-in, directory, groups, and admin role | PostgreSQL |
| PostgreSQL | Persistent relational data | Persistent volume and backup policy |
| S3-compatible storage | Mail messages and attachments, plus Timu attachments | Persistent storage and separate service buckets |
| ClamAV | Scans received and sent mail, and Timu attachments | Persistent signature storage is recommended |
| LiveKit | Real-time audio and video | Publicly reachable signaling and media endpoints |

The development stack has setup jobs for database roles and databases, object storage buckets, the Stalwart blob store, and Timu migrations. A Kubernetes deployment must define how these run, how retries work, and how application pods wait for the required setup to finish.

### An instance with Timu alone

Mail is optional. An instance can offer Timu without the mail server: the web, mobile and desktop
apps then show Timu alone, as `/api/instance` lists it in `modules`. It needs:

| Service | Needed | Notes |
| --- | --- | --- |
| Web application | yes | Opens no JMAP session: Timu, the devices and the administration. |
| `sync` | yes | Without `STALWART_URL`, `STALWART_ADMIN` and `MILTER`. With `TIMU_URL`, so that it offers Timu. It keeps signing in, the directory, people and groups. |
| `timu` | yes | As in the full deployment. |
| Issuerd or Keycloak | yes | |
| PostgreSQL | yes | No database for the mail server. |
| S3-compatible storage | yes | Timu's bucket only. |
| ClamAV | recommended | Scans Timu's attachments (`TIMU_CLAMD`); no milter. |
| LiveKit | for calls | |
| Stalwart | no | |

`MAIL_DOMAIN` stays required: it makes everyone's address in the directory. The development stack
runs this way with `docker-compose.timu-only.yml` (see the [README](../README.md)).

## Network and public endpoints

In production, terminate TLS at an ingress or reverse proxy. The web application and the identity provider need public HTTPS addresses. The web application calls `/api` and `/jmap` on its own origin, so route both paths to `sync`. Keep the sync webhook listener and Stalwart's HTTP management and JMAP endpoint on the private network. The sync service relays `/jmap` to Stalwart and refuses password authentication.

Expose only the mail protocols the organization intends to operate. SMTP delivery requires inbound TCP 25. Authenticated mail submission uses the port configured by Stalwart. The repository's development configuration publishes 25, 465, and 993 for SMTP, submission over TLS, and IMAP over TLS. Confirm the production protocol and TLS configuration before opening firewall rules. Avoid exposing Stalwart's HTTP port directly.

LiveKit needs its signaling endpoint reachable by clients and its configured WebRTC media ports reachable through the cluster and firewall. The development config uses TCP 7881 and UDP 7882 and advertises a loopback address, which is unsuitable for remote clients. Set the public URL and advertised media address for the production network topology.

Set the public web origin, mail domain, and identity issuer before provisioning identity provider clients. The OIDC issuer URL in tokens must be identical to the issuer URL the web app and mail server validate. If the identity provider has an internal service address as well as a public browser address, configure the internal `ISSUERD_URL` or `KEYCLOAK_URL` for backend traffic and `OIDC_ISSUER` for the public issuer value.

## Persistent data and backups

Use persistent volumes for PostgreSQL and any self-hosted object storage. Stalwart keeps mailbox metadata, search indexes, accounts, and settings in PostgreSQL. Message bodies and attachments live in its S3 bucket. Timu uses its own database and object storage bucket. Issuerd also stores its realm and directory data in PostgreSQL. The sync service keeps the account devices in its own database (`amana`): their registrations, published keys, the messages waiting for them, and the crypto server name fixed at first use. Keep credentials and buckets separate for each service.

Back up PostgreSQL and object storage together and test restoring them as a consistent set. Include identity provider data, Stalwart's database and mail bucket, Amana's database, and Timu's database and bucket. Preserve encryption keys and credentials needed to read restored data. Define retention, restore objectives, and storage capacity before production use. ClamAV signatures can be downloaded again, though persisting them avoids a full signature download after each restart.

## Upgrading

Read the release notes of each service before moving to a new version: some releases need a step on servers that already hold data.

Stalwart 1.2.4 adds permissions for branding and messaging gateways (`sysBrandingGet`, `sysBrandingUpdate` and `sysMessagingGateway*`), which the default roles created by an earlier version do not hold. On a server first started before 1.2.4, including a development stack whose `postgres-data` volume predates it, start Stalwart once with `STALWART_UPDATE_ROLE_PERMISSIONS=true`, then remove the variable and restart it. In the development stack, a temporary Compose override that sets the variable on the `stalwart` service does it. A server set up from 1.2.4 on already has them.

## Configuration

The full application configuration is documented in [configuration.md](configuration.md). The main deployment inputs include:

- Public web origin, mail domain, and OIDC issuer and client ID.
- Identity provider URL, realm, sync client ID, and sync client secret.
- PostgreSQL connection details and per-service database credentials for Issuerd, Timu, and Stalwart.
- S3 endpoint, region, bucket names, access keys, and secret keys for Stalwart and Timu.
- Stalwart administration credentials or API key, plus the S3 secret it reads at runtime.
- Webhook signing secret and TLS certificate and key when webhooks are enabled.
- LiveKit API key, secret, public URL, signaling address, and media networking configuration.
- Image references and versions for Amana and its supporting services.

Supply secret values through Kubernetes Secrets or an external secret manager. Do not copy the development values from `compose.yaml`, `config/issuerd/issuerd.toml`, `config/stalwart/config.json`, or `config/livekit/dev.yaml` into a production environment. Keep the web app's build-time OIDC issuer and client ID consistent with the server-side token validation settings.

The OIDC web client needs authorization code flow with PKCE and the deployed web origin as its redirect URI and web origin. The sync service requires a confidential client with service-account permissions appropriate to the selected identity provider. See [configuration.md](configuration.md#identity-provider) for the Keycloak requirements and the repository's Issuerd provisioning files for the development setup.

## Helm chart

The chart source is `config/helm/`. It currently contains chart metadata and an empty values file, with no templates. It is not installable yet. The chart should eventually expose values for image references, public hostnames and ingress, TLS, resource requests and limits, persistent storage, external database and object storage endpoints, secret references, and optional managed dependencies.

Do not put production secrets in `values.yaml`. Values files may be committed for non-sensitive defaults and examples once the chart has a defined configuration interface. Document the required values and provide a safe example before publishing install or upgrade commands.

## Work required before production deployment

1. Define whether the chart installs supporting services or connects to externally managed PostgreSQL, S3 storage, identity provider, and LiveKit. Support external services where practical.
2. Add Kubernetes resources for the web app, `sync`, `timu`, Stalwart, ClamAV, and any dependencies the chart manages. Configure Services, probes, resource requests and limits, and network exposure.
3. Add repeatable database and bucket initialization, Stalwart setup, and Timu migrations with clear retry and upgrade behavior.
4. Define TLS, ingress, OIDC public URLs, SMTP delivery, and LiveKit media networking for a real cluster.
5. Add backup and restore procedures for databases and object storage, then validate a restore.
6. Document chart values, secret creation, installation, upgrades, rollback, and operational checks after the chart can render valid Kubernetes resources.

Until these steps are complete, use the repository's Compose instructions only for local development and testing.
