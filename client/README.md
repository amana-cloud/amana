# Amana web app

React app that reads and sends mail over JMAP. It runs against the stack described
in the [root README](../README.md).

```sh
bun install
bun run dev         # http://127.0.0.1:5317 (fixed: the identity provider redirects there)
bun run build       # typecheck, lint, production build in dist/
bun run lint        # Biome: lint and format check
bun run format      # Biome: apply fixes, including Tailwind class order
```

## Configuration

Read by Vite from `.env.development` (or the environment). Create it from the
development values: `cp .env.example .env.development`. Without it, signing in
can't reach the identity provider.

| Variable | Development value |
| --- | --- |
| `VITE_OIDC_ISSUER` | `http://issuerd.localhost:8592/realms/amana` |
| `VITE_OIDC_CLIENT_ID` | `amana-web` |
| `VITE_OIDC_ACCOUNT_URL` | `http://issuerd.localhost:8592/realms/amana/account` (optional: the identity provider's page for password and sessions, linked from the account panel) |

On the Keycloak stack (`docker-compose.keycloak.yml`), the provider is at
`http://keycloak.localhost:8592/realms/amana` (and `/account`) instead.

In development, Vite proxies `/jmap` and `/api` to the sync service on port 8590,
which relays `/jmap` to the mail server: the app, the mail API and the backend
share one origin.

## Apps offered

The app shows the apps the instance offers, as the sync service lists them in `modules` at
`/api/instance` (`src/apps.ts`): the menus leave out the others, and an address of one moves to
the first that is offered. On an instance without mail, the app opens no JMAP session: after
signing in, it shows Timu, the person's devices and the administration (`src/Workspace.tsx`), and
reads who is signed in from `/api/me`.

## Account panel

The account button at the bottom of the sidebar opens a panel. It shows what
the servers that own each detail say:

| Shown | Source |
| --- | --- |
| Name, address | JMAP identity |
| Admin badge | `amana-admin` in the identity provider's userinfo (`realm_access.roles`) |
| Shared mailboxes | The other mail accounts of the JMAP session (the user's groups), as of signing in: one granted or taken away since shows after the next sign-in |
| Storage | JMAP `Quota/get` (RFC 9425), read each time the panel opens, shown only when a limit is set |
| Manage my account | `VITE_OIDC_ACCOUNT_URL`, shown only when set |

Each source can fail on its own: the panel shows what it could read. The admin
badge is information only; the servers enforce what the role allows.

## Code map

| Path | Content |
| --- | --- |
| `src/Root.tsx` | Sign-in screen, then the app once a mail source is ready. |
| `src/App.tsx` | Layout, current folder and search, actions and their undo, keyboard shortcuts. |
| `src/components/` | UI components, one per file. |
| `src/mail/` | The mail source behind one interface (`source.ts`): JMAP (`jmap.ts`, `oauth.ts`). |
| `src/threads.ts` | Groups messages into conversations, filters them by folder or search. |
| `src/html.ts`, `src/components/MessageHtml.tsx` | Received HTML messages: sanitizing and display, see below. |
| `src/search.ts` | Search syntax (`from:`, `is:unread`, `"exact phrase"`…) and highlighting of the searched words. |
| `src/i18n/` | French (reference) and English messages. A missing key fails the typecheck. |
| `src/styles/`, `src/global.css` | Design tokens and their Tailwind mapping, see below. |

## Loading and search

Lists load by pages of 50 conversations (`src/mail/useList.ts`), the next page
when the reader nears the end. Each folder, tab, label and search is its own
list, and keeps what it loaded while another one is shown, for the eight lists
shown last: an older one is let go with the messages only it needed, and loads
again when shown. A page is a JMAP
`Email/query` with `collapseThreads`, one message per conversation, newest
first. Each page brings every message of its conversations, so they open
whole: the query, the threads and their messages come in one request, chained
with back-references. The next page starts after the last message of the previous one
(`anchor`), so a message arriving or leaving meanwhile shifts nothing. A page
that fails is asked again twice, half a second then a second later; after that
the list says so with a "Try again" button, and asks again by itself only when
the connection comes back or the server state changes.

With "Group by conversation" off in the settings, a row is a message rather
than a conversation: the query goes without `collapseThreads`, so a page holds
every matching message, and each action (archive, read, star, label, select
all) applies to the messages chosen, not to the rest of their conversations. A
page still brings the whole conversations of its messages: a message opens
alone, with a link that shows its conversation around it. The setting is part
of each list's query: switching it starts the lists over, those of the other
setting let go like any list no longer shown.

The messages loaded this way are kept in memory and kept current: later loads
only fetch what changed (`Email/changes`, with `Mailbox/changes` in the same
request), and of the messages changed, only those loaded. A new message comes
with the rest of its conversation. What a list shows is computed from all loaded messages, so
local edits, undo included, show at once. A list shows nothing older than its
last loaded conversation: the messages loaded for other lists can't fill it
with gaps.

Lists carry the server's preview of each message (JMAP `preview`, the first 256
characters of the text), not the text itself. The whole text is only read when
it is needed:

- **Opening a conversation** reads the texts of all its messages in one request.
  The preview is shown until they arrive.
- **Replying, forwarding or editing a draft** reads the text to quote or edit.
  Texts read once are kept, since a message's content never changes. An edited
  draft is a new message.

The badges and the list header totals come from the server. They are counted
again whenever its state changes:

- the sidebar badges use `Mailbox/get`: unread conversations (`unreadThreads`)
  for the person's own mailbox, unread messages (`unreadEmails`) for shared and
  delegated ones, and for one's own too when rows are messages;
- the tab and list totals use `Email/query` with `calculateTotal`, with
  `collapseThreads` unless rows are messages.

A local edit moves them at once (`src/mail/counts.ts`): the conversations it
changed are counted again on the loaded messages, before and after, and the
difference is added to the server's counts until the server counts again. An
answer asked while edits were still on their way to the server is set aside.

A search is a list like the others, and a message found by either of two
searches is a result:

1. **On the server**, through the whole texts, once typing pauses (250 ms). The
   query is turned into a JMAP filter: free words become `text`, `from:` becomes
   `from`, `is:unread` becomes `notKeyword: $seen`, and so on.
2. **In the browser**, on the loaded messages, accents and case ignored.

Stalwart matches accents as typed ("equipe" doesn't find "équipe"), which is why
the browser search stays. If the server search fails, a notification says that
the results only cover what is loaded.

## Inbox tabs

The inbox can be split into Primary, Social, Promotions and Newsletters. A
message is sorted once, with explainable rules (`src/categories.ts`): the
sender's domain, the bulk mail headers (`List-Unsubscribe`, `Precedence`), then
the subject. The sort is kept on the server as keywords: `$social`,
`$promotions`, `$newsletters`, plus `$amana-sorted` on every sorted message,
Primary included. Other mail clients see these keywords as IMAP flags.

The app sorts the inbox messages that lack `$amana-sorted`, in the background
and in batches. This covers the existing mail on first sign-in, imported mail,
and mail received since. Until a message is sorted, the app applies the same
rules locally.

The user's own choices ("move this sender to Primary") are not written on the
messages. They are kept per account in the browser and applied on top of the
sort.

## HTML messages

The list only knows whether a message has an HTML version (`hasHtml`); the HTML
and its inline images are fetched when the message is opened. Mail HTML is
treated as hostile, with one layer per threat:

1. [DOMPurify](https://github.com/cure53/DOMPurify) removes scripts, event
   handlers, `javascript:` links, forms, and the head elements that act on the
   page (`meta` refresh, `base`, `link`).
2. Remote images are taken out until the reader clicks *Show images*: loading
   one tells the sender the message was opened, and from where. Relative
   sources count as remote, since they would resolve against the app's server.
3. A Content-Security-Policy inside the message document blocks every other
   request (scripts, connections, frames, remote CSS and fonts).
4. The iframe is sandboxed without `allow-scripts`. `allow-same-origin` only lets
   the app measure the content to size the frame; nothing runs inside to use it.

Inline images (`cid:`) are downloaded with the user's token and shown through
object URLs, released when the message closes. They are not listed as
attachments. The message keeps its own light page in both themes, as senders
design for it.

`e2e/browser/html.spec.ts` runs the sanitizer against hostile HTML in each browser.

## Design system

The structure follows [GitHub Primer's token model](https://primer.style/foundations/primitives/token-names);
the look is Amana's own (deep green sidebar, white sheet, Onest typeface).

### Three layers of tokens

| File | Layer | Example | Used by |
| --- | --- | --- | --- |
| `src/styles/base.css` | Base: raw values, never themed | `--base-color-green-8` | Functional and component tokens only |
| `src/styles/functional.css` | Functional: a role, follows the theme | `--bgColor-accent-muted` | Everything |
| `src/styles/components.css` | Component: one component's own need | `--sidebar-bgColor`, `--control-medium-size` | That component |

Functional names read `property-role-variant`. Variants go `default` → `muted`
(softer) → `emphasis` (stronger); text on an emphasis background is always
`fgColor-onEmphasis`. The dark theme redefines functional and component tokens
under `:root[data-theme="dark"]`; base tokens never change.

### Tailwind

`src/global.css` maps the tokens to Tailwind utilities with `@theme inline`, after
removing Tailwind's default palette, type sizes, radii, shadows and breakpoints.
Only values from the system can be written: `bg-canvas`, `text-fg-muted`,
`border-line`, `rounded-lg`, `shadow-lg`… Arbitrary values (`text-[15px]`,
`w-[560px]`) stay the exception, for one-off sizes. Colors
always come from a token, except label colors, computed from each label's hue.

The dark theme is a variant (`dark:`), driven by `data-theme` on `<html>`. It is
set before the first render from the user's setting, which starts from the
system preference and is theirs to change in Settings.

Shared building blocks live in `@layer components`: `.btn` (with `.btn-sm`,
`.btn-primary`, `.btn-secondary`), `.icon-btn` and `.chip`.

### Adding a color

1. If the raw value is new, add it to `base.css`.
2. Add a functional token (or a component token if only one component needs it)
   in both the light and dark blocks.
3. Map it in the `@theme inline` block of `global.css` to get a utility.

### Rules of thumb

- One accent, green. Yellow is reserved for stars and search highlights, red for
  danger.
- Sentence case everywhere, no uppercase labels.
- Motion only answers an action (opening a dialog or a conversation, a
  notification), and only under `motion-safe:`.
- Focus is a 2px outline in the accent color (`:focus-visible`), never removed.

## Tests

[Playwright](https://playwright.dev) projects, configured in `playwright.config.ts`:

| Command | What runs |
| --- | --- |
| `bun run test:e2e` | `e2e/browser`: what runs in the page alone (the HTML sanitizer, time zones, files read) in Chromium, Firefox, WebKit and a mobile viewport. No server needed. |
| `bun run test:e2e:app` | `e2e/app`: the app against the running stack, on the fixtures of `e2e/fixtures`. Each worker has a test account of its own, put back as the fixtures have it before each test; `--project=app-mobile` on a phone. |
| `bun run test:e2e:stack` | `e2e/stack`: sign-in and mail against the running stack, on the development accounts, one test at a time. |
| `bun run site:screenshots` | `e2e/site`: the presentation site's images (`website/dist/assets`), from the stack and its fixtures; not a test. |
| `bun run typecheck` | TypeScript, app and tests. |

The dev server starts on its own if it is not running. WebKit needs system
libraries on Linux: `bunx playwright install-deps webkit`.

The fixtures are real mail (`e2e/fixtures/mail/*.eml`, with what folder and flags each has in
`index.json`), events, contacts and Timu conversations, loaded into the stack through JMAP and
Timu's API as another client would. In the files, `{{me}}` is the test account's address and
`{{day+N}}` a day of the current week. The tests raise the mail server's request limits on the
development stack (`e2e/stack/stack.ts`), as they ask far more than people do.
