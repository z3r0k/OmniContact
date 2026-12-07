# Contrato — Cadena de auditoría, checkpoints firmados y evidencias (Fase 3)

Código fuente de la verdad:
- Base: `database/scripts/26_audit_signed_checkpoints_worm.sql`.
- Verificador independiente: `apps/api/src/audit/canonical.ts` y `verify.ts`.

Ambos deben coincidir byte a byte. La prueba AUD-05 lo comprueba con datos reales.

Runbook: [auditoria-checkpoints-worm.md](../runbooks/auditoria-checkpoints-worm.md).

## 1. Cadena de eventos (`audit.audit_events`)

- **Una cadena por organización** (`tenant_id`). Cada evento lleva:
  - `chain_sequence_no`: 1, 2, 3… sin huecos;
  - `prev_event_hash`: el hash del evento anterior, o `GENESIS` en el primero;
  - `event_hash`: SHA-256 en hexadecimal.
- **Quién la escribe:** el trigger `audit.compute_audit_event_hash` (SECURITY DEFINER).
  - Ignora cualquier valor de secuencia, hash o versión que envíe la aplicación.
  - La aplicación no puede mover la cabeza de la cadena (`audit.tenant_hash_chain_heads`).
- **Versiones del hash (`hash_version`):**

| Versión | Eventos | Qué cubre |
|---|---|---|
| 1 | Anteriores a la Fase 3 (no se reescriben) | `tenant_id`, `id`, secuencia, `actor_type`, `actor_id`, `action`, `resource_type`, `resource_id`, `before_redacted`, `after_redacted`, `occurred_at`, `prev_event_hash`. **No cubre** `reason`, `ip_address`, `user_agent`, `correlation_id`, `trace_id`, `data_classification` ni `created_at`. |
| 2 | Desde la Fase 3 | Los 20 campos |

### 1.1 Texto exacto de cada campo

El verificador recibe los campos como texto de PostgreSQL. No usa la conversión del driver, que pierde los microsegundos.

| Campo | Expresión |
|---|---|
| UUID y números | `::text` |
| JSON (`before_redacted`, `after_redacted`) | `jsonb::text`, formato normalizado de PostgreSQL |
| `ip_address` | `inet::text`; incluye la máscara, por ejemplo `10.0.0.1/32` |
| Fechas | `to_char(ts AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` |
| NULL | v1: cadena vacía; v2: `~` |

### 1.2 Formato canónico

- **v1:** los 12 campos unidos con `|` (`concat_ws`).
- **v2:** `OCA2|`, seguido de cada uno de los 20 campos codificado como `<bytes UTF-8>:<valor>`. NULL se escribe `~`.

El prefijo de longitud evita ambigüedades con los separadores y distingue NULL de la cadena vacía.

Orden v2: `tenant_id, id, chain_sequence_no, actor_type, actor_id, action, resource_type, resource_id, before_redacted, after_redacted, reason, ip_address, user_agent, correlation_id, trace_id, data_classification, occurred_at, created_at, prev_event_hash, hash_version`.

`event_hash = sha256(canonical en UTF-8)` en hexadecimal.

## 2. Checkpoint firmado (v1)

**Lote:** eventos contiguos de una organización, de `fromSeq` a `toSeq`. Cada checkpoint continúa exactamente donde terminó el anterior.

**Payload:** JSON canónico (claves ordenadas, sin espacios). Esa cadena exacta es la que se firma.

| Campo | Valor |
|---|---|
| `v`, `type` | `1`, `omnicontact.audit.checkpoint` |
| `checkpointId`, `tenantId` | UUID |
| `fromSeq`, `toSeq`, `eventCount` | Rango y cantidad (`eventCount = toSeq - fromSeq + 1`) |
| `headEventHash` | `event_hash` del evento `toSeq` |
| `batchHash` | `sha256` de los `event_hash` del rango unidos con `\n` |
| `batchObject`, `batchSha256` | Clave del archivo JSONL del lote y SHA-256 de sus bytes |
| `prevCheckpointHash` | `sha256` del payload del checkpoint anterior, o `GENESIS` |
| `hashVersions` | Versiones de hash presentes en el lote |
| `createdAt` | ISO-8601 UTC |
| `keyId`, `algorithm` | Id de la clave y `Ed25519` o `ECDSA_P256_SHA256` (firma DER) |
| `storageKind` | `DEV_LOCAL_NOT_WORM` o `S3_OBJECT_LOCK` |

Sin PII: el payload solo lleva identificadores y hashes.

**Sobre almacenado:**

