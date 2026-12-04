FROM node:22-bookworm-slim AS build
WORKDIR /build
COPY package.json package-lock.json ./
RUN npm ci
COPY src ./src
COPY types.json ./
COPY base ./base
RUN npm run build

FROM gcr.io/go-containerregistry/crane:v0.22.1 AS crane

FROM node:22-bookworm-slim
ARG AMP_VERSION=0.0.1796328042-g1050db
ARG INSTABOX_VERSION=0.8.502
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g "@ampcode/cli@${AMP_VERSION}" "instabox@${INSTABOX_VERSION}" \
    && npm cache clean --force
COPY --from=crane /ko-app/crane /usr/local/bin/crane
COPY --from=build /build/dist/amp-orb-instabox.mjs /app/dispatch.mjs
COPY types.free.json /app/types.free.json
USER node
ENTRYPOINT ["amp", "orb", "provider", "/app/dispatch.mjs"]
