FROM node:24-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src/ ./src/
COPY release/ ./release/
COPY examples/storyboard.json ./examples/
RUN npm run typecheck && npm run build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund && rm .npmrc && npm cache clean --force
COPY --from=builder /app/dist/ ./dist/
# The model adapter hashes the original prompt bytes for the audit log.
COPY --from=builder /app/release/storyboard-v1.json ./release/
USER node
EXPOSE 3000
CMD ["node", "dist/server.js"]
