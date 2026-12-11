# OmniContact AI Contact Center — Plataforma Full-Stack Empresarial

Plataforma SaaS B2B omnicanal construida por los **dos Equipos Multidisciplinarios Especializados** (Equipo PostgreSQL + Equipo de Desarrollo Full-Stack & QA, nivel +10 años de experiencia por rol), basada en el *OmniContact AI Contact Center Blueprint Integral v2.0*.

## 1. Skills Profesionales Creados (`.agents/skills/`)

### Equipo Multidisciplinario PostgreSQL
| Skill | Ruta | Rol |
| :--- | :--- | :--- |
| **Arquitecto PostgreSQL** | [postgres-architect/SKILL.md](./.agents/skills/postgres-architect/SKILL.md) | Modelado multi-tenant, FKs compuestas, RLS, particionamiento, PL/pgSQL, RAG híbrido (`pgvector`), auditoría SHA-256 |
| **Ingeniero Cloud PostgreSQL** | [postgres-cloud-engineer/SKILL.md](./.agents/skills/postgres-cloud-engineer/SKILL.md) | Roles de mínimo privilegio, PgBouncer (`SET LOCAL`), HA/DR/PITR, tuning de autovacuum/fillfactor y particiones |
| **Ingeniero Analista de Datos PG** | [postgres-data-analyst-engineer/SKILL.md](./.agents/skills/postgres-data-analyst-engineer/SKILL.md) | Diccionario KPI, vistas `security_invoker`, Contact 360, KPIs separados IA vs Humano, QA 100%, WFM (WAPE/Bias) y MVs |
| **Equipo PostgreSQL Unificado** | [postgres-multidisciplinary-team/SKILL.md](./.agents/skills/postgres-multidisciplinary-team/SKILL.md) | Orquestación de los 3 especialistas PG y puertas de aprobación cruzada |

### Equipo Multidisciplinario de Desarrollo de Software
| Skill | Ruta | Rol |
| :--- | :--- | :--- |
| **Ing. Especializado en Front-End** | [frontend-lead-engineer/SKILL.md](./.agents/skills/frontend-lead-engineer/SKILL.md) | React 19, TypeScript, Vite, Tailwind, TanStack Query, Recharts, WebSockets y WCAG 2.2 AA |
| **Ing. Especializado en Back-End** | [backend-lead-engineer/SKILL.md](./.agents/skills/backend-lead-engineer/SKILL.md) | Node.js, TypeScript, NestJS Modular Monolith, PostgreSQL RLS (`SET LOCAL`), OpenAPI, Socket.IO y AI Orchestrator |
| **Ing. Especializado en QA** | [qa-automation-engineer/SKILL.md](./.agents/skills/qa-automation-engineer/SKILL.md) | Pirámide de pruebas automatizadas, integración API+PostgreSQL, pruebas negativas RLS/BOLA y adversariales RAG/IA |
| **Ing. Especializado en Pruebas Funcionales** | [functional-testing-engineer/SKILL.md](./.agents/skills/functional-testing-engineer/SKILL.md) | Matriz de trazabilidad `R1–R15`, validación E2E de negocio por rol, SoD, SLA/PQRS y conciliación KPI |
| **Equipo Desarrollo Unificado** | [software-dev-multidisciplinary-team/SKILL.md](./.agents/skills/software-dev-multidisciplinary-team/SKILL.md) | Orquestación de los 4 especialistas de desarrollo, matriz RACI y puertas de calidad |

## 2. Arquitectura del Monorepo

- **`database/`**: PostgreSQL 18 + `pgvector 0.8.7` (`16` schemas, `139` tablas lógicas, `135` tablas con `ENABLE + FORCE RLS`, `160` particiones y datos sintéticos realistas de desarrollo: 5 organizaciones y ~3 000 registros).
  - [omnicontact_full_database.sql](./database/omnicontact_full_database.sql)
  - [03_seed_test_dataset.sql](./database/dev/03_seed_test_dataset.sql) y [05_seed_realistic_dataset.sql](./database/dev/05_seed_realistic_dataset.sql)
