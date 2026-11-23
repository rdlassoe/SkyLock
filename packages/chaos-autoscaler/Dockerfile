# syntax=docker/dockerfile:1.7
# Imagen multi-stage de chaos-autoscaler: build con pnpm (monorepo) -> runtime minimo, no-root.
FROM node:22.11-alpine AS base
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH
RUN corepack enable && corepack prepare pnpm@9.12.3 --activate
WORKDIR /repo

FROM base AS build
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store     pnpm install --offline --frozen-lockfile --filter "@skylock/chaos-autoscaler..."
RUN pnpm --filter "@skylock/chaos-autoscaler..." run build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store     pnpm --filter "@skylock/chaos-autoscaler" deploy --prod /out

FROM node:22.11-alpine AS runtime
ENV NODE_ENV=production PORT=7500
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 7500
HEALTHCHECK --interval=5s --timeout=2s --retries=5 --start-period=20s   CMD wget -qO- "http://127.0.0.1:${PORT}/health/startup" >/dev/null || exit 1
CMD ["node", "--enable-source-maps", "dist/index.js"]
