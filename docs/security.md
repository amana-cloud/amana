# Security model

What Amana sets out to protect, and how. Amana is in development: this describes the design and
the code as they are, including what is not covered yet. To report a vulnerability, see
[SECURITY.md](../SECURITY.md).

## Who can read what

- **A person reads their own mailbox**, the shared mailboxes of their groups, and the folders a
  colleague delegated to them, until the day the delegation ends. The mail server enforces this on
  every request, from the person's own token.
- **A personal folder is never shared.** A person files conversations there (the web app marks the
  folder in its metadata); the sync never shares it with delegates or a successor. Filing a
  conversation there takes its labels off (a label is a folder too) and moves its drafts with it.
- **Amana's own services read no message.** The relay passes requests through unread; the backend
  API manages people and access, not mail. The messages devices send each other pass through the
  sync service and its database as the sending device wrote them: their content is the device's to
  encrypt, as the crypto SDK does for the keys of encrypted conversations.
- **An administrator manages people and access, not mail.** The admin role lets them add and disable
  people, set groups, storage, aliases, domains, delegations and departures. It opens no mailbox by
  itself, but an administrator choosing someone's delegates or successor may choose themselves:
  access to a mailbox is a decision the organization trusts its administrators with, and the person
  sees in Amana who may open theirs.

## Signing in and tokens

- People sign in on the identity provider's pages (OpenID Connect, authorization code with PKCE).
  Amana never sees a person's password, except the first one and the temporary ones an
  administrator types when adding a person or resetting theirs.
- The web app keeps the access token in the browser and sends it to `/api` and `/jmap`. Tokens are
  short-lived (five minutes in the development realm).
- When the sync service signs people in itself (`PUBLIC_URL`, see the configuration), the apps
  never hold the provider's tokens. It is the provider's confidential client: the provider sends
  the browser back to it alone, and it redeems the code with its secret and the PKCE verifier,
  checks the ID token (signature, issuer, its own audience alone, expiry, nonce), then:
  - gives the web app a session cookie, `HttpOnly`, `SameSite=Strict`, host-only and `Secure`
    under HTTPS; a request it carries that changes something must come from Amana's own pages
    (`Origin`), or it is refused, and a request may not carry both the cookie and a token;
  - for a native app, sent back to its loopback port (`http://127.0.0.1:<port>/` exactly, RFC
    8252), first asks the person, on a page of its own that no other site may frame, whether the
    app on this computer may sign in to their account: any program of the computer can start such
    a sign-in, and the provider may not ask for a password if the person is already signed in
    there. Once allowed, the app gets a code that is good once, for a minute, and only with the
    verifier of the PKCE challenge it sent: then a session token, which it sends as a bearer
    token. Refused, its tokens are revoked.
  A sign-in, and the question to the person, are bound to the browser that started them, by a
  cookie of their own: another browser, or a request without it, neither finishes nor spends them.
  The provider's tokens are kept sealed (AES-256-GCM, under `SESSION_KEY`, which the database does
  not hold), and sessions, codes and states are looked up by their SHA-256 digest. Each request's
  session is swapped for the provider's access token before the API and the relay see it, and
  Amana's own cookies are removed from every request on its way to them: they check the token as
  above. A token due for renewal is renewed by one request at a time, which holds no database
  connection while the provider answers. Only the provider ending the grant (`invalid_grant`) ends
  the session; if a renewal's answer is lost after it was sent, the session ends too, rather than
  send a refresh token the provider may already have spent. Signing out ends the session at once
  and asks the provider to revoke its refresh token, in the background and without retrying; the
  web app gets the provider's logout address, without an ID token in it. A session lasts 90 days
  at most.
- The backend API checks a token's signature, issuer, audience and expiry, and that its holder is
  still in the directory and enabled: a disabled person's token stops working at once, not when it
  expires.
- The mail server checks the same token on its own, and the sync service blocks sign-in on a
  disabled person's mail account.
- Tokens carry the mail server's own scopes (`urn:ietf:params:oauth:scope:mail`, `…:calendars`,
  `…:contacts`), which the apps ask for and the sync service gives the web app's client. The mail
  server refuses a token without one of them, and opens no more than they allow: a token for the
  calendars alone reaches neither the mail nor IMAP and SMTP. A token without them would otherwise
  hold every right of the account, over JMAP, IMAP and SMTP submission alike.

## Browser device identities

Each account in a browser profile has its own Matrix Olm identity. The Matrix Rust SDK keeps
the private keys in that origin's IndexedDB. The account's crypto user ID is
`@<SHA-256 of the subject>:<server name>`, the server name being the deployment's mail domain as it
was when a device first asked for it: changing `MAIL_DOMAIN` later keeps every identity.

Amana publishes the signed device keys (Ed25519 signing key, Curve25519 agreement key) and
one-time keys to the authenticated account's device registry. The registry also takes a fallback
key, which the SDK makes once it reads the device's sync; the web app does not sync devices yet, so
it neither publishes one nor publishes more one-time keys once the first ones are claimed. The server checks only
that they belong to the account and to the device: their signatures are for the other devices to
check. Once attached, the device keys stay bound to the registration. Losing the local keys creates
a new device on enrollment. Forgetting a device keeps a record of it: its ID is refused from then
on, so a stolen session cannot bring back a device others trusted, only enroll a new, unverified
one. A registration identifies a browser profile. Verification by another device is a separate step.

A disabled person's devices are served to no one: their keys are not given out, and nothing is
sent to them, from the moment the sync service's copy of the directory (at most ten seconds old)
says so; the other devices are told that the person's devices changed, when disabled and when
enabled again, so that they ask for them again. Each one-time key is handed out once, and is not taken back when the device sends the same
upload again.

