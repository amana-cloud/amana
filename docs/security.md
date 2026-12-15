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
- Signing in at the provider directly, the web app keeps the access token in the browser and sends
  it to `/api` and `/jmap`. Tokens are short-lived (five minutes in the development realm).
- When the sync service signs people in itself (`PUBLIC_URL`, see the configuration), the apps
  that use it never hold the provider's tokens. (The web app uses it when it
  is offered, the mobile app always: it has no other way in.) The sync service is the provider's confidential
  client: the provider sends the browser back to it alone, and it redeems the code with its secret
  and the PKCE verifier and checks the ID token (signature, issuer, issue time, its own audience
  alone, expiry, nonce). Then every app gets the same thing: sent back to its own address with a
  code, good once, for a minute, and only with the verifier of the PKCE challenge it sent, it
  claims a session token, which it sends as a bearer token. An app checks that the `state` it
  gets back is the one it sent: a code it did not ask for is not its own. The sign-in is not tied
  to the browser that started it: the provider's answer opened in another browser (a preview of a
  copied link) ends that sign-in, which the person starts again, but gives nothing, as the code it
  leads to is good only with the app's verifier.
  - The web app is sent back only to `PUBLIC_URL` itself; the desktop app only to its loopback
    port (`http://127.0.0.1:<port>/` exactly, RFC 8252); the mobile app only through its own
    scheme (`test.amana.mobile:/auth` exactly, the reverse of a domain name, RFC 8252 §7.1).
    Another app of the phone may claim that scheme, as no store checks it: it would get a code
    good only with the mobile app's PKCE verifier, and only after the person allowed the sign-in
    on the page below.
  - Before an installed app gets its code, the sync service asks the person, on a page of its own
    that no other site may frame and that shows the address the app gets it at, whether the app
    on this device may sign in to their account: any program of the device can start such a
    sign-in, and the provider may not ask for a password if the person is already signed in
    there. Refused, its tokens are revoked.
  - The desktop and mobile apps may also sign a person in on their own screen: they send the
    username and password to the sync service (`POST /api/auth/password`), which asks the
    provider with the password grant, as its client, and checks the ID token as above (without a
    nonce, which this grant has none of: the token must carry none). The app gets a session token
    as above. The password passes through the sync service, which keeps nothing of it; it answers
    ten attempts a minute from an address at most, and the provider's own lockout applies. A
    disabled account gets the same answer as a wrong password, so that nobody learns which
    accounts exist. Passwords are offered (`password` in `/api/instance`) and taken only while
    the provider takes them from the service's client, as the setup reads it; otherwise no
    password is sent at all. An account the provider wants more from (a temporary password to
    change, a second factor) or a provider that refuses the grant sends the app to the provider's
    page, through the sign-in above, which the mobile app also always offers. A request that goes away while the provider answers still opens its session, which
    nobody holds and whose tokens are revoked when it expires. The web app signs in on the
    provider's page only.
  The provider's tokens are kept sealed (AES-256-GCM, under `SESSION_KEY`, which the database does
  not hold), and sessions, codes and states are looked up by their SHA-256 digest. Each request's
  session token is swapped for the provider's access token before the API and the relay see it:
  they check it as above; a request with several `Authorization` headers is refused. A token due
  for renewal is renewed by one request at a time, which holds no database connection while the
  provider answers. The provider ending the grant (`invalid_grant`) ends the session. So does a
  renewal whose answer is lost on the way back (no answer, an unreadable one, a gateway's 502 or
  504), or the request renewing it stopping midway: rather than send a refresh token the provider
  may already have spent. A provider that says it is down (503) keeps the sessions, for a later
  request to renew. Signing out ends the session at once and asks the provider to revoke its
  refresh token, in the background and without retrying; the app gets the provider's logout
  address, with the session's ID token, so that the provider ends its own session without asking
  the person to confirm. What expires (a question left unanswered, a code nobody
  claimed, a session at the end of its 90 days) has its refresh token revoked the same way.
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
key, which the SDK makes once it reads the device's sync. In the web app, one tab of the browser
profile at a time (the one holding the account's Web Lock) keeps the SDK open and syncs the device:
it publishes the fallback key, and more one-time keys as others claim them. The server checks only
that they belong to the account and to the device: their signatures are for the other devices to
check. Once attached, the device keys stay bound to the registration. Losing the local keys creates
a new device on enrollment, which keeps the name the person gave the browser; the device it
replaces is forgotten, so that no one keeps sharing keys with it. A device forgotten by another
session stays forgotten until the person signs in again in that browser. Forgetting a device keeps a record of it: its ID is refused from then
on, so a stolen session cannot bring back a device others trusted, only enroll a new, unverified
one. A registration identifies a browser profile. Verification by another device is a separate step.

A disabled person's devices are served to no one: their keys are not given out, and nothing is
sent to them, from the moment the sync service's copy of the directory (at most ten seconds old)
says so; the other devices are told that the person's devices changed, when disabled and when
enabled again, so that they ask for them again. Each one-time key is handed out once, and is not taken back when the device sends the same
upload again.

An account also publishes its cross-signing keys: a master key, its identity, which signs a
self-signing key for its devices and a user-signing key for the people it verified. The registry
serves the master and self-signing keys to every colleague, the user-signing key to the account
alone, and keeps every key replaced. A key comes with its own account's signatures alone. Signatures
added later are taken from the key meant to make them (a device by the self-signing key, the master
key by one of the account's devices, another person's master key by the user-signing key), which the
server checks they are, so that a stolen token cannot spoil a verification. They never go over a
signature the key was published with, and go with the very payload they sign: a device publishing
other keys loses them. Those on the account's own keys go to everyone, those on another
person's master key only to whoever made them, whose devices alone hear of it.
Making the keys the first time is free. Replacing any of them changes the account's identity, so it
asks for the person's password, which the sync service checks with the identity provider (the
password grant of its sign-in client) and forgets: a token alone, a stolen one among them, never
replaces them, nor does a sign-in the provider granted from its own session without asking anything.
Five passwords given in a quarter of an hour, right or wrong, whichever instance checks them, stop
the attempts for a while. Where the provider takes
no password from that client, or the sync service signs no one in, the keys cannot be replaced.
Whoever replaces the master key replaces the two others with it, and the other devices hear that
the account's keys changed.

