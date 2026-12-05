# Amana mobile

The Android, iOS and web app uses Expo and TypeScript. Edit `App.tsx` to change the home screen.

From `mobile/`, install dependencies and start Expo Web with Bun.

```sh
bun install --frozen-lockfile
bun run web
```

Run `bun run typecheck` to check the TypeScript sources, and `bun run lint` to check them
with Biome, the same rules as the web app (`bun run format` fixes what it can).

## Test mail on the development stack

Start Amana's Compose stack from the repository root. From this directory run
`bun run web` and open **http://localhost:8082/**. The sign-in popup uses
the same origin. Sign in as `camille` with the development password in the
root README, then select Camille's mailbox or `support@amana.test`.
Replies use the identity of the selected mailbox.

The app keeps its refresh token between launches (`offline_access`), in the
device's keychain or keystore (`expo-secure-store`) on Android and iOS and in
`localStorage` on the web, as the web client does: it opens on the mailbox
without signing in again until the provider stops accepting the token. A
sign-in skips the provider's form when the provider still has a session,
except after **Se déconnecter**, which forgets the token and asks for
credentials next time, so that another account can sign in.

The default issuer is `http://issuerd.localhost:8080/realms/amana`.
If the stack uses port 18080 or Keycloak, set `EXPO_PUBLIC_OIDC_ISSUER`
in `.env.local` to the same issuer as the web client. The default public
client is `amana-web`. Metro forwards web mail requests and remote message
images to the local Amana relay on port 8590. A deployed web app needs
equivalent same-origin routes for `/jmap` and `/api/image`.

For an existing realm, add `http://localhost:8082/`, `http://127.0.0.1:8082/`
and `amana://auth` to the allowed redirects of the development client. Add
the two web origins without trailing slashes to its allowed origins. Restart
issuerd after changing its CORS configuration. Fresh realms get these
settings from the repository's provider configuration.

To test **Expo Web in Chrome on Android** with the local HTTP stack, connect
the device over USB with debugging enabled. Run `adb reverse tcp:8082 tcp:8082`
and `adb reverse tcp:8080 tcp:8080` (use 18080 on both sides if configured).
Open `http://localhost:8082/` in Chrome on the device. PKCE requires a
secure browser context, which localhost provides.

For **Expo Go on Android**, run `bun start --go --lan`. With the phone on the
same Wi-Fi, scan the QR code in Expo Go and tap **Se connecter**. On the
computer, open the verification URL shown in the app, enter its code, and
approve sign-in with your development account. Expo Go then opens the
mailboxes. This uses issuerd's OAuth device authorization grant. Both the
token requests and JMAP go through the project's Metro server. Restart
Metro after changing its middleware or the local issuer settings.

## Conversations and live updates

Lists show conversations: one `Email/query` with `collapseThreads`, then the
threads of its rows and all their messages, chained in one request.
A long press chooses a conversation; while any is chosen, a tap chooses
another and a bar acts on all of them (read, star, archive, delete). Every
change to read, starred or filed messages offers to undo it, putting back
what each message had.
Messages in the trash or the junk folder show in a conversation only when
that folder is open. Opening a conversation shows its messages oldest
first, the unread ones and the last open. Archiving or deleting it moves
its messages filed in the open folder. Drafts stay one row per message.

The app listens to the mail server's event stream (`eventSourceUrl`, RFC
8620 §7.3) with XMLHttpRequest, which streams on Android and iOS where fetch
doesn't. When mail changes, the loaded list and the unread counts are read
again. The stream closes in the background and opens again, catching up,
when the app comes back. Metro relays `/jmap/eventsource/` for Expo Web.

## Views and labels