- **`apps/api/`**: Backend **NestJS + TypeScript + `pg` + Swagger/OpenAPI + Socket.IO** con 3 pools segregados (`omnicontact_app_user`, `omnicontact_analytics_user`, `omnicontact_auditor_user`) ejecutando `platform.set_tenant_context(...)` en cada transacción.
- **`apps/web/`**: Frontend **React 19 + TypeScript + Vite + Tailwind CSS + TanStack Query + Recharts** cubriendo todos los módulos del Capítulo 20 del Blueprint: Login multi-tenant, Agent Desktop (Inbox, Copiloto RAG con citas, ACW editable), Contact 360, Supervisor Console, Coordinación/PQRS, Knowledge Studio (SoD + búsqueda RAG híbrida), QA Studio 100%, Analytics IA vs Humano, WFM Forecasting, Capacitación y Admin/Auditoría SHA-256.

## 3. Arranque Rápido en Local

```bash
# 1. Levantar PostgreSQL 18 + pgvector (si no está corriendo)
docker compose up -d --wait

# 2. Iniciar Backend API (puerto 3001, Swagger en /api/docs)
npm run dev:api

# 3. En otra terminal, iniciar Frontend Web (puerto 5173)
npm run dev:web
```

- **Frontend:** http://localhost:5173
- **Swagger / OpenAPI:** http://localhost:3001/api/docs (apagado en producción salvo `API_DOCS_ENABLED=true`)
- **Health Check:** http://localhost:3001/api/v1/health (200 u 503; la versión de PostgreSQL y las extensiones salen en el registro de arranque)

## 4. Compilación y Pruebas QA / Funcionales

```bash
# Compilar Backend + Frontend
npm run build

# Ejecutar pruebas E2E Backend + PostgreSQL real (R1-R15) y pruebas UI Frontend
npm run test
```

## 5. Auditoría funcional y de seguridad (2026-11-28)

El informe completo contra el Manual Funcional (M01–M27, P01–P12, R01–R15) y el Blueprint v2.0 está en

Cambios relevantes para operar el entorno local:

- **Base de datos:** aplicar [20_security_hardening_audit_fixes.sql](./database/scripts/20_security_hardening_audit_fixes.sql)
  y [07_seed_role_assignments.sql](./database/dev/07_seed_role_assignments.sql) sobre bases existentes. En instalaciones
  nuevas, `docker compose up` ya los ejecuta junto con los datos de prueba.
- **La API ya no usa el superusuario `postgres`**: el ingreso se resuelve con funciones acotadas.
- **Permisos en el servidor**: cada endpoint exige una capacidad (`apps/api/src/auth/permissions.ts`).
- **Webhooks entrantes**: `POST /webhooks/inbound/{channelAccountId}` con cabeceras
  `x-omnicontact-timestamp` y `x-omnicontact-signature: sha256=HMAC(secreto, "timestamp.cuerpo")`.
- **IA**: funciona sin proveedor LLM (reglas + respuesta extractiva con cita). La telemetría registra 0 tokens y 0 USD.

## 6. Remediación — Fase 1: MFA, break-glass y tiempo real (2026-12-02)


- **Base de datos existente:** aplicar `database/scripts/21_mfa_breakglass_session_hardening.sql` antes de usar esta versión de la
  API (el login la necesita). Reversión: `21_mfa_breakglass_session_hardening.down.sql`. En instalaciones nuevas, `docker compose up` ya lo ejecuta.
- **MFA (TOTP) obligatorio** para `TENANT_ADMIN`, `SECURITY_OFFICER`, `AUDITOR` y roles personalizados con permisos sensibles.
  `POST /auth/session` responde `201` (sesión) o `202` (desafío MFA o enrolamiento obligatorio).
- **Variables nuevas:** `MFA_ENCRYPTION_KEY` (obligatoria en producción) y `WS_SESSION_RECHECK_MS` (ver `.env.example`).
- **Desarrollo:** `npm --workspace=apps/api run dev:seed-mfa` enrola un TOTP conocido en las cuentas demo `admin@`, `seguridad@` y `auditor@` (solo fuera de producción).
- **Pruebas de API:** `npm run test:api` exige una base con el script 21 aplicado (el `globalSetup` enrola la fixture y abre las sesiones de administrador).

## 7. Cierre de la Fase 1: alcance, roles de seguridad y rol único (2026-12-05)


- **Base existente:** aplicar `database/scripts/22_single_role_security_roles.sql` y luego `23_security_officer_mfa_reset.sql` (atómicos; reversión con los `.down.sql`).
  Se detiene si encuentra un rol personalizado llamado `SECURITY_OFFICER`/`AUDITOR` o personas con varios roles.
- **Un rol por persona:** asignar dos roles responde `409 SINGLE_ROLE_ONLY`. Para capacidades combinadas se crea un rol nuevo en *Roles*;
  no se aceptan permisos incompatibles (`409 SOD_CONFLICT`), por ejemplo editar y publicar conocimiento.