A new device gets a secret when it is registered, the only time the server gives it; the server
keeps only its SHA-256. Publishing the device's keys, sending messages as the device and reading or
acknowledging what other devices sent it all ask for that secret. Another session of the account,
a stolen token among them, can list, rename and forget devices, but cannot read or acknowledge a
device's messages, send as it or publish keys in its name. Forgetting a device deletes the messages
still waiting for it. A device without a secret, registered
before secrets existed or whose registration answer was lost, could read no message: its keys are
no longer served to the other devices, and it starts again as a new device.

The SDK's store is not encrypted with a passphrase: a passphrase would have to be kept in the
same browser profile, where it protects nothing a script running on the origin cannot reach.
The keys are as safe as the origin, which is what the policy below defends. A browser that cannot
run the SDK (no IndexedDB, WebAssembly blocked) is still registered, without keys, and publishes
them once it can.

## The web app's own policy

The web app's page carries a Content-Security-Policy (a meta element added when it is built, see
`client/vite.config.ts`), so that a flaw letting markup into the page cannot run code or send the
person's tokens away:

- **Scripts** come only from the app's own files: no inline script, no `eval`, no plugin
  (`object-src 'none'`), no `<base>` to redirect its relative URLs. The policy permits WebAssembly
  compilation for the bundled Matrix crypto SDK.
- **Requests** go only to the app's origin (`/api`, `/jmap`) and the identity provider
  (`VITE_OIDC_ISSUER`'s origin, for the token endpoint).
- **Inline styles and `data:`/`blob:` images** stay allowed: a message's frame inherits this policy
  on top of its own, and a message is made of them.

A meta element cannot forbid framing (`frame-ancestors`): the TLS proxy in front of the app should
send `Content-Security-Policy: frame-ancestors 'none'` as a header. The development server allows
the inline script React's refresh needs and its WebSocket; the built app does not.

## Received mail

Mail HTML is treated as hostile. Each layer is enough on its own for its threat
(`client/src/html.ts`):

1. **Sanitizing** (DOMPurify, HTML only): scripts, event handlers, `javascript:` links, forms, SVG
   and MathML, and the head elements that act on a page are removed.
2. **Remote images** are taken out until the reader asks for them: loading one tells the sender the
   message was opened, and from where. Once asked, they come through Amana's server (below), never
   straight from the sender's.
3. **A Content-Security-Policy** in the message's document blocks every other request (remote CSS,
   fonts, any image that is not already in the browser's memory).
4. **A sandboxed frame without scripts** shows the message; its links (and image map areas) open in
   a new tab, without telling the target where they came from.

### Remote images, through Amana's server

When the reader shows a message's images, the web app asks the sync service for each one
(`GET /api/image?url=…`, `sync/src/outbound.rs`) and shows what comes back from memory, as an object
URL. The sender sees the sync service's address and a generic User-Agent, never the reader's
address, browser, cookies or referrer.

- **The token stays in a header.** The app fetches each image with its bearer token and turns the
  answer into an object URL, rather than putting a token or a signed URL in the image's address,
  where it would end up in logs and history. The route checks the token only, not the directory:
  it reads nothing of the person's, and is called once per image.
- **Only raster images** (PNG, JPEG, GIF, WebP, BMP, AVIF) are served, at most 5 MB each and within
  10 seconds, with `nosniff` and a sandboxing policy. The app keeps them typed as images, so an object
  URL opened on its own can never run as a page of the app's origin. SVG is refused for that reason.
- **Only the public internet** is reached: http(s) on the default ports, and every address a name
  resolves to is checked before connecting (loopback, private, link-local, unique-local, multicast,
  shared and reserved ranges are refused, which covers the services' Docker network). The check
  runs on the very addresses the connection uses, so a name cannot pass it with one address and
  connect to another; each redirect (three at most) is checked again.

One-click unsubscribing (`List-Unsubscribe-Post`, RFC 8058) goes the same way
(`POST /api/unsubscribe`): the sync service makes the POST, to an https URL on the public internet,
under the same checks, and follows no redirect. A list that only gives an address gets a message
prepared in the editor; one that only gives a page has it opened behind the usual link confirmation.
Spam offers no unsubscribing: it would tell the sender the address is read.

The same rule applies to a message's inline (`cid:`) images and attachments: only raster images
become object URLs, and an attachment is saved as plain bytes (`application/octet-stream`).

Every message goes through the antivirus before the mail server accepts it: received over SMTP, and
sent from the web app too, which the mail server passes through the same stage. An infected message
is refused, and a message sent stays in the drafts.

## Sent mail

Each account sends at most `SEND_LIMIT` messages an hour, 100 by default, counted by the mail server
for whoever signed in: a compromised account cannot send without bound and get the domain's mail
refused elsewhere. Past the limit, the web app says so and keeps the message in the editor.
The mail server's own limits on mail from one domain to one person stay for mail from other
servers: applied to colleagues, they would silently drop what the whole organization sends a
busy mailbox past 25 an hour.

## The network

In production, only a TLS proxy (the web app, `/api`, `/jmap`), the mail server's SMTP and the
identity provider's realm face the internet; the mail server's HTTP and the sync service's webhook
listener stay on the private network. See [Production](../README.md#production) for the details and
the reasons.

## Not covered yet

- **No production guide, no backup, no upgrade path.** Do not trust Amana with an organization's
  mail yet.
- **A demoted administrator** keeps the admin role in tokens issued before, for their lifetime.
