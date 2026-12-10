# syntax=docker/dockerfile:1.7
# Frontend estático servido por nginx sin privilegios (uid 101, puerto 8080).
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --workspace=apps/web --include-workspace-root=false --no-audit --no-fund
COPY apps/web apps/web
RUN npm --workspace=apps/web run build

FROM nginxinc/nginx-unprivileged:1.29-alpine AS runtime
# Parches de seguridad del sistema base; después se vuelve al usuario sin privilegios (101).
USER root
RUN apk upgrade --no-cache
USER 101
COPY deploy/docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --retries=5 CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1