- **Alcance del asesor:** sin `conversation.monitor`, solo ve los casos, contactos y tareas asignados a él. Lo ajeno responde 404.
- **Retención de auditoría:** solo `SECURITY_OFFICER` (ya no `TENANT_ADMIN`).
- **Cuentas demo nuevas** (misma contraseña de desarrollo, MFA obligatorio): `seguridad@acmefin.co`, `auditor@acmefin.co`,
  `seguridad@novahealth.mx`, `auditor@novahealth.mx`.

## 8. Remediación — Fase 2: mensajería confiable y notificaciones (2026-12-05)

Contrato: [docs/contracts/eventos-de-dominio.md](./docs/contracts/eventos-de-dominio.md)

- **Base existente:** aplicar `database/scripts/24_messaging_outbox_inbox_dlq.sql` y luego `25_legacy_outbox_producers.sql` (atómicos e idempotentes; reversión con los `.down.sql` en orden inverso). Sin ellos, las operaciones que publican eventos fallan.
- **RabbitMQ (solo desarrollo):** `docker compose up -d rabbitmq` y `RABBITMQ_URL` en `.env` (ver `.env.example`). Sin broker la API funciona y los eventos esperan en la Outbox.
- **Worker:** `npm --workspace=apps/api run dev:worker` (o `run worker` tras el build). Publica la Outbox, entrega avisos y vigila vencimientos y backlog.
- **Avisos:** campana en la cabecera (`GET /api/v1/notifications`). Administración de la mensajería en `/api/v1/admin/messaging/*` (permiso `integration.messaging.manage`, con MFA).
- **Eventos anteriores a la migración 24:** no se publican. Su tratamiento requiere aprobación (`database/ops/f2_archive_legacy_outbox.sql`, simulación por defecto).
- **Pruebas con broker:** exigen `RABBITMQ_TEST_URL` (broker desechable); la `RABBITMQ_URL` de `.env` se ignora a propósito.

## 9. Remediación — Fase 3: auditoría inmutable, checkpoints firmados y retención (2026-12-06)

Contrato: [docs/contracts/auditoria-checkpoints.md](./docs/contracts/auditoria-checkpoints.md)

- **Base existente:** aplicar `database/scripts/26_audit_signed_checkpoints_worm.sql` (atómica e idempotente). Su `.down.sql` se niega a revertir si ya hay evidencia de la Fase 3.
- **Clave de desarrollo:** `npm --workspace=apps/api run audit:keygen` (fuera del repositorio) y las variables `AUDIT_*` de `.env.example`. El worker firma checkpoints periódicos.
- **Verificar:** `npm --workspace=apps/api run audit:verify -- --source both --store-dir <carpeta> --trusted-keys <carpeta de claves públicas>`.
- **La carpeta de evidencias de desarrollo NO es WORM.** El WORM real (Object Lock) y el KMS quedan para la Fase 12, y los plazos de retención requieren aprobación legal.

## 10. Remediación — Fase 4: PQRS con calendarios hábiles, SLA versionado y evidencia (2026-12-06)


- **Base existente:** aplicar `database/scripts/27_pqrs_sla_business_calendars.sql` (atómica e idempotente) y, solo en desarrollo, `database/dev/09_seed_synthetic_sla_calendars.sql`. El `.down.sql` se niega a revertir si ya hay datos de la Fase 4.
- **Vencimientos en minutos hábiles:** según el calendario de la jurisdicción (zona IANA, festivos, cierres) y la política más específica. El caso guarda la versión aplicada. Los casos anteriores quedan como legado (minutos corridos), sin recalcular.
- **Configuración:** `/api/v1/sla/calendars` y `/api/v1/sla/policies`. Borrador → aprobación por otra persona con MFA → versión inmutable. `/api/v1/sla/simulate` sirve para verificar antes de aprobar.
- **Sin valor legal:** el calendario y las políticas de desarrollo son **sintéticos** (sin festivos, sin plazos legales). Los plazos reales requieren decisión de negocio/legal.
- **Evidencia:** `/api/v1/cases/:id/communications`. No se envía nada a clientes.

## 11. Remediación — Fase 5: QA automática, cobertura, calibración y apelaciones (2026-12-06)


