# The relay's container for Cloud Run (gcloud run deploy --source server/relay builds it).
# Small: Node on Alpine, production dependencies only (the one library, ws), run as the image's non-root "node" user.
FROM node:22.23.4-alpine3.24
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY src ./src
USER node
# Cloud Run sets PORT (8080 by default); main.ts listens on it.
EXPOSE 8080
CMD ["node", "src/main.ts"]
