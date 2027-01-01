# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS offer
WORKDIR /workspace/source
COPY . .
RUN node frontend/scripts/corresponding-source.mjs --backend-source /tmp

FROM rust:1.100.1-bookworm@sha256:ee8a3230f0354f37138a93947f3e75893448215e160623e125340aa2da114b1d AS compile
WORKDIR /workspace/backend
COPY backend/Cargo.toml backend/Cargo.lock backend/rust-toolchain.toml backend/rustfmt.toml ./
RUN test "$(rustc --version | cut -d ' ' -f 2)" = "1.100.1"
COPY backend/crates ./crates
COPY locales/ru/cli.ftl locales/ru/frontend.ftl /workspace/locales/ru/

FROM compile AS verify
COPY demo_data/tbank_demo_statement.csv /workspace/demo_data/tbank_demo_statement.csv
RUN cargo test --workspace --locked
COPY --from=offer /tmp/holotes-corresponding-source.tar.gz /tmp/holotes-source-set.sha256 /tmp/

FROM compile AS msrv
RUN rustup toolchain install 1.94.0 --profile minimal \
    && test "$(rustc +1.94.0 --version | cut -d ' ' -f 2)" = "1.94.0" \
    && cargo +1.94.0 build --workspace --locked

FROM compile AS build
RUN cargo build --release --locked -p holotes-server

FROM offer AS metadata
ARG HOLOTES_VERSION=0.1.0
COPY --from=build /workspace/backend/target/release/holotes-server /tmp/holotes-server
RUN node frontend/scripts/corresponding-source.mjs --backend-info /tmp

FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ARG HOLOTES_VERSION=0.1.0
ARG HOLOTES_SOURCE_REPOSITORY=https://github.com/swgplaya/holotes
LABEL org.opencontainers.image.licenses="AGPL-3.0-only" \
    org.opencontainers.image.title="HOLOTES Backend" \
    org.opencontainers.image.description="HOLOTES Rust backend service" \
    org.opencontainers.image.vendor="HOLOTES project" \
    org.opencontainers.image.source="${HOLOTES_SOURCE_REPOSITORY}" \
    org.opencontainers.image.url="${HOLOTES_SOURCE_REPOSITORY}" \
    org.opencontainers.image.documentation="${HOLOTES_SOURCE_REPOSITORY}#readme" \
    org.opencontainers.image.version="${HOLOTES_VERSION}"
RUN apt-get update && apt-get install -y --no-install-recommends curl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /workspace/backend/target/release/holotes-server /usr/local/bin/holotes-server
COPY --from=metadata /tmp/holotes-corresponding-source.tar.gz /tmp/backend-build-info.json /usr/share/doc/holotes/
COPY --from=offer /workspace/source/LICENSE /workspace/source/THIRD_PARTY_NOTICES.md /usr/share/doc/holotes/
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/holotes-server"]
CMD ["serve"]
