# Amana desktop

Amana's desktop client for Linux, macOS and Windows. It is written in Rust and
draws its whole interface itself on the GPU (winit, wgpu, glyphon).

The crate is kept out of the services' Cargo workspace. It has three parts:

- `core`: the session with the Amana server and its APIs, without any interface.
- `ui`: drawing and input. Knows nothing of Amana.
- `app`: the window and the screens.

```sh
cargo run --release
```

`AMANA_DESKTOP_CAPTURE=frame.png` saves the first frame shown as a PNG and
quits. `RUST_LOG=info` tells what the app is doing.

The CI checks the crate with `cargo fmt --check`, `cargo clippy --all-targets
-- -D warnings` and `cargo test`, run from this folder.
