import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Post,
  UnprocessableEntityException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { ADAPTER_KINDS, LlmProviderError } from '../../ai/llm-provider';
import {
  classificationAllowed,
  DEFAULT_TENANT_CONTROLS,
  evaluateEmbeddingGate,
  evaluateProviderGate,
  ProviderDeploymentRow,
  TenantAiControls,
} from '../../ai/provider-gate';
import { DEV_EMBEDDING_MODEL, toPgVector } from '../../knowledge/embeddings';
import { parseSecretRef, runtimeEnvironment, SecretUnavailableError } from '../../ai/secrets';

/**
 * Fase 7 — Administración de IA (permiso ai.policies.manage):
 *  - Registro de proveedores por protocolo HTTP (sin secretos: solo referencias).
 *  - Aprobación productiva con contrato y revisión de privacidad, por alguien distinto de quien registró.
 *  - Despliegues de modelo, controles del tenant (kill switch, proveedores de prueba, autoenvío bloqueado).
 *  - Kill switch por tenant, agente, despliegue o proveedor.
 *  - Versiones de prompt y de agente: borrador → aprobación (otra persona) → publicación; rollback.
 *  - Script 32: despliegues EMBEDDING, modelo de embeddings por tenant y reindexación auditada.
 * Todo cambio queda en audit.audit_events.
 */

const CLASSIFICATIONS = ['PUBLIC', 'INTERNAL', 'CONFIDENTIAL', 'RESTRICTED', 'PII_SENSITIVE'] as const;

const providerSchema = z.object({
  providerCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,40}$/, 'providerCode en MAYÚSCULAS_CON_GUIONES (3–41)'),
  displayName: z.string().min(3).max(120),
  adapterKind: z.enum(ADAPTER_KINDS as unknown as [string, ...string[]]),
  baseUrl: z.string().url().max(300),
  region: z.string().min(2).max(60),
  credentialsSecretRef: z.string().max(220),
  maxDataClassification: z.enum(CLASSIFICATIONS).default('INTERNAL'),
  approvalStatus: z.enum(['BLOCKED_BY_DECISION', 'SANDBOX_SYNTHETIC_ONLY']).default('SANDBOX_SYNTHETIC_ONLY'),
  notes: z.string().max(1000).optional(),
});

const approveProviderSchema = z.object({
  contractReference: z.string().min(3).max(200),
  privacyReviewReference: z.string().min(3).max(200),
  termsVerified: z.literal(true),
  noTrainingContract: z.boolean(),
  zeroDataRetention: z.boolean(),
  maxDataClassification: z.enum(CLASSIFICATIONS).optional(),
});

const deploymentSchema = z.object({
  providerId: z.string().uuid(),
  modelName: z.string().regex(/^[A-Za-z0-9_.:@/-]{1,120}$/),
  modelVersion: z.string().min(1).max(60).default('alias'),
  capabilityType: z.enum(['CHAT_LLM', 'EMBEDDING']).default('CHAT_LLM'),
  inputCostPer1kUsd: z.number().min(0).max(10).default(0),
  outputCostPer1kUsd: z.number().min(0).max(10).default(0),
  pricingSource: z.enum(['UNVERIFIED', 'PUBLIC_LIST_PRICE', 'CONTRACT']).default('UNVERIFIED'),
  maxTokens: z.number().int().min(64).max(32768).default(4096),
  timeoutMs: z.number().int().min(1000).max(120000).default(30000),
  maxCostUsdPerRequest: z.number().positive().max(10).optional(),
});

const controlsSchema = z.object({
  sandboxProvidersAllowed: z.boolean().optional(),
  /** Declaración expresa: el tenant contiene SOLO datos sintéticos (requisito para proveedores de prueba). */
  syntheticDataAttestation: z.boolean().optional(),
  autosendEnabled: z.boolean().optional(),
  /** Script 32: despliegue EMBEDDING + código del registro knowledge.embedding_models; null = volver al modelo de desarrollo. */
  embedding: z.object({ deploymentId: z.string().uuid(), modelCode: z.string().regex(/^[A-Z][A-Z0-9_]{2,60}$/) }).nullable().optional(),
});

const reindexSchema = z.object({
  /** Máximo de fragmentos por llamada (acotado: la llamada al proveedor ocurre dentro de la transacción). */
  limit: z.number().int().min(1).max(2000).default(500),
  dryRun: z.boolean().default(false),
});

const killSchema = z.object({
  scope: z.enum(['TENANT', 'AGENT', 'DEPLOYMENT', 'PROVIDER']),
  targetId: z.string().uuid().optional(),
  engaged: z.boolean(),
  reason: z.string().min(5).max(500),
});

const promptVersionSchema = z.object({
  systemInstructions: z.string().min(10).max(8000),
  guardrailPolicy: z.record(z.unknown()).default({}),
  outputSchema: z.record(z.unknown()).default({ contract: 'ai-output-contract-v1' }),
  temperature: z.number().min(0).max(2).default(0),
});

