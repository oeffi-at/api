# syntax=docker/dockerfile:1
#
# API und Importe in einem Image, siehe docs/DEPLOYMENT.md. Die Konfiguration
# kommt zur Laufzeit aus Umgebungsvariablen (.env.example).

ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
# CI=true: pnpm darf node_modules ohne Rueckfrage neu aufbauen.
ENV CI=true
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN pnpm build && pnpm install --prod --frozen-lockfile

FROM ${NODE_IMAGE}
WORKDIR /app
ENV NODE_ENV=production PORT=3000
# NOTIFY_STATE_DIR (Standard ./var) muss fuer den Benutzer node beschreibbar sein.
RUN mkdir var && chown node:node var
# package.json gehoert dazu: die API liest ihre Version daraus.
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/v1/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "dist/app/server.js"]
