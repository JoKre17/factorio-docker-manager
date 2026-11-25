FROM node:24-alpine

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

WORKDIR /app
RUN mkdir -p /data && chmod 700 /data && chown node:node /data
COPY --chown=node:node package.json ./
COPY --chown=node:node src/ ./src/
COPY --chown=node:node public/ ./public/
COPY --chown=node:node config/ ./config/
COPY --chmod=755 docker/files/docker-entrypoint.sh /docker-entrypoint.sh

USER node
EXPOSE 3000
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "src/index.js"]
