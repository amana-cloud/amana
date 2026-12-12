FROM rust:1.100-alpine AS build
# The certificate authorities the S3 client trusts, copied into the final image.
RUN apk add --no-cache ca-certificates
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates crates
COPY sync/Cargo.toml sync/Cargo.toml
COPY sync/src sync/src
COPY timu timu
RUN cargo build --release --locked --package amana-timu

FROM scratch
COPY --from=build /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /src/target/release/amana-timu /amana-timu
USER 65534
ENTRYPOINT ["/amana-timu"]
