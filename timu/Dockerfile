FROM rust:1.99-alpine AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY sync/Cargo.toml sync/Cargo.toml
COPY sync/src sync/src
COPY timu timu
RUN cargo build --release --locked --package amana-timu

FROM scratch
COPY --from=build /src/target/release/amana-timu /amana-timu
USER 65534
ENTRYPOINT ["/amana-timu"]
