#!/usr/bin/env bash
# Simulacro de restauración PITR en un contenedor AISLADO (Fase 12).
#   deploy/backup/pitr-restore-drill.sh name <punto-de-restauración>
#   deploy/backup/pitr-restore-drill.sh time "<YYYY-MM-DD HH:MM:SS+00>"
#   deploy/backup/pitr-restore-drill.sh latest
# Garantías:
#  - Nunca toca el contenedor ni el volumen de desarrollo: datos en un volumen anónimo nuevo.
#  - Sin red (--network none), repositorio montado SOLO LECTURA y archive_mode=off en la copia
#    (la copia promovida no puede escribir WAL en el repositorio).
#  - La clave del repositorio se pasa en un env-file temporal 0600 que se borra al terminar.
#  - No usa 'docker stop/kill' (en este host AppArmor los bloquea): el proceso principal termina solo.
set -euo pipefail
cd "$(dirname "$0")/../.."
TYPE="${1:-latest}"; TARGET="${2:-}"
case "$TYPE" in
  name) [[ "$TARGET" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Nombre inválido" >&2; exit 2; } ;;
  time) [[ "$TARGET" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}\ [0-9:.]+(\+00|Z)?$ ]] || { echo "Fecha inválida" >&2; exit 2; } ;;
  latest) ;;
  *) echo "Uso: $0 name <punto>|time <fecha>|latest" >&2; exit 2 ;;
esac
IMAGE="${PG_IMAGE:-omnicontact/postgres:18-pgbackrest}"
REPO="${OMNICONTACT_BACKUP_REPO:-$HOME/omnicontact-backups/pgbackrest}"
NAME="omnicontact-pitr-drill-$$"
PGDATA=/var/lib/postgresql/18/docker
ENVF=$(mktemp); chmod 600 "$ENVF"
trap 'rm -f "$ENVF"' EXIT
grep -E '^PGBACKREST_REPO1_CIPHER_PASS=' .env > "$ENVF" || { echo "Falta PGBACKREST_REPO1_CIPHER_PASS en .env" >&2; exit 2; }

ex()  { docker exec -u postgres "$NAME" "$@"; }
sql() { ex psql -h /tmp -U postgres -d "${POSTGRES_DB:-omnicontact}" -AtXqc "$1"; }

# Proceso principal que termina al crear /tmp/stop (no requiere señales del demonio).
docker run -d --rm --name "$NAME" --network none --env-file "$ENVF" \
  -v "$REPO":/var/lib/pgbackrest:ro \
  -v "$PWD/deploy/postgres/pgbackrest.conf":/etc/pgbackrest/pgbackrest.conf:ro \
  --entrypoint sh "$IMAGE" -c 'mkdir -p /var/lib/postgresql/18/docker && chown -R postgres:postgres /var/lib/postgresql && chmod 700 /var/lib/postgresql/18/docker; while [ ! -f /tmp/stop ]; do sleep 1; done' >/dev/null
cleanup() {
  docker exec -u postgres "$NAME" pg_ctl stop -D "$PGDATA" -m fast >/dev/null 2>&1 || true
  docker exec "$NAME" touch /tmp/stop >/dev/null 2>&1 || true
  rm -f "$ENVF"
}
trap cleanup EXIT
sleep 2

opts=(--stanza=omnicontact --pg1-path="$PGDATA" --archive-mode=off --log-level-console=warn)
case "$TYPE" in
  name)   opts+=(--type=name --target="$TARGET" --target-action=promote) ;;
  time)   opts+=(--type=time --target="$TARGET" --target-action=promote) ;;
  latest) opts+=(--type=default) ;;
esac
t0=$(date +%s.%N)
ex pgbackrest "${opts[@]}" restore
t1=$(date +%s.%N)
ex pg_ctl start -D "$PGDATA" -w -t 600 -l /tmp/pg.log -o "-c listen_addresses='' -c unix_socket_directories=/tmp -c archive_mode=off" >/dev/null
for _ in $(seq 1 600); do
  [ "$(sql 'SELECT pg_is_in_recovery()' 2>/dev/null || echo t)" = "f" ] && break; sleep 0.5
done
t2=$(date +%s.%N)

echo "objetivo=$TYPE ${TARGET}"
echo "restauracion_s=$(echo "$t1 - $t0" | bc) recuperacion_s=$(echo "$t2 - $t1" | bc) total_s=$(echo "$t2 - $t0" | bc)"
echo "en_recuperacion=$(sql 'SELECT pg_is_in_recovery()') timeline=$(sql 'SELECT timeline_id FROM pg_control_checkpoint()')"
echo "conversaciones=$(sql 'SELECT count(*) FROM conversation.conversations') casos_pqrs=$(sql 'SELECT count(*) FROM cases.pqrs_cases') eventos_outbox=$(sql 'SELECT count(*) FROM integration.outbox_events') auditoria=$(sql 'SELECT count(*) FROM audit.audit_events')"
if [ "$(sql "SELECT to_regclass('ops_drill.marker') IS NOT NULL")" = "t" ]; then
  echo "marcador=$(sql "SELECT string_agg(etapa, ',' ORDER BY id) FROM ops_drill.marker")"
fi
# Integridad de la cadena de auditoría (hash encadenado) en la copia restaurada, por tenant.
echo "cadena_auditoria(validos/tenants/eventos)=$(sql "SELECT count(*) FILTER (WHERE v.is_valid) || '/' || count(*) || '/' || coalesce(sum(v.checked_events),0) FROM platform.tenants t CROSS JOIN LATERAL audit.verify_hash_chain(t.id) v")"
