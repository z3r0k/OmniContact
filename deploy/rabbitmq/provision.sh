#!/usr/bin/env bash
# =============================================================================
# Aprovisiona el vhost y los usuarios de servicio de OmniContact con permisos mínimos.
# Para RabbitMQ autogestionado o cualquier servicio que exponga rabbitmqctl.
# (En servicios gestionados sin rabbitmqctl, aplique los mismos permisos por su consola/API:
#  docs/runbooks/rabbitmq-produccion.md §3.)
#
# Uso (las contraseñas se leen de variables de entorno, NUNCA de argumentos ni del historial):
#   OMNI_WORKER_MQ_PASSWORD=... OMNI_API_MQ_PASSWORD=... ./provision.sh [vhost]
# Idempotente: si el usuario existe, actualiza su contraseña y permisos.
# =============================================================================
set -euo pipefail
VHOST=${1:-omnicontact}
CTL=${RABBITMQCTL:-rabbitmqctl}
: "${OMNI_WORKER_MQ_PASSWORD:?defina OMNI_WORKER_MQ_PASSWORD}"
: "${OMNI_API_MQ_PASSWORD:?defina OMNI_API_MQ_PASSWORD}"
for p in "$OMNI_WORKER_MQ_PASSWORD" "$OMNI_API_MQ_PASSWORD"; do
  [ ${#p} -ge 24 ] || { echo "Las contraseñas deben tener al menos 24 caracteres" >&2; exit 1; }
done

DOMAIN_EX='(omnichannel|conversation|ai|routing|knowledge|qa|wfm|audit|notification)\.events'
WORKER_Q='notification\.dispatch(\.retry\.[0-9]+|\.dlq)?'

$CTL add_vhost "$VHOST" 2>/dev/null || true
$CTL set_vhost_limits -p "$VHOST" '{"max-connections": 500, "max-queues": 200}'

upsert_user() { # nombre, contraseña (por stdin)
  if $CTL -q list_users | awk '{print $1}' | grep -qx "$1"; then
    printf '%s' "$2" | $CTL change_password "$1" >/dev/null
  else
    printf '%s' "$2" | $CTL add_user "$1" >/dev/null
  fi
  $CTL set_user_tags "$1"   # sin tags: no accede a la consola de administración
}

# Worker: declara la topología, publica (exchanges de dominio y cola por defecto para
# reintentos/DLQ) y consume sus colas.
upsert_user svc-omnicontact-worker "$OMNI_WORKER_MQ_PASSWORD"
$CTL set_permissions -p "$VHOST" svc-omnicontact-worker \
  "^(${DOMAIN_EX}|omnicontact\.unrouted|unrouted\.events|${WORKER_Q})\$" \
  "^(${DOMAIN_EX}|omnicontact\.unrouted|unrouted\.events|${WORKER_Q}|amq\.default)\$" \
  "^(${DOMAIN_EX}|omnicontact\.unrouted|${WORKER_Q})\$"

# API: solo el puente de avisos (cola exclusiva temporal amq.gen-* sobre notification.events).
# No puede publicar en exchanges de dominio ni leer colas del worker.
upsert_user svc-omnicontact-api "$OMNI_API_MQ_PASSWORD"
$CTL set_permissions -p "$VHOST" svc-omnicontact-api \
  '^(amq\.gen-.*|notification\.events|omnicontact\.unrouted)$' \
  '^(amq\.gen-.*|omnicontact\.unrouted)$' \
  '^(amq\.gen-.*|notification\.events)$'

# Sin usuario guest
$CTL delete_user guest 2>/dev/null || true
echo "Aprovisionado vhost=$VHOST (usuarios: svc-omnicontact-worker, svc-omnicontact-api)"
