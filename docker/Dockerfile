FROM --platform=$BUILDPLATFORM node:24-alpine AS web-builder

WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/ ./
RUN npm run build

FROM node:24-alpine

LABEL org.opencontainers.image.source="https://github.com/JoKre17/factorio-docker-manager"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app
RUN mkdir -p /data && chmod 700 /data && chown node:node /data
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ ./src/
COPY --from=web-builder --chown=node:node /web/dist ./public
COPY --chown=node:node config/ ./config/
COPY --chmod=755 docker/files/docker-entrypoint.sh /docker-entrypoint.sh

USER node
EXPOSE 3000
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "src/index.js"]