The account keeps its secrets on the server for its devices (Matrix's account data): the private
cross-signing keys and, later, the key backup's key, each encrypted on a device by the account's
recovery key, which never leaves the person. The server can neither read nor check them. Only the
account's devices, each giving its own secret, read, write and remove them, and a device forgotten
meanwhile does none of it. The first write is free; replacing or removing a secret already kept asks
for the person's password, as replacing the account's keys does, so that a stolen token cannot take
away the account's way back.

The web app makes the account's identity from the devices page, the first time: it shows a new
recovery key, 32 random bytes in Matrix's base58 form, and makes nothing before the person says
they kept it. The tab that keeps the device then makes the three keys, signs this browser with the
self-signing key, publishes both, and keeps the private keys as the account's secrets, each
encrypted by the recovery key (AES-CTR and HMAC-SHA-256 keys drawn from it by HKDF, as Matrix's
secret storage does). Their IV comes from the secret itself, as in SIV, so that the same secret kept
again under the same key changes nothing, and two secrets never share one. The recovery key is
shown once and kept nowhere. Interrupted, the setup goes on only with the recovery key it began
with: any other is refused before anything is made. The recovery key brings back the account's
identity, not its messages: their keys are not kept with it.

A browser the identity does not sign yet is verified from the devices page, with the recovery key:
the tab that keeps the device reads the three private keys back, opens them with the key, takes
them up only if they are those of the identity the server publishes, and signs the browser with
them. The devices page says which devices the identity signed. A person without their recovery key
makes the account a new identity in place of the one it had, under a new recovery key, with their
password: the server checks it for every key and secret replaced. Their other devices then have to
be verified again. Only wrong passwords count toward the few the account may give in a quarter of
an hour: a right one is given back.

A new device gets a secret when it is registered, the only time the server gives it; the server
keeps only its SHA-256. Publishing the device's keys, sending messages as the device and reading or
acknowledging what other devices sent it all ask for that secret. Another session of the account,
a stolen token among them, can list, rename and forget devices, but cannot read or acknowledge a
device's messages, send as it or publish keys in its name. Forgetting a device deletes the messages
still waiting for it. A device without a secret, registered
before secrets existed or whose registration answer was lost, could read no message: its keys are
no longer served to the other devices, and it starts again as a new device. A device waiting for
messages stops waiting, with nothing, once it is forgotten or its person disabled; a device being
forgotten sends nothing more.

The desktop app registers the computer as a device the same way, through the same API, and keeps
its secret in the system's secret store. Its SDK store is in SQLite, encrypted with a passphrase
the secret store keeps beside the secret: there, unlike in a browser profile, the passphrase lives
apart from what it protects.
Its encryption identity is made, taken up with the recovery key or reset with the password as on
the web, in the same secret storage format: either app reads what the other kept.

The SDK's store is not encrypted with a passphrase: a passphrase would have to be kept in the
same browser profile, where it protects nothing a script running on the origin cannot reach.
The keys are as safe as the origin, which is what the policy below defends. A browser that cannot
run the SDK (no IndexedDB, WebAssembly blocked), or whose tabs cannot take turns writing its
store (no Web Locks), is still registered, without keys, and publishes them once it can.

## Encrypted conversations

With `TIMU_ENCRYPTION=on`, a Timu conversation is encrypted end to end, at its creation or by a
member since, for good: any member of a direct conversation, a channel's managers alone, never a
public channel, which anyone joins. What was said before stays as it was; the server read it. The
messages and files sent after are encrypted in the web app, in the tab that keeps the device, with
Matrix's Megolm, and their keys are given, through the devices' messages, to the devices the
members' identities signed alone (`identityBasedStrategy`): a browser not verified, or an account
without identity, reads nothing. Timu keeps the encrypted events, and the files encrypted in
AES-CTR, their names, types and keys inside the message, unscanned. It keeps readable who wrote,
when, in which thread, whom a message mentions and the reactions, as Matrix does: notifications and
unread counts work as before, with no text in them; search leaves encrypted messages out.

A channel encrypted stays private, and its managers alone manage it: an administrator who added
themselves would be given its keys. Before turning it on, the app tells who would not read the new
messages, and why; those who cannot read are shown the way to their devices in place of writing.

The keys of a person whose identity changed since this browser saw it are not shared: the person
sees it, and accepts the new identity before the message goes. Without that check, an administrator
who reset someone's password could reset their identity (above) and be given the keys sent to them.

Each encrypted message carries a franking tag (HMAC-SHA256 of its content under a random key kept
inside the encryption), which Timu keeps with it: one who reads it can prove what its author said
when reporting it, revealing nothing else of the conversation.

Not covered: the server, which serves the web app's code, could serve one that reads the messages;
only an app whose code the person installs, signed by its store, protects against that. Who talks
with whom, and when, stays known to the server. The mobile and desktop apps do not read encrypted
conversations yet: leave encryption off where they are used. The room keys are not backed up: a
person who loses every device loses the encrypted history.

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