Besides the folders, the app shows the starred conversations, the
person's private folder (marked by the web app in the mailbox metadata)
and each label (a mailbox without a role, in the web app's color). Rows
show their labels, and a conversation's labels can be set from it. Under
the inbox, Primary, Social, Promotions and Newsletters narrow it by the
keywords the web app sorts messages with; All, the whole inbox, stays the
default.

## Search and recipients

The search field takes the web app's syntax (`src/mail/search.ts`):
`from:`, `to:`, `cc:`, `subject:`, `is:unread`, `is:read`, `is:starred`,
`has:attachment`, `in:archive`, `before:`, `after:`, `older_than:7d`,
`larger:2M`, `"exact phrase"`, `OR` and `-` to exclude, turned into a JMAP
filter. The mail server matches accents as typed, so plain words are also
looked for in the messages already loaded, accents and case aside.

The recipient fields suggest people as an address is typed: those written
with often and lately first (from the last 300 messages), then the rest of
the organization's directory (`/api/directory`).

## Calendar

The Calendar tab (`src/calendar/`) lists the coming weeks, a week at a time,
with a strip of its days. Its occurrences come from Amana's server
(`GET /api/calendar/occurrences`, sync/src/recurrence.rs), which reads the
events with the person's token and unfolds repeating ones in the device's
zone: the app computes no recurrence itself. An event opens on its time,
place, reminders and participants; an invitation is answered there (yes,
maybe, no), for one occurrence or the whole series of a repeating event, and
the mail server sends the answer to the organizer. Events are created,
changed (the whole series, or one occurrence) and deleted from a form
(`EventForm.tsx`) that Amana's server turns into JSCalendar
(`/api/calendar/events`, sync/src/event.rs), telling those invited. The
calendar follows the event stream like the mail. Metro relays
`/api/calendar/` for Expo Web.

## Languages

The app speaks French and English, in the device's language (English when
it is neither). `src/i18n/fr.ts` is the reference: `en.ts` has the same
keys, and a missing one fails `bun run typecheck`. Dates, sizes, plurals
and the lines a reply or a forward writes above the quote follow the
language too (`src/i18n/index.ts`). The identity provider's sign-in page
gets the same language through `ui_locales`.

## HTML messages

`src/mail/html.ts` sanitizes a received HTML message with the same layers as
the web app: only known tags and attributes stay, remote images wait until
the reader taps **Afficher** and then come through Amana's server as data
URLs, and a Content-Security-Policy blocks scripts and every other request.
The message shows in a WebView on Android and iOS (`HtmlFrame.tsx`) and in a
sandboxed iframe on the web (`HtmlFrame.web.tsx`). Neither opens a link
itself: web links open in the system browser, `mailto:` links in the
composer. A web link opens once the reader has seen where it really leads,
with a warning when its text names another site or its host has unusual
characters. A message wider than the screen is zoomed out to fit. Links of
spam and of senders whose domain failed DMARC or SPF stay closed.

A message from a mailing list offers to leave it (List-Unsubscribe): in one
click through Amana's server when the list allows it (`/api/unsubscribe`,
RFC 8058), else with a prepared message, else on the list's page. New
messages, replies and forwards carry the sending identity's signature
(`textSignature`, the one the web app edits).

## Install the Android preview

From `mobile/`, run `bun run android:apk` to build **dist/amana-preview.apk**
for arm64 Android devices and x86_64 emulators. The APK includes the
JavaScript bundle and uses the Android development signing key. The build
requires the Android SDK/NDK for this Expo SDK, a JDK, Bun, Git and rsync.
Prebuild and Gradle run in a temporary copy of the project.

For the local Compose stack, set `EXPO_PUBLIC_OIDC_ISSUER` in `.env.local`
before building (use the same URL as the web client). With USB debugging
enabled or an emulator running, connect the device to the two local services
and install the APK. Replace 8080 with the issuer port on both sides if needed.

```sh
adb reverse tcp:8080 tcp:8080
adb reverse tcp:8590 tcp:8590
adb install -r dist/amana-preview.apk
```

Open **Amana**. At first launch it asks for the Amana instance: the address
where Amana opens in a browser (`/api`, `/jmap` and `/timu` under it). The app
reads `/api/instance` there to learn the issuer and the client to sign in with,
and keeps the instance; **Changer** on the sign-in screen picks another. With
the local stack, enter `http://127.0.0.1:8590` (prefilled from
`EXPO_PUBLIC_API_ORIGIN` when set). `EXPO_PUBLIC_*` values, when set, still win
over what the instance tells. The local relay doesn't serve `/timu`: for Timu,
set `EXPO_PUBLIC_TIMU_ORIGIN=http://127.0.0.1:8591` and `adb reverse tcp:8591
tcp:8591`.

Then sign in with your username and password, typed in the app: it uses the
provider's password grant (issuerd takes it; Keycloak needs direct access
grants on the client). The provider's page opens in the browser instead, back
through `amana://auth`, from **Se connecter avec le navigateur**, or by itself
when the provider refuses the grant or the account has a step to take first,
such as a temporary password to change. USB port forwarding is needed
while using the computer's loopback services. Expo Go and Metro are optional
for this APK.

For an iOS development build, configure reachable HTTPS endpoints and run
`bun expo run:ios`.

With the development stack and Expo Web running, `bun run test:stack` tests
sign-in, the shared inbox, reply delivery to the personal inbox and sign-out
in Chromium. Install the test browser once with `bunx playwright install chromium`.