const agentVersionSchema = z.object({
  modelDeploymentId: z.string().uuid(),
  promptVersionId: z.string().uuid(),
  policyVersion: z.string().min(2).max(60),
  confidenceThresholds: z.record(z.number()).default({}),
  runtimeLimits: z
    .object({
      maxOutputTokens: z.number().int().min(64).max(16384).optional(),
      maxSources: z.number().int().min(1).max(8).optional(),
      maxSourceChars: z.number().int().min(200).max(4000).optional(),
      temperature: z.number().min(0).max(2).optional(),
    })
    .strict()
    .default({}),
  allowedToolNames: z.array(z.string().regex(/^[a-z][a-z0-9_.]{2,60}$/)).max(10).default([]),
  changeSummary: z.string().min(5).max(500),
});

const rollbackSchema = z.object({ targetVersionId: z.string().uuid(), reason: z.string().min(5).max(500) });
const reasonSchema = z.object({ reason: z.string().min(5).max(500) });

function parse<S extends z.ZodTypeAny>(schema: S, body: unknown): z.output<S> {
  const r = schema.safeParse(body);
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  return r.data;
}

@Injectable()
export class AiAdminService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private tx<T>(user: AuthUser, fn: (c: PoolClient) => Promise<T>) {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, fn);
  }

  private async audit(c: PoolClient, user: AuthUser, action: string, resourceType: string, resourceId: string | null, after: unknown, reason?: string) {
    await c.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
       VALUES ($1, 'USER', $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [user.tenantId, user.userId, action, resourceType, resourceId, JSON.stringify(after ?? {}), reason ?? null, user.correlationId],
    );
  }

  async listProviders(user: AuthUser) {
    return this.tx(user, async (c) => {
      const providers = await c.query(
        `SELECT id, provider_code, display_name, adapter_kind, base_url, region, approval_status, environment, data_origin,
                max_data_classification, no_training_contract, zero_data_retention, contract_terms_verified,
                contract_reference, privacy_review_reference, is_approved, is_active, kill_switch_engaged,
                split_part(credentials_secret_ref, '://', 1) AS credentials_scheme, created_by, approved_by, approved_at, notes
         FROM ai.ai_model_providers ORDER BY (data_origin = 'OPERATIONAL') DESC, created_at DESC`,
      );
      const deployments = await c.query(
        `SELECT id, provider_id, model_name, model_version, capability_type, input_cost_per_1k_usd, output_cost_per_1k_usd,
                pricing_source, max_tokens, timeout_ms, max_cost_usd_per_request, is_active, kill_switch_engaged, data_origin
         FROM ai.ai_model_deployments ORDER BY (data_origin = 'OPERATIONAL') DESC, created_at DESC`,
      );
      return { runtimeEnvironment: runtimeEnvironment(), providers: providers.rows, deployments: deployments.rows };
    });
  }

  async createProvider(user: AuthUser, body: z.infer<typeof providerSchema>) {
    try {
      parseSecretRef(body.credentialsSecretRef);
    } catch (e) {
      throw new UnprocessableEntityException(e instanceof SecretUnavailableError ? e.message : 'Referencia de credencial inválida');
    }
    const env = runtimeEnvironment();
    const url = new URL(body.baseUrl);
    const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
    if (url.protocol !== 'https:' && !(local && env !== 'production')) {
      throw new UnprocessableEntityException('La URL del proveedor debe ser HTTPS (HTTP solo hacia la propia máquina fuera de producción)');
    }
    if (url.username || url.password || url.search) throw new UnprocessableEntityException('La URL no puede llevar credenciales ni parámetros');
    if (env === 'production' && body.approvalStatus === 'SANDBOX_SYNTHETIC_ONLY') {
      throw new ConflictException('En producción no se registran proveedores de prueba');
    }
    return this.tx(user, async (c) => {
      const r = await c.query(
        `INSERT INTO ai.ai_model_providers (tenant_id, provider_code, display_name, region, no_training_contract, zero_data_retention,
           max_data_classification, credentials_secret_ref, is_approved, is_active, kill_switch_engaged,
           adapter_kind, base_url, approval_status, environment, data_origin, notes, created_by)
         VALUES ($1, $2, $3, $4, false, false, $5::platform.data_classification, $6, false, true, false,
                 $7, $8, $9, $10, 'OPERATIONAL', $11, $12)
         RETURNING id, provider_code, adapter_kind, base_url, approval_status, environment, max_data_classification`,
        [user.tenantId, body.providerCode, body.displayName, body.region, body.maxDataClassification, body.credentialsSecretRef,
          body.adapterKind, body.baseUrl.replace(/\/+$/, ''), body.approvalStatus, env, body.notes ?? null, user.userId],
      );
      await this.audit(c, user, 'AI_PROVIDER_REGISTERED', 'ai.ai_model_providers', r.rows[0].id, {
        providerCode: body.providerCode, adapterKind: body.adapterKind, host: url.host, approvalStatus: body.approvalStatus,
        environment: env, credentialsScheme: body.credentialsSecretRef.split('://')[0],
      });
      return r.rows[0];
    });
  }

  async approveProviderForProduction(user: AuthUser, id: string, body: z.infer<typeof approveProviderSchema>) {
    return this.tx(user, async (c) => {
      const cur = await c.query<{ created_by: string | null; data_origin: string; adapter_kind: string }>(
        `SELECT created_by, data_origin, adapter_kind FROM ai.ai_model_providers WHERE id = $1`, [id]);
      const p = cur.rows[0];
      if (!p) throw new NotFoundException('Proveedor no encontrado');
      if (p.data_origin !== 'OPERATIONAL') throw new ConflictException('Un proveedor de demostración no puede aprobarse; regístrelo de nuevo con datos reales');
      if (p.created_by === user.userId) throw new ForbiddenException('Segregación de funciones: quien registró el proveedor no puede aprobarlo');
      const r = await c.query(
        `UPDATE ai.ai_model_providers
            SET approval_status = 'APPROVED_PRODUCTION', is_approved = true, contract_reference = $2, privacy_review_reference = $3,
                contract_terms_verified = true, no_training_contract = $4, zero_data_retention = $5,
                max_data_classification = COALESCE($6::platform.data_classification, max_data_classification),
                approved_by = $7, approved_at = now()
          WHERE id = $1
          RETURNING id, provider_code, approval_status, environment, no_training_contract, zero_data_retention, max_data_classification`,
        [id, body.contractReference, body.privacyReviewReference, body.noTrainingContract, body.zeroDataRetention, body.maxDataClassification ?? null, user.userId],
      );
      await this.audit(c, user, 'AI_PROVIDER_APPROVED_PRODUCTION', 'ai.ai_model_providers', id, {
        contractReference: body.contractReference, privacyReviewReference: body.privacyReviewReference,
        noTrainingContract: body.noTrainingContract, zeroDataRetention: body.zeroDataRetention,
      });
      return r.rows[0];
    });
  }

  /** Prueba de conectividad con un texto SINTÉTICO fijo; nunca envía datos del tenant. */
  async testConnection(user: AuthUser, deploymentId: string) {
    return this.tx(user, async (c) => {
      const controls = await this.loadControls(c);
      const row = await this.loadProviderRow(c, deploymentId);
      if (!row) throw new NotFoundException('Despliegue no encontrado');
      let result: Record<string, unknown>;
      if (row.capability_type === 'EMBEDDING') {
        // Se prueba el despliegue aunque el tenant aún no lo haya seleccionado; mismo texto sintético fijo.
        const eg = evaluateEmbeddingGate(row, { ...controls, embedding_deployment_id: row.deployment_id, embedding_model_code: 'PRUEBA' }, { dimensions: 1536 });
        if (!eg.usable) {
          result = { ok: false, reason: eg.reason };
        } else {
          try {
            const r = await eg.provider.embed(['Mensaje sintético de prueba de conectividad (sin datos de clientes).'], 'DOCUMENT');
            result = { ok: true, dimensions: r.vectors[0].length, latencyMs: r.latencyMs, attempts: r.attempts };
          } catch (e) {
            const err = e instanceof LlmProviderError ? e : null;
            result = { ok: false, reason: `EMBEDDING_UNAVAILABLE_${err?.code ?? 'NETWORK'}`, httpStatus: err?.httpStatus ?? null, attempts: err?.attempts ?? 1 };
          }
        }
        await this.audit(c, user, 'AI_PROVIDER_CONNECTION_TESTED', 'ai.ai_model_deployments', deploymentId, result);
        return { deploymentId, providerCode: row.provider_code, model: row.model_name, capability: 'EMBEDDING', ...result };
      }
      const gate = evaluateProviderGate(row, controls);
      if (!gate.usable) {
        result = { ok: false, reason: gate.reason };
      } else {
        try {
          const r = await gate.provider.complete({
            system: 'Prueba de conectividad. Responde solo con el objeto JSON {"ok": true}.',
            user: 'Mensaje sintético de prueba de conectividad (sin datos de clientes).',
            maxOutputTokens: Math.min(row.max_tokens, 1024),
            temperature: 0,
            jsonOutput: true,
            timeoutMs: row.timeout_ms,
          });
          result = { ok: !r.truncated, observedModel: r.observedModel, finishReason: r.finishReason, latencyMs: r.latencyMs,
            attempts: r.attempts, usage: r.usage, responseChars: r.text.length };
        } catch (e) {
          const err = e instanceof LlmProviderError ? e : null;
          result = { ok: false, reason: `LLM_UNAVAILABLE_${err?.code ?? 'NETWORK'}`, httpStatus: err?.httpStatus ?? null, attempts: err?.attempts ?? 1, latencyMs: err?.latencyMs ?? null };
        }
      }
      await this.audit(c, user, 'AI_PROVIDER_CONNECTION_TESTED', 'ai.ai_model_deployments', deploymentId, result);
      return { deploymentId, providerCode: row.provider_code, model: row.model_name, ...result };
    });
  }

  private async loadControls(c: PoolClient): Promise<TenantAiControls> {
    const r = await c.query<TenantAiControls>(
      `SELECT kill_switch_engaged, kill_switch_reason, sandbox_providers_allowed, autosend_enabled, embedding_deployment_id, embedding_model_code
         FROM ai.ai_tenant_controls WHERE tenant_id = platform.current_tenant_id()`,
    );
    return r.rows[0] ?? DEFAULT_TENANT_CONTROLS;
  }

  private async loadProviderRow(c: PoolClient, deploymentId: string): Promise<ProviderDeploymentRow | null> {
    const r = await c.query<ProviderDeploymentRow>(
      `SELECT p.id AS provider_id, p.provider_code, p.adapter_kind, p.base_url, p.approval_status, p.environment,
              p.is_active AS provider_active, p.kill_switch_engaged AS provider_kill_switch,
              p.max_data_classification::text AS max_data_classification, p.credentials_secret_ref, p.data_origin AS provider_data_origin,
              d.id AS deployment_id, d.model_name, d.capability_type, d.is_active AS deployment_active,
              d.kill_switch_engaged AS deployment_kill_switch, d.input_cost_per_1k_usd, d.output_cost_per_1k_usd,
              d.pricing_source, d.max_tokens, d.timeout_ms, d.max_cost_usd_per_request
       FROM ai.ai_model_deployments d JOIN ai.ai_model_providers p ON p.tenant_id = d.tenant_id AND p.id = d.provider_id
       WHERE d.id = $1`,
      [deploymentId],
    );
    return r.rows[0] ?? null;
  }

  async createDeployment(user: AuthUser, body: z.infer<typeof deploymentSchema>) {
    return this.tx(user, async (c) => {
      const p = await c.query<{ data_origin: string }>(`SELECT data_origin FROM ai.ai_model_providers WHERE id = $1`, [body.providerId]);
      if (!p.rows[0]) throw new NotFoundException('Proveedor no encontrado');
      if (p.rows[0].data_origin !== 'OPERATIONAL') throw new ConflictException('No se agregan despliegues a un proveedor de demostración');
      const r = await c.query(
        `INSERT INTO ai.ai_model_deployments (tenant_id, provider_id, model_name, model_version, capability_type,
           input_cost_per_1k_usd, output_cost_per_1k_usd, max_tokens, is_active, kill_switch_engaged, activated_by, activated_at,
           data_origin, pricing_source, timeout_ms, max_cost_usd_per_request, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, false, $9, now(), 'OPERATIONAL', $10, $11, $12, $9)
         RETURNING id, provider_id, model_name, model_version, capability_type, pricing_source, max_tokens, timeout_ms, max_cost_usd_per_request`,
        [user.tenantId, body.providerId, body.modelName, body.modelVersion, body.capabilityType, body.inputCostPer1kUsd,
          body.outputCostPer1kUsd, body.maxTokens, user.userId, body.pricingSource, body.timeoutMs, body.maxCostUsdPerRequest ?? null],
      );
      await this.audit(c, user, 'AI_DEPLOYMENT_CREATED', 'ai.ai_model_deployments', r.rows[0].id, { ...body });
      return r.rows[0];
    });
  }

  async getControls(user: AuthUser) {
    return this.tx(user, async (c) => {
      const r = await c.query(`SELECT * FROM ai.ai_tenant_controls WHERE tenant_id = platform.current_tenant_id()`);
      return r.rows[0] ?? { tenant_id: user.tenantId, ...DEFAULT_TENANT_CONTROLS, persisted: false };
    });
  }

  async updateControls(user: AuthUser, body: z.infer<typeof controlsSchema>) {
    if (body.autosendEnabled) {
      // Fase 7: no existe política aprobada ni calibración etiquetada; no hay forma de habilitarlo desde la API.
      throw new ConflictException('El autoenvío está inhabilitado hasta contar con política aprobada y umbrales calibrados con un dataset etiquetado');
    }
    if (body.sandboxProvidersAllowed && body.syntheticDataAttestation !== true) {
      throw new UnprocessableEntityException('Para permitir proveedores de prueba debe declarar que el tenant contiene solo datos sintéticos (syntheticDataAttestation: true)');
    }
    if (body.sandboxProvidersAllowed && runtimeEnvironment() === 'production') {
      throw new ConflictException('En producción no se permiten proveedores de prueba');
    }
    return this.tx(user, async (c) => {
      if (body.embedding) await this.assertEmbeddingChoice(c, body.embedding.deploymentId, body.embedding.modelCode);
      const allow = body.sandboxProvidersAllowed;
      const r = await c.query(
        `INSERT INTO ai.ai_tenant_controls (tenant_id, sandbox_providers_allowed, synthetic_data_attested_by, synthetic_data_attested_at, autosend_enabled, updated_by, updated_at)
         VALUES ($1, COALESCE($2, false), CASE WHEN $2 THEN $3::uuid END, CASE WHEN $2 THEN now() END, false, $3, now())
         ON CONFLICT (tenant_id) DO UPDATE SET
           sandbox_providers_allowed = COALESCE($2, ai.ai_tenant_controls.sandbox_providers_allowed),
           synthetic_data_attested_by = CASE WHEN $2 IS TRUE THEN $3::uuid WHEN $2 IS FALSE THEN NULL ELSE ai.ai_tenant_controls.synthetic_data_attested_by END,
           synthetic_data_attested_at = CASE WHEN $2 IS TRUE THEN now() WHEN $2 IS FALSE THEN NULL ELSE ai.ai_tenant_controls.synthetic_data_attested_at END,
           updated_by = $3, updated_at = now()
         RETURNING *`,
        [user.tenantId, allow ?? null, user.userId],
      );
      let row = r.rows[0];
      if (body.embedding !== undefined) {
        const e = await c.query(
          `UPDATE ai.ai_tenant_controls SET embedding_deployment_id = $2, embedding_model_code = $3 WHERE tenant_id = $1 RETURNING *`,
          [user.tenantId, body.embedding?.deploymentId ?? null, body.embedding?.modelCode ?? null],
        );
        row = e.rows[0];
      }
      await this.audit(c, user, 'AI_TENANT_CONTROLS_UPDATED', 'ai.ai_tenant_controls', user.tenantId, {
        sandboxProvidersAllowed: row.sandbox_providers_allowed, syntheticDataAttested: Boolean(row.synthetic_data_attested_by),
        embeddingDeploymentId: row.embedding_deployment_id ?? null, embeddingModelCode: row.embedding_model_code ?? null,
      });
      return row;
    });
  }

  /** El modelo debe estar registrado, tener la dimensión de la columna (1536) y no ser el determinista de desarrollo. */
  private async assertEmbeddingChoice(c: PoolClient, deploymentId: string, modelCode: string) {
    if (modelCode === DEV_EMBEDDING_MODEL) throw new UnprocessableEntityException('El modelo determinista de desarrollo no se configura como modelo del tenant');
    const m = await c.query<{ dimensions: number; provider_ref: string | null }>(
      `SELECT dimensions, provider_ref FROM knowledge.embedding_models WHERE code = $1`, [modelCode]);
    if (!m.rows[0]) throw new UnprocessableEntityException(`El modelo ${modelCode} no está en el registro knowledge.embedding_models`);
    if (m.rows[0].dimensions !== 1536) throw new UnprocessableEntityException('La dimensión del modelo no coincide con la columna vector(1536)');
    const d = await c.query<{ capability_type: string; model_name: string }>(`SELECT capability_type, model_name FROM ai.ai_model_deployments WHERE id = $1`, [deploymentId]);
    if (!d.rows[0]) throw new NotFoundException('Despliegue no encontrado');
    if (d.rows[0].capability_type !== 'EMBEDDING') throw new UnprocessableEntityException('El despliegue no es de capacidad EMBEDDING');
    // Vectores de modelos distintos bajo un mismo código no son comparables: el modelo desplegado debe ser el registrado
    if (m.rows[0].provider_ref && m.rows[0].provider_ref !== d.rows[0].model_name) {
      throw new UnprocessableEntityException(`El despliegue usa ${d.rows[0].model_name} y el código ${modelCode} corresponde a ${m.rows[0].provider_ref}`);
    }
  }

  /**
   * Script 32 — Reindexación con el modelo de embeddings del tenant. Solo fragmentos ACTIVOS de versiones en
   * borrador, revisión, aprobadas o publicadas, sin vector de ese modelo, y cuya clasificación no supera la
   * máxima del proveedor (un sandbox nunca recibe más que INTERNAL). El texto no cambia; el vector es derivado.
   */
  async reindexEmbeddings(user: AuthUser, body: z.infer<typeof reindexSchema>) {
    return this.tx(user, async (c) => {
      const controls = await this.loadControls(c);
      if (!controls.embedding_deployment_id || !controls.embedding_model_code) {
        throw new ConflictException('El tenant no tiene modelo de embeddings configurado (tenant-controls.embedding)');
      }
      const modelCode = controls.embedding_model_code;
      const row = await this.loadProviderRow(c, controls.embedding_deployment_id);
      const dims = await c.query<{ dimensions: number }>(`SELECT dimensions FROM knowledge.embedding_models WHERE code = $1`, [modelCode]);
      const gate = evaluateEmbeddingGate(row, controls, { dimensions: dims.rows[0]?.dimensions ?? 0 });
      if (!gate.usable) throw new ConflictException(`Proveedor de embeddings no utilizable: ${gate.reason}`);

      const pending = await c.query<{ chunk_id: string; document_version_id: string; classification: string | null; text: string }>(
        `SELECT ch.id AS chunk_id, ch.document_version_id, d.classification::text AS classification,
                concat_ws(' ', ch.section_title, ch.content_text) AS text
           FROM knowledge.document_chunks ch
           JOIN knowledge.knowledge_document_versions v ON v.tenant_id = ch.tenant_id AND v.id = ch.document_version_id
           JOIN knowledge.knowledge_documents d ON d.tenant_id = v.tenant_id AND d.id = v.document_id
          WHERE ch.is_active
            AND v.status IN ('DRAFT', 'IN_REVIEW', 'APPROVED', 'PUBLISHED')
            AND NOT EXISTS (SELECT 1 FROM knowledge.document_chunk_embeddings e
                             WHERE e.tenant_id = ch.tenant_id AND e.chunk_id = ch.id AND e.embedding_model_version = $1)
          ORDER BY ch.document_version_id, ch.chunk_index`,
        [modelCode],
      );
      const allowed = pending.rows.filter((r) => classificationAllowed(r.classification, gate.maxClassification));
      const excludedByClassification = pending.rows.length - allowed.length;
      const batch = allowed.slice(0, body.limit);
      const summary: Record<string, unknown> = {
        modelCode, providerCode: row?.provider_code ?? null, maxClassification: gate.maxClassification, dryRun: body.dryRun,
        pending: allowed.length, excludedByClassification, selected: batch.length,
      };
      if (body.dryRun || batch.length === 0) {
        await this.audit(c, user, 'AI_EMBEDDINGS_REINDEX_PLANNED', 'knowledge.document_chunk_embeddings', user.tenantId, summary);
        return { ...summary, embedded: 0, remaining: allowed.length };
      }
      let out;
      try {
        out = await gate.provider.embed(batch.map((b) => b.text), 'DOCUMENT');
      } catch (e) {
        const err = e instanceof LlmProviderError ? e : null;
        throw new ConflictException(`El proveedor de embeddings falló (${err?.code ?? 'NETWORK'}${err?.httpStatus ? ` HTTP ${err.httpStatus}` : ''}); no se escribió ningún vector`);
      }
      for (let i = 0; i < batch.length; i += 1) {
        await c.query(
          `INSERT INTO knowledge.document_chunk_embeddings (tenant_id, chunk_id, document_version_id, embedding_model_version, dimensions, embedding)
           VALUES ($1, $2, $3, $4, $5, $6::vector)`,
          [user.tenantId, batch[i].chunk_id, batch[i].document_version_id, modelCode, out.vectors[i].length, toPgVector(out.vectors[i])],
        );
      }
      const result = { ...summary, embedded: batch.length, remaining: allowed.length - batch.length, requests: out.requests, attempts: out.attempts, latencyMs: out.latencyMs };
      await this.audit(c, user, 'AI_EMBEDDINGS_REINDEXED', 'knowledge.document_chunk_embeddings', user.tenantId, result);
      return result;
    });
  }

  async killSwitch(user: AuthUser, body: z.infer<typeof killSchema>) {
    if (body.scope !== 'TENANT' && !body.targetId) throw new BadRequestException('targetId es obligatorio para AGENT, DEPLOYMENT y PROVIDER');
    return this.tx(user, async (c) => {
      let row: unknown;
      if (body.scope === 'TENANT') {
        const r = await c.query(
          `INSERT INTO ai.ai_tenant_controls (tenant_id, kill_switch_engaged, kill_switch_reason, updated_by, updated_at)
           VALUES ($1, $2, CASE WHEN $2 THEN $3 END, $4, now())
           ON CONFLICT (tenant_id) DO UPDATE SET kill_switch_engaged = $2, kill_switch_reason = CASE WHEN $2 THEN $3 END, updated_by = $4, updated_at = now()
           RETURNING tenant_id, kill_switch_engaged`,
          [user.tenantId, body.engaged, body.reason, user.userId],
        );
        row = r.rows[0];
      } else {
        const table = { AGENT: 'ai.ai_agents', DEPLOYMENT: 'ai.ai_model_deployments', PROVIDER: 'ai.ai_model_providers' }[body.scope];
        const r = await c.query(`UPDATE ${table} SET kill_switch_engaged = $2 WHERE id = $1 RETURNING id, kill_switch_engaged`, [body.targetId, body.engaged]);
        if (!r.rows[0]) throw new NotFoundException(`${body.scope} ${body.targetId} no encontrado`);
        row = r.rows[0];
      }
      await this.audit(c, user, body.engaged ? 'AI_KILL_SWITCH_ENGAGED' : 'AI_KILL_SWITCH_RELEASED',
        body.scope === 'TENANT' ? 'ai.ai_tenant_controls' : `ai.${body.scope.toLowerCase()}`, body.targetId ?? user.tenantId,
        { scope: body.scope, engaged: body.engaged }, body.reason);
      return { scope: body.scope, ...(row as object) };
    });
  }

  // ---- Versiones de prompt ------------------------------------------------------------------
  async createPromptVersion(user: AuthUser, promptId: string, body: z.infer<typeof promptVersionSchema>) {
    return this.tx(user, async (c) => {
      const p = await c.query(`SELECT id FROM ai.ai_prompts WHERE id = $1`, [promptId]);
      if (!p.rows[0]) throw new NotFoundException('Prompt no encontrado');
      const r = await c.query(
        `INSERT INTO ai.ai_prompt_versions (tenant_id, prompt_id, version_number, system_instructions, guardrail_policy, output_schema, temperature, status, created_by, data_origin)
         VALUES ($1, $2, (SELECT COALESCE(max(version_number), 0) + 1 FROM ai.ai_prompt_versions WHERE prompt_id = $2), $3, $4::jsonb, $5::jsonb, $6, 'DRAFT', $7, 'OPERATIONAL')
         RETURNING id, prompt_id, version_number, status, temperature`,
        [user.tenantId, promptId, body.systemInstructions, JSON.stringify(body.guardrailPolicy), JSON.stringify(body.outputSchema), body.temperature, user.userId],
      );
      await this.audit(c, user, 'AI_PROMPT_VERSION_CREATED', 'ai.ai_prompt_versions', r.rows[0].id, { promptId, versionNumber: r.rows[0].version_number });
      return r.rows[0];
    });
  }

  async approvePromptVersion(user: AuthUser, id: string) {
    return this.tx(user, async (c) => {
      const r = await c.query(
        `UPDATE ai.ai_prompt_versions SET status = 'APPROVED', approved_by = $2, approved_at = now()
          WHERE id = $1 AND status IN ('DRAFT', 'IN_REVIEW') RETURNING id, version_number, status, created_by, approved_by`,
        [id, user.userId],
      );
      if (!r.rows[0]) throw new ConflictException('La versión de prompt no existe o no está en borrador');
      await this.audit(c, user, 'AI_PROMPT_VERSION_APPROVED', 'ai.ai_prompt_versions', id, { status: 'APPROVED' });
      return r.rows[0];
    });
  }

  // ---- Versiones de agente ------------------------------------------------------------------
  async listAgentVersions(user: AuthUser, agentId: string) {
    return this.tx(user, async (c) => {
      const r = await c.query(
        `SELECT av.id, av.version_number, av.status, av.policy_version, av.model_deployment_id, av.prompt_version_id, av.runtime_limits,
                av.allowed_tool_names, av.change_summary, av.created_by, av.approved_by, av.approved_at, av.published_by, av.published_at,
                av.retired_at, av.rollback_of_version_id, av.data_origin, d.model_name, p.provider_code, p.approval_status
         FROM ai.ai_agent_versions av
         LEFT JOIN ai.ai_model_deployments d ON d.tenant_id = av.tenant_id AND d.id = av.model_deployment_id
         LEFT JOIN ai.ai_model_providers p ON p.tenant_id = d.tenant_id AND p.id = d.provider_id
         WHERE av.ai_agent_id = $1 ORDER BY av.version_number DESC`,
        [agentId],
      );
      return { agentId, versions: r.rows };
    });
  }

  async createAgentVersion(user: AuthUser, agentId: string, body: z.infer<typeof agentVersionSchema>) {
    return this.tx(user, async (c) => {
      const a = await c.query(`SELECT id FROM ai.ai_agents WHERE id = $1`, [agentId]);
      if (!a.rows[0]) throw new NotFoundException('Agente no encontrado');
      const d = await c.query<{ data_origin: string; capability_type: string }>(`SELECT data_origin, capability_type FROM ai.ai_model_deployments WHERE id = $1`, [body.modelDeploymentId]);
      if (!d.rows[0]) throw new NotFoundException('Despliegue no encontrado');
      if (d.rows[0].data_origin !== 'OPERATIONAL') throw new ConflictException('No se crean versiones sobre despliegues de demostración');
      if (d.rows[0].capability_type !== 'CHAT_LLM') throw new UnprocessableEntityException('El despliegue debe ser CHAT_LLM');
      const pv = await c.query<{ status: string }>(`SELECT status FROM ai.ai_prompt_versions WHERE id = $1`, [body.promptVersionId]);
      if (!pv.rows[0]) throw new NotFoundException('Versión de prompt no encontrada');
      const r = await c.query(
        `INSERT INTO ai.ai_agent_versions (tenant_id, ai_agent_id, version_number, model_deployment_id, prompt_version_id, policy_version,
           confidence_thresholds, status, created_by, data_origin, runtime_limits, allowed_tool_names, change_summary)
         VALUES ($1, $2, (SELECT COALESCE(max(version_number), 0) + 1 FROM ai.ai_agent_versions WHERE ai_agent_id = $2), $3, $4, $5,
                 $6::jsonb, 'DRAFT', $7, 'OPERATIONAL', $8::jsonb, $9::text[], $10)
         RETURNING id, ai_agent_id, version_number, status`,
        [user.tenantId, agentId, body.modelDeploymentId, body.promptVersionId, body.policyVersion, JSON.stringify(body.confidenceThresholds),
          user.userId, JSON.stringify(body.runtimeLimits), body.allowedToolNames, body.changeSummary],
      );
      await this.audit(c, user, 'AI_AGENT_VERSION_CREATED', 'ai.ai_agent_versions', r.rows[0].id, { agentId, ...body });
      return r.rows[0];
    });
  }

  async approveAgentVersion(user: AuthUser, id: string) {
    return this.tx(user, async (c) => {
      const cur = await c.query<{ status: string; prompt_status: string }>(
        `SELECT av.status, pv.status AS prompt_status FROM ai.ai_agent_versions av
         JOIN ai.ai_prompt_versions pv ON pv.tenant_id = av.tenant_id AND pv.id = av.prompt_version_id WHERE av.id = $1`, [id]);
      if (!cur.rows[0]) throw new NotFoundException('Versión de agente no encontrada');
      if (cur.rows[0].status !== 'DRAFT') throw new ConflictException('Solo se aprueba una versión en borrador');
      if (!['APPROVED', 'ACTIVE'].includes(cur.rows[0].prompt_status)) throw new ConflictException('La versión de prompt asociada no está aprobada');
      const r = await c.query(
        `UPDATE ai.ai_agent_versions SET status = 'APPROVED', approved_by = $2, approved_at = now() WHERE id = $1
         RETURNING id, version_number, status, created_by, approved_by`,
        [id, user.userId],
      );
      await this.audit(c, user, 'AI_AGENT_VERSION_APPROVED', 'ai.ai_agent_versions', id, { status: 'APPROVED' });
      return r.rows[0];
    });
  }

  async publishAgentVersion(user: AuthUser, id: string, reason: string) {
    return this.tx(user, async (c) => {
      const cur = await c.query<{ ai_agent_id: string; status: string }>(`SELECT ai_agent_id, status FROM ai.ai_agent_versions WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur.rows[0]) throw new NotFoundException('Versión de agente no encontrada');
      if (cur.rows[0].status !== 'APPROVED') throw new ConflictException('Solo se publica una versión aprobada');
      const prev = await c.query<{ id: string }>(
        `UPDATE ai.ai_agent_versions SET status = 'RETIRED', retired_at = now()
          WHERE ai_agent_id = $1 AND status = 'ACTIVE' RETURNING id`, [cur.rows[0].ai_agent_id]);
      const r = await c.query(
        `UPDATE ai.ai_agent_versions SET status = 'ACTIVE', published_by = $2, published_at = now(), retired_at = NULL
          WHERE id = $1 RETURNING id, ai_agent_id, version_number, status, published_by, published_at`,
        [id, user.userId],
      );
      await this.audit(c, user, 'AI_AGENT_VERSION_PUBLISHED', 'ai.ai_agent_versions', id, { previousActiveVersionIds: prev.rows.map((p) => p.id) }, reason);
      return { ...r.rows[0], retiredVersionIds: prev.rows.map((p) => p.id) };
    });
  }

  async rollbackAgent(user: AuthUser, agentId: string, body: z.infer<typeof rollbackSchema>) {
    return this.tx(user, async (c) => {
      const target = await c.query<{ status: string; approved_by: string | null; data_origin: string; ai_agent_id: string }>(
        `SELECT status, approved_by, data_origin, ai_agent_id FROM ai.ai_agent_versions WHERE id = $1 FOR UPDATE`, [body.targetVersionId]);
      const t = target.rows[0];
      if (!t || t.ai_agent_id !== agentId) throw new NotFoundException('Versión destino no encontrada para este agente');
      if (t.status !== 'RETIRED' || !t.approved_by) throw new ConflictException('El rollback solo reactiva una versión retirada que fue aprobada');
      if (t.data_origin !== 'OPERATIONAL') throw new ConflictException('Una versión de demostración no puede reactivarse');
      const prev = await c.query<{ id: string }>(
        `UPDATE ai.ai_agent_versions SET status = 'RETIRED', retired_at = now() WHERE ai_agent_id = $1 AND status = 'ACTIVE' RETURNING id`, [agentId]);
      const r = await c.query(
        `UPDATE ai.ai_agent_versions SET status = 'ACTIVE', published_by = $2, published_at = now(), retired_at = NULL, rollback_of_version_id = $3
          WHERE id = $1 RETURNING id, version_number, status, rollback_of_version_id`,
        [body.targetVersionId, user.userId, prev.rows[0]?.id ?? null],
      );
      await this.audit(c, user, 'AI_AGENT_VERSION_ROLLED_BACK', 'ai.ai_agent_versions', body.targetVersionId, { agentId, replaced: prev.rows.map((p) => p.id) }, body.reason);
      return r.rows[0];
    });
  }
}

@ApiTags('Administración IA (Fase 7)')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/admin/ai')
export class AiAdminController {
  constructor(@Inject(AiAdminService) private readonly svc: AiAdminService) {}

  @Get('providers')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Proveedores y despliegues (sin secretos: solo el esquema de la referencia)' })
  providers(@CurrentUser() u: AuthUser) {
    return this.svc.listProviders(u);
  }

  @Post('providers')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Registra un proveedor por protocolo HTTP (GEMINI_GENERATE_CONTENT, OPENAI_CHAT_COMPLETIONS, ANTHROPIC_MESSAGES)' })
  createProvider(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    return this.svc.createProvider(u, parse(providerSchema, b));
  }

  @Post('providers/:id/approve-production')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Aprobación productiva: contrato + revisión de privacidad + términos verificados; otra persona' })
  approveProvider(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.svc.approveProviderForProduction(u, id, parse(approveProviderSchema, b));
  }

  @Post('deployments')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  createDeployment(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    return this.svc.createDeployment(u, parse(deploymentSchema, b));
  }

  @Post('deployments/:id/test-connection')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Prueba de conectividad con texto sintético fijo (no envía datos del tenant)' })
  testConnection(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.testConnection(u, id);
  }

  @Get('tenant-controls')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  controls(@CurrentUser() u: AuthUser) {
    return this.svc.getControls(u);
  }

  @Post('tenant-controls')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Proveedores de prueba (con declaración de datos sintéticos). El autoenvío no puede habilitarse en la Fase 7.' })
  updateControls(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    return this.svc.updateControls(u, parse(controlsSchema, b));
  }

  @Post('embeddings/reindex')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Reindexa fragmentos con el modelo de embeddings del tenant (respeta la clasificación máxima del proveedor; auditado)' })
  reindex(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    return this.svc.reindexEmbeddings(u, parse(reindexSchema, b ?? {}));
  }

  @Post('kill-switch')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Kill switch por tenant, agente, despliegue o proveedor (motivo obligatorio, auditado)' })
  kill(@CurrentUser() u: AuthUser, @Body() b: unknown) {
    return this.svc.killSwitch(u, parse(killSchema, b));
  }

  @Post('prompts/:id/versions')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  createPromptVersion(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.svc.createPromptVersion(u, id, parse(promptVersionSchema, b));
  }

  @Post('prompt-versions/:id/approve')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  approvePromptVersion(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.approvePromptVersion(u, id);
  }

  @Get('agents/:id/versions')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  agentVersions(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.listAgentVersions(u, id);
  }

  @Post('agents/:id/versions')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  createAgentVersion(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.svc.createAgentVersion(u, id, parse(agentVersionSchema, b));
  }

  @Post('agent-versions/:id/approve')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  approveAgentVersion(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.approveAgentVersion(u, id);
  }

  @Post('agent-versions/:id/publish')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  publishAgentVersion(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.svc.publishAgentVersion(u, id, parse(reasonSchema, b).reason);
  }

  @Post('agents/:id/rollback')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  rollback(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: unknown) {
    return this.svc.rollbackAgent(u, id, parse(rollbackSchema, b));
  }
}
