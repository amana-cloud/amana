# Amana desktop

Amana's desktop client for Linux, macOS and Windows. It is written in Rust and
drawn by [Blitz](https://github.com/DioxusLabs/blitz), an HTML and CSS engine
without JavaScript, through Dioxus Native: screens are Dioxus components,
styled with CSS.

The crate is kept out of the services' Cargo workspace. Its library holds
what the app is made of, and its binary is the app:

- `core`: the session with the Amana server and its APIs, without any interface.
- `ui`: the theme, the fonts, and rendering without a window. Knows nothing of Amana's data.
- `app` (binary): the shell and the screens.

The look comes from the web client's own design tokens: `client/src/styles/`
is read at build time, then `assets/app.css`, which uses the tokens only. The
app ships Onest, the web client's typeface (`assets/fonts/`, SIL Open Font
License 1.1), and draws with the system's fonts what Onest lacks.

Dioxus Native is built without its network feature: nothing a page points to
is fetched.

The app talks to the Amana server alone, never to the identity provider. It
asks for the server first, which says how it signs people in, then signs in
through the server's sync service (`/api/auth`, see `docs/security.md`): with
the username and password typed in the app where the server takes them, or
on the provider's page in the system's browser, back on a loopback port. It
keeps the session token the service gives in the system's secret store
(Keychain, Credential Manager or Secret Service), by server: the person signs
in to several Amana instances, listed in the rail. The servers, and the one
shown last, are kept in the app's folder of the system's configuration folder:
`~/.config/amana` on Linux, `Amana` on macOS and Windows.

Signed in, the app registers this computer as a device of the person's
account, as the web app registers a browser, and keeps it in step with the
server: what end-to-end encryption needs. Its keys, made by the Matrix crypto
SDK, are kept in SQLite under `devices/` in the app's folder, encrypted with a
passphrase the secret store keeps beside the device's secret, and kept by
one process of the app at a time. A device the person forgets from another
one stays forgotten when the app opens again, and starts again, with new
keys, at their next sign-in; one whose keys are lost starts again at once,
the one it replaces forgotten at the server. Signing out stops it, the
server reached or not.

The lock of the rail opens the account's encryption identity, as the web app's
devices page does: made from this computer the first time, its recovery key
shown once and said kept before anything is made; this computer verified with
that key, its identity's private keys read back from the account and taken up
only if they are those the server publishes; or a new identity made with the
person's password when the key is lost. The secrets are kept as Matrix's
secret storage has them, which the web app reads and writes the same way.

The app speaks English and French, as the web and mobile apps: the system's
language chooses, English otherwise. Every text it shows is in
`src/app/i18n.rs`, in both.

```sh
cargo run --release
cargo run --release -- --capture shell.png --dark --lang fr
```

`--capture` draws the app without a window and saves it as a PNG; the tests
drive the app the same way, clicking the elements they name.

Building on Linux needs `pkg-config`, fontconfig (`libfontconfig-dev`) and
ALSA (`libasound2-dev`), for the microphone; and on every system CMake, which
builds the Opus encoder of voice messages.
The CI checks the crate with `cargo fmt --check`, `cargo clippy --all-targets
-- -D warnings` and `cargo test`, run from this folder.
