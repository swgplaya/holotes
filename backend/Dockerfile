# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya

FROM rust:1.100.0-bookworm@sha256:75d26c23c24cc6ea1cdabf0714a6bff8fd7bf3248716043fd7ae86dac7f41b94 AS source
WORKDIR /workspace/backend
COPY . /workspace/source
COPY backend/Cargo.toml backend/Cargo.lock backend/rust-toolchain.toml backend/rustfmt.toml ./
COPY backend/crates ./crates
COPY locales/ru/cli.ftl /workspace/locales/ru/cli.ftl
COPY locales/ru/frontend.ftl /workspace/locales/ru/frontend.ftl
RUN cd /workspace/source \
    && tar -czf /tmp/holotes-corresponding-source.tar.gz --verbatim-files-from -T SOURCE_FILES.txt \
    && xargs -r -d '\n' sha256sum < SOURCE_FILES.txt | sha256sum | cut -d ' ' -f 1 \
        > /tmp/holotes-source-set.sha256

FROM source AS verify
COPY demo_data/tbank_demo_statement.csv /workspace/demo_data/tbank_demo_statement.csv
RUN cargo test --workspace --locked

FROM source AS msrv
RUN rustup toolchain install 1.94.0 --profile minimal \
    && cargo +1.94.0 build --workspace --locked

FROM source AS build
ARG HOLOTES_VERSION=0.1.0
RUN cargo build --release --locked -p holotes-server
RUN case "$HOLOTES_VERSION" in ''|*[!0-9A-Za-z.+-]*) exit 1;; esac; \
    set -eu; test "${#HOLOTES_VERSION}" -le 128; \
    build=$(sha256sum target/release/holotes-server | cut -d ' ' -f 1); \
    archive=$(sha256sum /tmp/holotes-corresponding-source.tar.gz | cut -d ' ' -f 1); \
    printf '{"version":"%s","buildId":"%s","sourceSetId":"%s","sourceSha256":"%s","license":"AGPL-3.0-only","sourceUrl":"/backend-source.tar.gz"}\n' \
        "$HOLOTES_VERSION" "$build" "$(cat /tmp/holotes-source-set.sha256)" "$archive" > /tmp/backend-build-info.json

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
COPY --from=build /tmp/holotes-corresponding-source.tar.gz /usr/share/doc/holotes/holotes-corresponding-source.tar.gz
COPY --from=build /tmp/backend-build-info.json /usr/share/doc/holotes/backend-build-info.json
COPY --from=build /workspace/source/LICENSE /usr/share/doc/holotes/LICENSE
COPY --from=build /workspace/source/THIRD_PARTY_NOTICES.md /usr/share/doc/holotes/THIRD_PARTY_NOTICES.md
USER 10001:10001
ENTRYPOINT ["/usr/local/bin/holotes-server"]
CMD ["serve"]
