FROM node:22-alpine3.23 AS builder

WORKDIR /app
ENV PRISMA_ENGINES_CACHE_DIR=/app/prisma-engines
ENV DATABASE_URL=postgresql://build:build@localhost:5432/build?schema=public
RUN apk add --no-cache openssl poppler-utils \
  && mkdir -p /app/prisma-engines

COPY package*.json ./
COPY tsconfig.json ./
COPY prisma ./prisma/

RUN npm ci

COPY . .

RUN npx prisma generate

# A failing test must stop the image before the runtime stage.
RUN npm test

FROM node:22-alpine3.23

WORKDIR /app
RUN apk add --no-cache openssl postgresql16-client su-exec
ENV PORT=3000
ENV UPLOAD_DIR=/app/uploads
ENV BACKUPS_DIR=/app/backups
ENV NODE_ENV=production
ENV PRISMA_ENGINES_CACHE_DIR=/app/prisma-engines

COPY --from=builder /app/package*.json ./
COPY --from=builder /app/tsconfig.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/prisma-engines ./prisma-engines
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/prisma ./prisma
RUN mkdir -p /app/uploads /app/backups /app/.seed-data \
  && chown -R node:node /app/uploads /app/backups /app/.seed-data
COPY docker-entrypoint.sh /app/
RUN chmod +x /app/docker-entrypoint.sh
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:3000/health/ready >/dev/null || exit 1

ENTRYPOINT ["/app/docker-entrypoint.sh"]
CMD ["node", "dist/server.js"]