```json
{ "format": "omnicontact.audit.checkpoint/1", "payload": "<texto exacto firmado>", "signature": "<base64>", "keyId": "...", "algorithm": "Ed25519" }
```

**Validación en la base:** el trigger `audit.validate_new_checkpoint` exige que el checkpoint esté firmado y que sea contiguo y encadenado. También exige que coincida con los eventos reales (conteo, cabeza y hash del lote) y que cada columna sea igual al payload.

La base **no verifica la firma**: pgcrypto no ofrece Ed25519. La verifica el verificador independiente.

## 3. Exportación bajo demanda

**Archivo:** JSONL del rango **continuo** de secuencias que cubre el intervalo pedido, sin huecos en los bordes.

**Manifiesto firmado** (`omnicontact.audit.export-manifest/1`), con:
- `exportId`, `tenantId`, `fromTimestamp`, `toTimestamp`;
- `firstSeq`, `lastSeq`, `prevEventHash`, `rowCount`;
- `fileObject`, `fileSha256`;
- `anchoredBy`: ids de los checkpoints que cubren el rango;
- `createdAt`, `keyId`, `algorithm`, `storageKind`.

## 4. Estructura del almacenamiento

```
tenants/<tenantId>/batches/<from 12 dígitos>-<to 12 dígitos>-<checkpointId>.jsonl
tenants/<tenantId>/checkpoints/<to 12 dígitos>-<checkpointId>.json
tenants/<tenantId>/exports/<exportId>-<intento>.jsonl
tenants/<tenantId>/exports/<exportId>-<intento>.manifest.json
```

Los objetos nunca se sobrescriben.

URI por tipo de almacenamiento:
- `dev-local-not-worm://…`: carpeta de **desarrollo**. **No es WORM.**
- `s3://<bucket>/…`: Object Lock, con la retención aplicada comprobada en cada escritura.

## 5. Claves

- **Clave privada:** nunca en la base, el repositorio ni los logs.
  - Desarrollo: archivo `chmod 600` fuera del repositorio; el id lleva el prefijo `dev-`.
  - Producción: KMS o HSM.
- **`audit.signing_keys`:** guarda solo claves públicas y es **informativa**.
- **Verificador:** confía únicamente en su propio almacén de claves públicas (`*.public.json`), distribuido fuera de la base. Si confiara en la base, quien la controle podría registrar una clave propia (prueba AUD-T6).

## 6. Códigos del verificador

| Código | Significado |
|---|---|
| `EVENT_SEQUENCE_GAP` | Faltan eventos en la secuencia (eliminación) |
| `PREV_HASH_MISMATCH` | El enlace con el evento anterior está roto |
| `HASH_MISMATCH` | El contenido de un evento cambió sin recalcular su hash |
| `UNSUPPORTED_HASH_VERSION` | Versión de hash desconocida |
| `TAIL_TRUNCATED` | La cabeza de la cadena indica más eventos de los que hay (cola eliminada) |
| `CHECKPOINT_MALFORMED` | Checkpoint o manifiesto ilegible, o sobre y payload que citan claves distintas |
| `UNTRUSTED_KEY` | Firmado con una clave fuera del almacén de confianza |
| `SIGNATURE_INVALID` | La firma no corresponde al payload |
| `CHECKPOINT_TENANT_MISMATCH` | Checkpoint o exportación de otra organización |
| `CHECKPOINT_GAP` | Los checkpoints no son contiguos (falta o se eliminó uno) |
| `CHECKPOINT_CHAIN_BROKEN` | `prevCheckpointHash` no enlaza con el checkpoint anterior |
| `CHECKPOINT_EVENTS_MISSING` | Faltan eventos que el checkpoint firmó |
| `CHECKPOINT_HEAD_MISMATCH` | El último evento no coincide con el firmado |
| `CHECKPOINT_BATCH_MISMATCH` | Los hashes del rango no coinciden con los firmados (cadena reescrita) |
| `BATCH_OBJECT_MISSING` | Falta el archivo del lote o de la exportación |
| `BATCH_OBJECT_ALTERED` | El archivo del lote o de la exportación fue modificado |
| `CHECKPOINT_MISSING_IN_STORE` | El checkpoint está en la base y no en el almacenamiento |
| `CHECKPOINT_MISSING_IN_DB` | El checkpoint está en el almacenamiento y no en la base (¿se borró?) |
| `CHECKPOINT_STORE_MISMATCH` | La base y el almacenamiento difieren, en el checkpoint o en los eventos |
| `UNANCHORED_TAIL` | **(info)** Eventos aún sin checkpoint. Se anclan en el próximo ciclo |
