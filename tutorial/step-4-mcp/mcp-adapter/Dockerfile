# syntax=docker/dockerfile:1
# NOTE: until @dioschub/mcp-server is published (PR #9), package.json points at a local
# checkout (file:...), which is outside this build context, so the image does not build yet.
# ---- Build stage: compile the TypeScript adapter ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

# ---- Run stage: production deps only, non-root ----
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
USER node
# PORT, MERIDIAN_URL, HUB_URL, HUB_API_KEY, MCP_ADMIN_KEY, MCP_JWT_SECRET (and optionally
# DIOSC_TEST_USERS) come from the platform environment.
CMD ["node", "dist/run-live.js"]
