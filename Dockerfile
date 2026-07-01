# syntax=docker/dockerfile:1

# ---- Build stage ----
FROM node:24-bookworm-slim AS build
WORKDIR /app

# Build tools needed for native modules (@discordjs/opus, libsodium).
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm install

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Drop dev dependencies for the runtime image.
RUN npm prune --omit=dev

# ---- Runtime stage ----
FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production

# ffmpeg is required by the audio pipeline (prism-media / discord.js).
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./

# Config is mounted at runtime; see docker-compose.example.yml.
# The RTP media port range must be published to the host (see compose file).
CMD ["node", "dist/index.js"]
