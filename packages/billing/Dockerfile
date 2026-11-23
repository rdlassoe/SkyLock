# syntax=docker/dockerfile:1.7
# Imagen multi-stage de billing: build con pnpm (monorepo) -> runtime minimo, no-root.
FROM node:22.11-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store     pnpm install --offline --frozen-lockfile --filter "@skylock/billing..."
RUN pnpm --filter "@skylock/billing..." run build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store     pnpm --filter "@skylock/billing" deploy --prod /out

FROM node:22.11-alpine AS runtime
ENV NODE_ENV=production PORT=7400
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 7400
HEALTHCHECK --interval=5s --timeout=2s --retries=5 --start-period=20s   CMD wget -qO- "http://127.0.0.1:${PORT}/health/startup" >/dev/null || exit 1
CMD ["node", "--enable-source-maps", "dist/index.js"]
