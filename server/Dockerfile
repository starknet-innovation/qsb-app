# The QSB runtime image: one image for the api, coordinator and webhooks Cloud Run services, which
# pick their entry point by QSB_SERVICE (server/cloud-run.ts). terraform/scripts/build.mjs prepares
# the build context: the bundled server and the offline consensus adapter (consensus/), with this file.
# Cloud Run runs linux/amd64: docker build --platform linux/amd64 terraform/.build/image
FROM node:22.23.4-bookworm-slim@sha256:5ec23b7c622b00547753bc6ffd78085dd868a68aeb41c8e0a1418f033e13d96d
ENV NODE_ENV=production
WORKDIR /app
# Owned by root and not writable by the user the server runs as.
COPY server.cjs ./
COPY native/ ./native/
USER node
CMD ["node", "server.cjs"]
