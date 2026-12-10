#!/usr/bin/env bash
# Envoltorio de pgBackRest en el contenedor de desarrollo (Fase 12).
#   deploy/backup/pgbackrest.sh stanza-create | check | info
#   deploy/backup/pgbackrest.sh backup full|diff|incr
#   deploy/backup/pgbackrest.sh restore-point <nombre>     (marca un punto de restauración con nombre)
# Nunca ejecuta 'expire' (la retención requiere aprobación) ni 'restore' sobre el contenedor activo:
# la restauración se ensaya con deploy/backup/pitr-restore-drill.sh en un contenedor aislado.
set -euo pipefail
CONTAINER="${PG_CONTAINER:-omnicontact-postgres}"
STANZA=omnicontact
pgbr() { docker exec -u postgres "$CONTAINER" pgbackrest --stanza="$STANZA" "$@"; }
case "${1:-}" in
  stanza-create) pgbr stanza-create ;;
  check)         pgbr check ;;
  info)          pgbr info ;;
  backup)
    type="${2:-full}"; [[ "$type" =~ ^(full|diff|incr)$ ]] || { echo "Tipo inválido: $type" >&2; exit 2; }
    pgbr --type="$type" backup ;;
  restore-point)
    name="${2:?nombre requerido}"; [[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Nombre inválido" >&2; exit 2; }
    docker exec "$CONTAINER" sh -c "psql -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -Atc \"SELECT pg_create_restore_point('$name'), pg_switch_wal()\"" ;;
  *) echo "Uso: $0 stanza-create|check|info|backup <full|diff|incr>|restore-point <nombre>" >&2; exit 2 ;;
esac
