# PostgreSQL 18 + pgvector (misma base que antes) + pgBackRest para backups cifrados y PITR.
# La imagen base trae el repositorio PGDG solo con el componente "18"; pgBackRest está en "main".
FROM pgvector/pgvector:pg18
RUN set -eux; \
    echo "deb [ signed-by=/usr/local/share/keyrings/postgres.gpg.asc ] http://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg-main.list; \
    apt-get update; \
    apt-get upgrade -y; \
    apt-get install -y --no-install-recommends pgbackrest; \
    rm -rf /var/lib/apt/lists/*; \
    install -d -o postgres -g postgres -m 0750 /var/log/pgbackrest /var/lib/pgbackrest /var/spool/pgbackrest /tmp/pgbackrest; \
    pgbackrest version
