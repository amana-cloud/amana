# Built from the repository root (the Rust workspace): docker build -f sync/Dockerfile .
FROM rust:1.100-alpine AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY timu timu
COPY sync/Cargo.toml sync/Cargo.toml
COPY sync/src sync/src
RUN cargo build --release --locked --package amana-sync

# A static binary: nothing else is needed at run time.
FROM scratch
COPY --from=build /src/target/release/amana-sync /amana-sync
USER 65534
ENTRYPOINT ["/amana-sync"]
