#!/usr/bin/env bash
# Backup lógico CIFRADO de PostgreSQL (Fase 12) — complemento del backup físico/PITR de pgBackRest.
#   deploy/backup/pg-logical-backup.sh [etiqueta]
# Salida: $BACKUP_ROOT/<fecha>_<etiqueta>/{globals.sql.gpg, omnicontact.dump.gpg, SHA256SUMS}
# - Cifrado simétrico GPG AES-256 con la frase de $LOGICAL_BACKUP_PASSFILE (0600, fuera del repo).
# - Roles sin hashes de contraseña (--no-role-passwords): se restablecen desde el gestor de secretos.
# - No imprime secretos. No borra backups anteriores (la retención requiere aprobación).
set -euo pipefail
CONTAINER="${PG_CONTAINER:-omnicontact-postgres}"
BACKUP_ROOT="${BACKUP_ROOT:-$HOME/omnicontact-backups/logical}"
PASSFILE="${LOGICAL_BACKUP_PASSFILE:-$HOME/.omnicontact/backup/logical-backup.pass}"
LABEL="${1:-manual}"
[[ "$LABEL" =~ ^[A-Za-z0-9_-]+$ ]] || { echo "Etiqueta inválida" >&2; exit 2; }
[ -s "$PASSFILE" ] || { echo "Falta la frase de cifrado en $PASSFILE (ver docs/runbooks/backups-pitr.md)" >&2; exit 2; }
[ "$(stat -c %a "$PASSFILE")" = "600" ] || { echo "$PASSFILE debe tener permisos 0600" >&2; exit 2; }
umask 077
OUT="$BACKUP_ROOT/$(date -u +%Y-%m-%dT%H%M%SZ)_$LABEL"
mkdir -p "$OUT"
enc() { gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" --symmetric --cipher-algo AES256 --output "$1"; }
start=$(date +%s)
docker exec "$CONTAINER" sh -c 'pg_dumpall -U "$POSTGRES_USER" --globals-only --no-role-passwords' | enc "$OUT/globals.sql.gpg"
docker exec "$CONTAINER" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' | enc "$OUT/omnicontact.dump.gpg"
( cd "$OUT" && sha256sum globals.sql.gpg omnicontact.dump.gpg > SHA256SUMS )
# Verificación: descifrado completo (GPG comprueba la integridad, MDC) y conteo del índice.
dec() { gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$PASSFILE" --decrypt "$1"; }
dec "$OUT/omnicontact.dump.gpg" > /dev/null
dec "$OUT/globals.sql.gpg" > /dev/null
# pg_restore -l solo lee el índice y cierra la tubería: el corte de gpg ahí es esperado.
entries=$( { dec "$OUT/omnicontact.dump.gpg" 2>/dev/null || true; } | docker exec -i "$CONTAINER" pg_restore -l | grep -c '^[0-9]' || true)
[ "${entries:-0}" -gt 0 ] || { echo "El índice del backup está vacío o ilegible" >&2; exit 1; }
echo "backup=$OUT"
echo "bytes=$(du -cb "$OUT"/*.gpg | tail -1 | cut -f1) entradas_toc=$entries segundos=$(( $(date +%s) - start ))"
