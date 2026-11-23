FROM rust:1.99-alpine AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
RUN cargo build --release --locked

# A static binary: nothing else is needed at run time.
FROM scratch
COPY --from=build /src/target/release/amana-sync /amana-sync
USER 65534
ENTRYPOINT ["/amana-sync"]
