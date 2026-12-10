# syntax=docker/dockerfile:1.7
# Imagen de la API y del worker (mismo artefacto; cambia el comando).
# Multi-etapa, usuario no root (node, uid 1000) y solo dependencias de producción en la etapa final.
ARG NODE_IMAGE=node:24-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --workspace=apps/api --include-workspace-root=false --no-audit --no-fund
COPY apps/api/tsconfig.json apps/api/tsconfig.json
COPY apps/api/src apps/api/src
RUN npm --workspace=apps/api run build

FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --workspace=apps/api --include-workspace-root=false --omit=dev --no-audit --no-fund \
 && mkdir -p apps/api/node_modules \
 && npm cache clean --force

FROM ${NODE_IMAGE} AS runtime
# tini como PID 1: reenvía señales (apagado ordenado) y recoge procesos huérfanos (extracción aislada).
# Parches de seguridad del sistema base y sin npm/npx/corepack en ejecución (no se usan y arrastran CVE propios).
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends tini \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
ENV NODE_ENV=production \
    NODE_OPTIONS=--enable-source-maps
WORKDIR /app
COPY --from=prod-deps --chown=root:root /repo/node_modules /app/node_modules
COPY --from=prod-deps --chown=root:root /repo/apps/api/node_modules /app/apps/api/node_modules
COPY --from=build --chown=root:root /repo/apps/api/dist /app/apps/api/dist
COPY --chown=root:root apps/api/package.json /app/apps/api/package.json
# El código pertenece a root y es de solo lectura para el proceso; los datos van en volúmenes.
USER node
WORKDIR /app/apps/api
EXPOSE 3001
HEALTHCHECK --interval=15s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||3001)+'/api/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js"]
