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
`bun run web` and open **http://localhost:8082/**. Sign in as `camille` with
the development password in the root README, then select Camille's mailbox or
`support@amana.test`. Replies use the identity of the selected mailbox.

The app signs in through Amana's sync service alone (`/api/auth`, see
[docs/security.md](../docs/security.md)), never at the identity provider
itself: the instance must sign people in (`signIn` in `/api/instance`). With
the password typed in the app, the service asks the provider and gives a
session token, which the app sends as its bearer token. The installed app can
also sign in on the provider's page, in the system's browser, from
**Se connecter avec le navigateur**, or by itself when the provider refuses
passwords or the account has a step to take first, such as a temporary
password to change: the service sends the browser back through the app's
scheme, `test.amana.mobile:/auth`, after the person allowed it. The web build
and Expo Go can't be sent back: they ask to sign in once in Amana's web app.

The app keeps the session token between launches, in the device's keychain or
keystore (`expo-secure-store`) on Android and iOS and in `localStorage` on the
web: it opens on the mailbox without signing in again until the service ends
the session. **Se déconnecter** ends it.

Metro forwards the sign-in, web mail requests and remote message images to the
local sync service on port 8590, and relays other instances for the web build,
which may not call them (CORS). A deployed web app needs equivalent
same-origin routes for `/api` and `/jmap`.

To test **Expo Web in Chrome on Android** with the local HTTP stack, connect
the device over USB with debugging enabled, run `adb reverse tcp:8082 tcp:8082`
and open `http://localhost:8082/` in Chrome on the device.

For **Expo Go on Android**, run `bun start --go --lan`. With the phone on the
same Wi-Fi, scan the QR code in Expo Go and sign in with your development
account. The sign-in and JMAP go through the project's Metro server. Restart
Metro after changing its middleware.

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
The end-to-end encryption is the Rust crate the desktop client uses
(`crates/client-crypto`), built for Android through `crates/client-crypto-ffi`
and `modules/amana-crypto`, so the build also needs Rust, its Android targets
and `cargo-ndk`:

```sh
rustup target add aarch64-linux-android x86_64-linux-android
cargo install cargo-ndk
```

Prebuild and Gradle run in a temporary copy of the project.

With USB debugging enabled or an emulator running, connect the device to the
local sync service and install the APK.

```sh
adb reverse tcp:8590 tcp:8590
adb install -r dist/amana-preview.apk
```

Open **Amana**. At first launch it asks for the Amana instance: the address
where Amana opens in a browser (`/api`, `/jmap` and `/timu` under it). The app
reads `/api/instance` there to learn how to sign in, and keeps the instance.
With the local stack, enter `http://127.0.0.1:8590` (prefilled from
`EXPO_PUBLIC_API_ORIGIN` when set). The local relay doesn't serve `/timu`: for
Timu, set `EXPO_PUBLIC_TIMU_ORIGIN=http://127.0.0.1:8591` and `adb reverse
tcp:8591 tcp:8591`.

Then sign in with your username and password, typed in the app, or in the
browser as above. USB port forwarding is needed while using the computer's
loopback services. Expo Go and Metro are optional for this APK.

For an iOS development build, configure reachable HTTPS endpoints and run
`bun expo run:ios`.

With the development stack and Expo Web running, `bun run test:stack` tests
sign-in, the shared inbox, reply delivery to the personal inbox and sign-out
in Chromium. Install the test browser once with `bunx playwright install chromium`.
