# SPDX-License-Identifier: AGPL-3.0-only
# SPDX-FileCopyrightText: 2026 swgplaya

ARG HOLOTES_VERSION=0.1.0
ARG HOLOTES_SOURCE_REPOSITORY=https://github.com/swgplaya/holotes
ARG HOLOTES_SOURCE_OFFER_URL=/source.tar.gz

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS node
FROM node AS build
WORKDIR /workspace/source/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY frontend/index.html frontend/tsconfig.json ./
COPY frontend/src ./src
COPY frontend/public ./public
COPY frontend/scripts/locales.mjs ./scripts/locales.mjs
COPY locales ../locales
RUN npm run build:web

FROM node AS offer
ARG HOLOTES_VERSION
ARG HOLOTES_SOURCE_OFFER_URL
ENV HOLOTES_VERSION=${HOLOTES_VERSION}
ENV HOLOTES_SOURCE_OFFER_URL=${HOLOTES_SOURCE_OFFER_URL}
WORKDIR /workspace/source
COPY . .
COPY --from=build /workspace/source/frontend/dist/index.html ./frontend/dist/index.html
RUN node frontend/scripts/corresponding-source.mjs

FROM caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0
ARG HOLOTES_VERSION
ARG HOLOTES_SOURCE_REPOSITORY
LABEL org.opencontainers.image.title="HOLOTES Web" \
    org.opencontainers.image.description="HOLOTES web application and HTTPS frontend" \
    org.opencontainers.image.vendor="HOLOTES project" \
    org.opencontainers.image.licenses="AGPL-3.0-only" \
    org.opencontainers.image.source="${HOLOTES_SOURCE_REPOSITORY}" \
    org.opencontainers.image.url="${HOLOTES_SOURCE_REPOSITORY}" \
    org.opencontainers.image.documentation="${HOLOTES_SOURCE_REPOSITORY}#readme" \
    org.opencontainers.image.version="${HOLOTES_VERSION}"
COPY frontend/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /workspace/source/frontend/dist /srv/holotes
COPY --from=offer /workspace/source/frontend/dist/source.tar.gz /workspace/source/frontend/dist/build-info.json /srv/holotes/
COPY --from=offer /workspace/source/LICENSE /workspace/source/THIRD_PARTY_NOTICES.md /srv/holotes/