- **Base existente:** aplicar `database/scripts/28_qa_automatic_evaluation.sql` (atómica e idempotente; requiere la 24 y la 26) y, solo en desarrollo, `database/dev/10_seed_synthetic_qa_scorecard.sql`. El `.down.sql` se niega a revertir si ya hay datos operativos de la Fase 5. **El worker nuevo requiere la 28.**
- **Evaluación automática:** el worker evalúa cada interacción elegible con reglas deterministas (`QA_RULES@1.0.0`) y evidencia localizable. Los criterios semánticos quedan pendientes de revisión humana: no hay motor de IA aprobado.
- **Cobertura con denominadores:** cada interacción terminada queda evaluada o como **excepción con motivo**. Ninguna sale del denominador.
- **Scorecards:** borrador → publicación por otra persona con MFA → versión inmutable. El scorecard de desarrollo es **sintético y no se puede publicar**. Hasta publicar uno real, las interacciones elegibles quedan como excepción `NO_PUBLISHED_SCORECARD`.
- **Calibración y apelaciones** con segregación de funciones e historial (original y final). Los datos del seed se marcan `SEED_DEMO` y no cuentan en los indicadores.
- **Ninguna puntuación genera sanciones ni decisiones laborales.**

## 12. Remediación — Fase 6: Knowledge Studio y pipeline documental (2026-12-06)


- **Base existente:** aplicar `database/scripts/29_knowledge_ingestion_pipeline.sql` (atómica e idempotente; requiere la 26). El `.down.sql` se niega a revertir si ya hay archivos, concesiones o versiones del pipeline. **La API y el worker de esta fase requieren la 29.**
- **Carga de archivos** (PDF, DOCX, XLSX, PPTX, CSV, TXT, Markdown, HTML) con validación por contenido real: se rechazan macros, ejecutables, tipos disfrazados, PDF con JavaScript, cifrados y bombas zip. El rechazo queda registrado y el archivo no se guarda.
- **Original privado:** cifrado (AES-256-GCM) y verificable por SHA-256. Descarga solo con enlace de un solo uso, auditado. El almacén local es **solo de desarrollo**: en producción la aplicación no arranca hasta tener un adaptador aprobado.
- **Antivirus ClamAV** (`docker compose up -d clamav`), que falla cerrado. **Extracción en proceso aislado** con límites de memoria y tiempo.
- **Calidad y estados:** sin calidad verificada, sin ACL explícita o sin antivirus limpio no se aprueba ni se publica. Un PDF escaneado queda «requiere OCR» (no hay OCR). Revocar o vencer saca los fragmentos de la búsqueda al instante.
- **Embeddings:** deterministas de desarrollo (`DEV_DETERMINISTIC_1536_V0`, no productivos); el proveedor real llega en la Fase 7. Los documentos del seed se muestran como «Demo / heredado sin verificar».

## 13. Remediación — Fase 7: proveedores IA, orquestador, RAG y guardrails (2026-12-06)


- **Base existente:** aplicar `database/scripts/30_ai_providers_guardrails.sql` (atómica e idempotente; requiere la 29). Re-etiqueta el seed de IA como **demo no contratado** (proveedores no aprobados, despliegues inactivos, interacciones `SEED_DEMO` fuera de los KPI) y guarda los valores originales para el `.down.sql`. **La API de esta fase requiere la 30.**
- **Proveedores neutrales por HTTP** (sin SDK): Gemini `generateContent`, OpenAI Chat Completions y compatibles, Anthropic Messages. La base guarda solo **referencias** a la credencial (`env://`, `file://` solo en desarrollo, `sm://`), nunca la clave. Proveedores de prueba solo con datos sintéticos declarados por el tenant.
- **Versionado** de agentes y prompts con aprobación por otra persona, publicación, rollback y **kill switch** por tenant, agente, despliegue o proveedor.
- **Contrato de salida** estructurado por respuesta (nivel, motivos de bloqueo, fuentes, versiones, tokens/latencia/costo observados o marcados no disponibles).
- **Niveles A/B/C/D**; las respuestas C/D no se aprueban (409, también en la base). **Autoenvío inhabilitado** por decisión hasta tener política aprobada y umbrales calibrados.
- **Citas técnicas** (documento, versión, responsable, localizador real, vigencia, clasificación, ACL, fragmento, verificación del extracto). Sin localizadores de relleno.
- **Sin proveedor contratado** el motor responde con **extractos por reglas** (soporte léxico) y lo declara; la similitud vectorial no cuenta como evidencia porque los embeddings siguen siendo de desarrollo (**bloqueados por decisión**).
- **Golden Set** sintético (24 casos) por la ruta real: `POST /api/v1/admin/ai/evaluations/run`.
