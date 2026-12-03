FROM rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94 AS source
WORKDIR /workspace/backend
COPY backend/Cargo.toml backend/Cargo.lock backend/rust-toolchain.toml backend/rustfmt.toml ./
COPY backend/crates ./crates
COPY locales/ru/cli.ftl /workspace/locales/ru/cli.ftl

FROM source AS verify
COPY demo_data/tbank_demo_statement.csv /workspace/demo_data/tbank_demo_statement.csv
RUN cargo test --workspace --locked

FROM source AS msrv
RUN rustup toolchain install 1.94.0 --profile minimal \
    && cargo +1.94.0 build --workspace --locked

FROM source AS build
RUN cargo build --release --locked -p holotes-server

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /workspace/backend/target/release/holotes-server /usr/local/bin/holotes-server
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/holotes-server"]
CMD ["serve"]
