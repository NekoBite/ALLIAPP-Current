# One image for all three ALLI APP processes. docker/compose.yaml starts it three times.
# No secret goes in here: .env and .env.payout stay on the server and are mounted when a container starts.
FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY migrations ./migrations
COPY scripts ./scripts
COPY public ./public
COPY web ./web
COPY src ./src
USER 61001:61001
CMD ["node", "src/server.js"]
