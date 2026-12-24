FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY migrations ./migrations
COPY tests ./tests
COPY vitest.config.ts eslint.config.js ./
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
# Allow remote TCP handshakes to finish before trying the next DNS address.
ENV NODE_OPTIONS=--network-family-autoselection-attempt-timeout=2000
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist/src ./dist/src
COPY --from=build /app/dist/scripts/migrate.js ./dist/scripts/migrate.js
COPY migrations ./migrations
USER node
EXPOSE 3000
CMD ["sh", "-c", "npm run migrate:compiled && exec node dist/src/server.js"]
