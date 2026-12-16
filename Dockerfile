FROM node:22-bookworm-slim AS base
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/
COPY packages/auth/package.json packages/auth/
COPY packages/playback/package.json packages/playback/

FROM base AS build
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY tsconfig.json tsup.config.ts ./
COPY packages/server/tsconfig.json packages/server/
COPY packages/server/src packages/server/src
RUN npm run build -w @slimflux/video-server

FROM base AS worker
RUN mkdir -p /data/input /data/output && chown -R node:node /data
RUN npm ci --omit=dev --include=optional --ignore-scripts --no-audit --no-fund
COPY --from=build /app/packages/server/dist packages/server/dist
COPY deploy/*.mjs deploy/
ENV NODE_ENV=production
USER node
RUN node --input-type=module -e "import { doctor } from '@slimflux/video-server'; console.log(await doctor())"
CMD ["node","deploy/worker.mjs"]
