#!/usr/bin/env bash
# Control de migraciones para CI/CD (Fase 12) — estrategia expand/contract.
#  1. Desde la 21 (inicio de la remediación) cada migración NN_*.sql tiene su NN_*.down.sql.
#  2. Operaciones destructivas de esquema (fase "contract": DROP TABLE/COLUMN/SCHEMA/TYPE, RENAME,
#     TRUNCATE como sentencia) exigen la línea anterior "-- contract-approved: <motivo y aprobación>".
#     Las migraciones ya aplicadas antes de esta regla (BASELINE) no se editan: quedan exentas.
#  3. Cada migración desde la 21 está montada en docker-compose.yml (instalación limpia completa).
#  4. Numeración única y sin huecos desde la 21.
set -euo pipefail
cd "$(dirname "$0")/../.."
DIR=database/scripts
BASELINE_CONTRACT="21 22 33"   # aplicadas antes de la regla; revisadas en sus informes de fase
fail=0; err() { echo "ERROR: $*" >&2; fail=1; }
prev=20
for f in $(ls "$DIR"/[0-9][0-9]_*.sql | grep -v '\.down\.sql$' | sort); do
  base=$(basename "$f"); n=${base%%_*}; n10=$((10#$n))
  [ "$n10" -lt 21 ] && continue
  [ "$n10" -eq $((prev + 1)) ] || err "$base: numeración no consecutiva (anterior $prev)"
  prev=$n10
  [ -f "${f%.sql}.down.sql" ] || err "$base: falta ${base%.sql}.down.sql"
  grep -q "database/scripts/$base:" docker-compose.yml || err "$base: no está montada en docker-compose.yml"
  if ! [[ " $BASELINE_CONTRACT " == *" $n "* ]]; then
    awk -v F="$base" '
      BEGIN { IGNORECASE = 1 }
      /^[[:space:]]*--/ { prevline = $0; next }
      /^[[:space:]]*(GRANT|REVOKE)[[:space:]]/ { prevline = $0; next }   # privilegios, no destruyen datos
      /(^|[^A-Z_])(DROP[[:space:]]+(TABLE|COLUMN|SCHEMA|TYPE)|RENAME[[:space:]]+(COLUMN|TO))|^[[:space:]]*TRUNCATE[[:space:]]/ {
        if (prevline !~ /contract-approved:/) { printf "ERROR: %s:%d: operación destructiva sin \"-- contract-approved:\": %s\n", F, NR, $0; bad = 1 }
      }
      { prevline = $0 }
      END { exit bad }' "$f" >&2 || fail=1
  fi
done
[ "$fail" -eq 0 ] && echo "migraciones OK (21..$prev con reversión, montadas y sin contract sin aprobar)"
exit "$fail"
