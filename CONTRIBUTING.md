# Contributing

Amana is in development: issues, questions and pull requests are welcome. To report a
vulnerability, follow [SECURITY.md](SECURITY.md) instead.

## Getting started

Run the stack and the web app as described in [Running it locally](README.md#running-it-locally).
The [documentation](docs/README.md) explains how the parts fit.

## Before opening a pull request

The checks CI runs:

```sh
cargo fmt --all --check                # the Rust workspace: sync/ and crates/
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

cd client
bun run typecheck                     # the app and the tests
bun run build                         # typecheck, lint, production build
bunx playwright test --project=chromium
```

The other browser projects and the tests against the real stack are described in
[client/README.md](client/README.md#tests).

## Conventions

- **One change per commit**, with a one-line message saying what changes for the people using Amana
  or working on it.
- **English** for code, comments, commit messages and documentation; the interface is translated in
  `client/src/i18n/`.
- **A test with each behaviour**: a Rust test next to the code in `sync/`, a Playwright test on the
  stack's fixtures in `client/e2e/app/` for the web app (`client/e2e/browser/` for what runs in the
  page alone).
- **Example data uses reserved names**: `.example`, `.test` or `.invalid` domains (RFC 2606), never a
  real one.
