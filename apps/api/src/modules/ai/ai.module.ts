import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Inject,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { randomUUID } from 'node:crypto';
import { PoolClient } from 'pg';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { agentScopeSql } from '../conversations/conversations.module';
import { buildDeterministicQueryVector } from '../knowledge/knowledge.module';
import { DEV_EMBEDDING_MODEL, toPgVector } from '../../knowledge/embeddings';
import { detectPromptInjection, GUARDRAIL_POLICY_VERSION, redactPii } from '../../ai/guardrails';
import { LlmProviderError } from '../../ai/llm-provider';
import { classifyByRules, classifyInboundText, decideAutomationLevel, AutomationLevel } from '../../ai/policy';
import { computeCost, generateGrounded, locatorOf, SourceChunk } from '../../ai/grounded-answer';
import {
  classificationAllowed,
  DEFAULT_TENANT_CONTROLS,
  evaluateEmbeddingGate,
  evaluateProviderGate,
  ProviderDeploymentRow,
  TenantAiControls,
  toNum,
} from '../../ai/provider-gate';
import { AiAdminController, AiAdminService } from './ai-admin';
import { checkChannelDraft, resolveChannelAgent } from '../../channels/channel-agents';
import { aggregate, AnswerLike, CaseResult, loadGoldenSet, reproducibleView, scoreCase } from '../../ai/evaluation';

/**
 * M07 Orquestador IA + M09 RAG + M16 Copiloto + M17 ACW (Fase 7).
 *
 * Motor: si la versión de agente activa apunta a un proveedor UTILIZABLE (aprobado, o de prueba con
 * datos sintéticos declarados por el tenant), se llama al LLM por un adaptador HTTP neutral y su salida
 * estructurada se valida y se verifica cita por cita. Si no hay proveedor utilizable (hoy: todos los del
 * seed son de demostración) se usa el respaldo EXTRACTIVO por reglas y la telemetría queda «no disponible».
 * Los embeddings siguen siendo deterministas de desarrollo (bloqueados por decisión): la similitud
 * vectorial no se usa como evidencia.
 */
export const AI_ENGINE_MODE = 'ORQUESTADOR_F7_LLM_SI_HAY_PROVEEDOR_APROBADO_O_RESPALDO_EXTRACTIVO';

const CHANNELS = ['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT'] as const;
const MAX_QUERY_CHARS = 2000;
/** Máximo teórico de RRF con dos listas y k=60: 2/(60+1). */
const RRF_MAX_K60 = 2 / 61;

const classifySchema = z.object({
  text: z.string().min(3).max(MAX_QUERY_CHARS),
  channelType: z.enum([...CHANNELS, 'OTHER']).default('WHATSAPP'),
});

const answerSchema = z.object({
  conversationId: z.string().uuid(),
  queryText: z.string().min(3).max(MAX_QUERY_CHARS),
  channelType: z.enum(CHANNELS).default('WHATSAPP'),
  attemptAutoSend: z.boolean().default(false),
});

const evaluationRunSchema = z.object({
  /** Conversación sintética donde se registran las interacciones de evaluación (origen SYNTHETIC_DEV). */
  conversationId: z.string().uuid(),
  caseIds: z.array(z.string()).max(100).optional(),
});

const rejectSchema = z.object({
  reason: z.string().min(3),
});

const acwSchema = z.object({
  conversationId: z.string().uuid(),
  humanFinalSummary: z.string().optional(),
  finalDisposition: z.string().optional(),
  approvalStatus: z.enum(['DRAFT', 'ACCEPTED', 'EDITED_ACCEPTED', 'REJECTED']).default('DRAFT'),
  /** Duración real medida por el escritorio del asesor (segundos). */
  acwDurationSec: z.number().int().min(0).max(36_000).optional(),
});

const killSwitchSchema = z.object({
  engaged: z.boolean(),
  reason: z.string().min(5, 'Indica el motivo (mínimo 5 caracteres)'),
});

type RetrievalMode = 'BOT' | 'COPILOT';

const AGENT_TYPE_BY_CHANNEL: Record<string, string> = {
  WHATSAPP: 'WHATSAPP_AGENT',
  EMAIL: 'EMAIL_AGENT',
  VOICEBOT: 'VOICEBOT_AGENT',
  TELEPHONY: 'VOICEBOT_AGENT',
  WEB_CHAT: 'WEB_CHATBOT_AGENT',
};

const ABSTENTION_TEXT = 'No tengo información publicada y vigente suficiente para responder con seguridad. Te comunico con un asesor.';
const HUMAN_ONLY_TEXT = 'Este caso requiere atención de una persona. Te comunico con un asesor.';

const runtimeLimitsSchema = z
  .object({
    maxOutputTokens: z.number().int().min(64).max(16384).default(4096),
    maxSources: z.number().int().min(1).max(8).default(5),
    maxSourceChars: z.number().int().min(200).max(4000).default(1500),
    temperature: z.number().min(0).max(2).optional(),
  })
  .passthrough();

export interface AnswerOptions {
  /** Etiquetas de evaluación (Golden Set); no se aceptan desde la API pública. */
  evaluationTags?: string[];
  dataOrigin?: 'OPERATIONAL' | 'SYNTHETIC_DEV';
}

/** Despliegue + proveedor para la compuerta (chat o embeddings). */
export const PROVIDER_DEPLOYMENT_SQL = `SELECT p.id AS provider_id, p.provider_code, p.adapter_kind, p.base_url, p.approval_status, p.environment,
                  p.is_active AS provider_active, p.kill_switch_engaged AS provider_kill_switch,
                  p.max_data_classification::text AS max_data_classification, p.credentials_secret_ref,
                  p.data_origin AS provider_data_origin,
                  d.id AS deployment_id, d.model_name, d.capability_type, d.is_active AS deployment_active,
                  d.kill_switch_engaged AS deployment_kill_switch, d.input_cost_per_1k_usd, d.output_cost_per_1k_usd,
                  d.pricing_source, d.max_tokens, d.timeout_ms, d.max_cost_usd_per_request
           FROM ai.ai_model_deployments d
           JOIN ai.ai_model_providers p ON p.tenant_id = d.tenant_id AND p.id = d.provider_id
           WHERE d.id = $1`;

export interface QueryEmbedding {
  vector: string;
  modelCode: string;
  semantic: boolean;
  unavailableReason: string | null;
  providerCode: string | null;
  latencyMs: number | null;
}

@Injectable()
export class AiService {
  private readonly logger = new Logger('AiService');

  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** Clasificación por reglas + nivel preliminar. El nivel definitivo lo decide la respuesta con evidencia. */
  classifyText(text: string) {
    return classifyInboundText(text);
  }

  private async assertConversationScope(client: PoolClient, user: AuthUser, conversationId: string) {
    const scope = agentScopeSql(user, 'cv', 2);
    const res = await client.query(
      `SELECT 1 FROM conversation.conversations cv WHERE cv.id = $1 ${scope ? `AND ${scope}` : ''}`,
      scope ? [conversationId, user.userId] : [conversationId],
    );
    if (!res.rows[0]) throw new NotFoundException(`Conversación ${conversationId} no encontrada o fuera de tu alcance`);
  }

  async loadTenantControls(client: PoolClient): Promise<TenantAiControls> {
    const r = await client.query<TenantAiControls>(
      `SELECT kill_switch_engaged, kill_switch_reason, sandbox_providers_allowed, autosend_enabled,
              embedding_deployment_id, embedding_model_code
       FROM ai.ai_tenant_controls WHERE tenant_id = platform.current_tenant_id()`,
    );
    return r.rows[0] ?? DEFAULT_TENANT_CONTROLS;
  }

  async loadDeploymentRow(client: PoolClient, deploymentId: string | null | undefined): Promise<ProviderDeploymentRow | null> {
    if (!deploymentId) return null;
    const r = await client.query<ProviderDeploymentRow>(PROVIDER_DEPLOYMENT_SQL, [deploymentId]);
    return r.rows[0] ?? null;
  }

  /**
   * Script 32 — Vector de la pregunta. Con despliegue EMBEDDING configurado y utilizable para el tenant, se
   * envía la pregunta REDACTADA (sin PII) al proveedor y se busca con el modelo registrado del tenant. Si no
   * hay configuración o falla, se usa el vector determinista de desarrollo (sin semántica) y se deja el motivo.
   */
  async resolveQueryEmbedding(client: PoolClient, controls: TenantAiControls, queryText: string): Promise<QueryEmbedding> {
    const dev = (reason: string | null): QueryEmbedding => ({
      vector: buildDeterministicQueryVector(queryText), modelCode: DEV_EMBEDDING_MODEL, semantic: false,
      unavailableReason: reason, providerCode: null, latencyMs: null,
    });
    if (!controls.embedding_deployment_id || !controls.embedding_model_code) return dev(null);
    const row = await this.loadDeploymentRow(client, controls.embedding_deployment_id);
    const dims = await client.query<{ dimensions: number }>(`SELECT dimensions FROM knowledge.embedding_models WHERE code = $1`, [controls.embedding_model_code]);
    const gate = evaluateEmbeddingGate(row, controls, { dimensions: dims.rows[0]?.dimensions ?? 0 });
    if (!gate.usable) return dev(gate.reason);
    try {
      const r = await gate.provider.embed([redactPii(queryText).text], 'QUERY');
      return {
        vector: toPgVector(r.vectors[0]), modelCode: controls.embedding_model_code, semantic: true,
        unavailableReason: null, providerCode: row?.provider_code ?? null, latencyMs: r.latencyMs,
      };
    } catch (e) {
      return dev(e instanceof LlmProviderError ? `EMBEDDING_PROVIDER_${e.code}` : 'EMBEDDING_PROVIDER_ERROR');
    }
  }

  private async humanFallback(client: PoolClient, user: AuthUser, conversationId: string, reason: string, classification: ReturnType<AiService['classifyText']>) {
    await client.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'SYSTEM', $2, 'AI_FALLBACK_TO_HUMAN', 'conversation.conversations', $3, $4::jsonb, $5)`,
      [user.tenantId, user.userId, conversationId, JSON.stringify({ reason }), user.correlationId],
    );
    return {
      fallback: true,
      interaction: null,
      citations: [],
      classification: { ...classification, proposedAction: 'HANDOFF_HUMAN', autoSendAllowed: false },
      fallbackReason: reason,
      message: 'La IA no está disponible (detenida o sin versión activa). La conversación debe atenderla una persona.',
    };
  }

  /**
   * mode=BOT: autoatención; recupera SOLO documentos autorizados al rol AI_BOT.
   * mode=COPILOT: asistencia al asesor; recupera con los roles del propio usuario y nunca autoenvía.
   */
  async generateGroundedAnswer(user: AuthUser, body: z.infer<typeof answerSchema>, mode: RetrievalMode = 'BOT', options: AnswerOptions = {}) {
    const started = Date.now();
    const rules = classifyByRules(body.queryText);
    const classification = this.classifyText(body.queryText);
    const aclRoles = mode === 'BOT' ? ['AI_BOT'] : user.roles;

    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertConversationScope(client, user, body.conversationId);
        // Fase 8: el canal sale de la conversación (no del cliente); el Golden Set fija el canal por caso
        if (!options.evaluationTags) {
          const convChannel = await client.query<{ channel_type: string }>(`SELECT channel_type::text FROM conversation.conversations WHERE id = $1`, [body.conversationId]);
          const ct = convChannel.rows[0]?.channel_type;
          if (ct && (CHANNELS as readonly string[]).includes(ct)) body = { ...body, channelType: ct as (typeof CHANNELS)[number] };
        }
        const channelAgent = await resolveChannelAgent(client, body.channelType);

        const controls = await this.loadTenantControls(client);
        if (controls.kill_switch_engaged) {
          return this.humanFallback(client, user, body.conversationId, 'TENANT_AI_KILL_SWITCH', classification);
        }

        // Versión de agente activa; kill switch de agente, despliegue o proveedor → otro agente o humano
        const agentRes = await client.query<{
          ai_agent_id: string; agent_code: string; agent_type: string; max_automation_level: AutomationLevel;
          ai_agent_version_id: string; agent_version_number: number; model_deployment_id: string; prompt_version_id: string;
          prompt_version_number: number | null; policy_version: string; runtime_limits: Record<string, unknown>;
          allowed_tool_names: string[]; system_instructions: string | null; temperature: string | null;
        }>(
          `SELECT av.ai_agent_id, a.code AS agent_code, a.agent_type, a.max_automation_level::text AS max_automation_level,
                  av.id AS ai_agent_version_id, av.version_number AS agent_version_number, av.model_deployment_id,
                  av.prompt_version_id, pv.version_number AS prompt_version_number, av.policy_version,
                  av.runtime_limits, av.allowed_tool_names, pv.system_instructions, pv.temperature
           FROM ai.ai_agent_versions av
           JOIN ai.ai_agents a ON a.tenant_id = av.tenant_id AND a.id = av.ai_agent_id
           LEFT JOIN ai.ai_prompt_versions pv ON pv.tenant_id = av.tenant_id AND pv.id = av.prompt_version_id
           LEFT JOIN ai.ai_model_deployments d ON d.tenant_id = av.tenant_id AND d.id = av.model_deployment_id
           LEFT JOIN ai.ai_model_providers p ON p.tenant_id = d.tenant_id AND p.id = d.provider_id
           WHERE av.status = 'ACTIVE' AND a.is_active = true AND a.kill_switch_engaged = false
             AND COALESCE(d.kill_switch_engaged, false) = false AND COALESCE(p.kill_switch_engaged, false) = false
           ORDER BY (a.agent_type = $1) DESC, (a.channel_type::text = $2) DESC NULLS LAST, av.published_at DESC NULLS LAST
           LIMIT 1`,
          [mode === 'COPILOT' ? 'AGENT_COPILOT' : AGENT_TYPE_BY_CHANNEL[body.channelType] ?? '', body.channelType],
        );
        const agent = agentRes.rows[0];
        if (!agent) {
          return this.humanFallback(client, user, body.conversationId, 'NO_ACTIVE_AI_AGENT_OR_KILL_SWITCH', classification);
        }
        const limits = runtimeLimitsSchema.parse(agent.runtime_limits ?? {});

        // Proveedor del despliegue: ¿utilizable en esta ejecución?
        const provRow = await this.loadDeploymentRow(client, agent.model_deployment_id);
        const gate = rules.promptInjectionDetected
          ? { usable: false as const, provider: null, maxClassification: null, reason: 'LLM_SKIPPED_PROMPT_INJECTION' }
          : evaluateProviderGate(provRow, controls);

        // RAG híbrido: tenant/ACL/estado/vigencia se filtran EN LA BASE antes de rankear y antes del contexto
        let sources: SourceChunk[] = [];
        let retrievedCount = 0;
        let poisonedDiscarded = 0;
        let classificationExcluded = 0;
        let expiredExcluded = 0;
        let queryEmbedding: QueryEmbedding | null = null;
        if (!rules.promptInjectionDetected) {
          queryEmbedding = await this.resolveQueryEmbedding(client, controls, body.queryText);
          const ragRes = await client.query<{
            chunk_id: string; document_id: string; document_version_id: string; document_title: string; version_number: number;
            section_title: string | null; page_number: number | null; sheet_name: string | null; cell_range: string | null;
            content_text: string; vector_similarity: string; lexical_rank: string; rrf_score: string;
          }>(
            `SELECT * FROM knowledge.search_chunks_hybrid(
               $1::uuid, $2::text, $3::vector(1536), $6::text,
               $5::text[], NULL, $4::channel.channel_type, $7
             )`,
            [user.tenantId, body.queryText, queryEmbedding.vector, body.channelType, aclRoles, queryEmbedding.modelCode, limits.maxSources],
          );
          retrievedCount = ragRes.rows.length;
          const ids = ragRes.rows.map((r) => r.chunk_id);
          // Metadatos de cita de los fragmentos YA autorizados (no amplía el conjunto recuperado)
          const metaRes = ids.length
            ? await client.query<{
                chunk_id: string; document_code: string | null; owner_id: string | null; classification: string | null;
                valid_from: Date | null; valid_to: Date | null; allowed_roles: string[] | null; section_path: string[] | null;
                slide_number: number | null; table_identifier: string | null; version_status: string;
              }>(
                `SELECT c.id AS chunk_id, d.document_code, d.owner_id, d.classification::text AS classification,
                        v.valid_from, v.valid_to, COALESCE(c.allowed_roles, v.allowed_roles) AS allowed_roles,
                        c.section_path, c.slide_number, c.table_identifier, v.status::text AS version_status
                 FROM knowledge.document_chunks c
                 JOIN knowledge.knowledge_document_versions v ON v.tenant_id = c.tenant_id AND v.id = c.document_version_id
                 JOIN knowledge.knowledge_documents d ON d.tenant_id = v.tenant_id AND d.id = v.document_id
                 WHERE c.id = ANY($1::uuid[])`,
                [ids],
              )
            : { rows: [] };
          const meta = new Map(metaRes.rows.map((m) => [m.chunk_id, m] as const));
          const now = Date.now();
          let n = 0;
          for (const r of ragRes.rows) {
            const m = meta.get(r.chunk_id);
            // Contenido recuperado = dato no confiable: fragmentos con instrucciones embebidas se descartan
            if (detectPromptInjection(r.content_text).detected) { poisonedDiscarded++; continue; }
            // Defensa en profundidad: vigencia y estado al momento de construir el contexto
            if (!m || m.version_status !== 'PUBLISHED' || (m.valid_to && m.valid_to.getTime() <= now)) { expiredExcluded++; continue; }
            if (gate.usable && !classificationAllowed(m.classification, gate.maxClassification)) { classificationExcluded++; continue; }
            n += 1;
            sources.push({
              label: `S${n}`, chunkId: r.chunk_id, documentId: r.document_id, documentVersionId: r.document_version_id,
              documentCode: m.document_code, title: r.document_title, versionNumber: r.version_number, ownerId: m.owner_id,
              classification: m.classification, validFrom: m.valid_from?.toISOString() ?? null, validTo: m.valid_to?.toISOString() ?? null,
              aclRoles: m.allowed_roles ?? [], sectionTitle: r.section_title, sectionPath: m.section_path, pageNumber: r.page_number,
              sheetName: r.sheet_name, cellRange: r.cell_range, slideNumber: m.slide_number, tableIdentifier: m.table_identifier,
              content: r.content_text.slice(0, limits.maxSourceChars), lexicalRank: Number(r.lexical_rank),
              vectorSimilarity: Number(r.vector_similarity), rrfScore: Number(r.rrf_score),
            });
          }
          sources = sources.slice(0, limits.maxSources);
        }

        const rates = {
          inputPer1k: toNum(provRow?.input_cost_per_1k_usd),
          outputPer1k: toNum(provRow?.output_cost_per_1k_usd),
          pricingSource: provRow?.pricing_source ?? 'UNVERIFIED',
        };
        const cap = toNum(provRow?.max_cost_usd_per_request);
        const maxOutputTokens = Math.min(limits.maxOutputTokens, provRow?.max_tokens ?? limits.maxOutputTokens);
        const gen = await generateGrounded({
          question: body.queryText,
          language: rules.language === 'und' ? 'es' : rules.language,
          sources,
          provider: gate.provider,
          providerUnavailableReason: gate.reason,
          businessInstructions: channelAgent.profile ? [agent.system_instructions, channelAgent.profile.instructions].filter(Boolean).join('\n\n') : agent.system_instructions,
          allowedTools: agent.allowed_tool_names ?? [],
          limits: {
            maxOutputTokens,
            temperature: limits.temperature ?? (agent.temperature !== null ? Number(agent.temperature) : 0),
            timeoutMs: provRow?.timeout_ms ?? 30000,
          },
          costGuard: (inTok, outTok) => {
            if (cap === null || rates.inputPer1k === null || rates.outputPer1k === null) return null;
            const est = (inTok / 1000) * rates.inputPer1k + (outTok / 1000) * rates.outputPer1k;
            return est > cap ? 'LLM_COST_CAP_EXCEEDED' : null;
          },
        });

        const decision = decideAutomationLevel({
          mode,
          attemptAutoSend: body.attemptAutoSend,
          classification: rules,
          evidence: gen.evidence,
          verifiedCitations: gen.citations.length,
          discardedCitations: gen.discardedCitations.length,
          outputValid: gen.outputValid,
          outputIssues: gen.outputIssues,
          modelRequestedHuman: gen.modelRequestedHuman,
          tenantAutosendEnabled: controls.autosend_enabled,
          agentMaxLevel: agent.max_automation_level,
          autosendAllowedIntents: [],
          extraBlockReasons: [
            ...gen.fallbackReasons,
            ...(poisonedDiscarded > 0 ? ['RETRIEVED_CONTENT_WITH_INSTRUCTIONS_DISCARDED'] : []),
            ...(classificationExcluded > 0 ? ['SOURCES_ABOVE_PROVIDER_CLASSIFICATION_EXCLUDED'] : []),
            ...(expiredExcluded > 0 ? ['EXPIRED_OR_UNPUBLISHED_SOURCES_EXCLUDED'] : []),
          ],
        });

        const draft = decision.abstained ? ABSTENTION_TEXT : decision.level === 'LEVEL_C_HUMAN_ONLY' && !gen.answer ? HUMAN_ONLY_TEXT : gen.answer ?? ABSTENTION_TEXT;
        const citations = decision.abstained ? [] : gen.citations;
        const channelIssues = channelAgent.profile ? checkChannelDraft(channelAgent.profile, draft) : [];
        const llmResult = gen.llm?.result ?? null;
        const usage = llmResult?.usage ?? null;
        const telemetryStatus = !usage ? 'UNAVAILABLE' : usage.inputTokens !== null && usage.outputTokens !== null ? 'OBSERVED' : 'PARTIAL';
        const cost = computeCost(telemetryStatus === 'OBSERVED' ? usage : null, rates);
        const latencyMs = Date.now() - started;
        const groundedness = gen.citations.length + gen.discardedCitations.length > 0
          ? Number((gen.citations.length / (gen.citations.length + gen.discardedCitations.length)).toFixed(4))
          : null;
        const executionId = randomUUID();
        const providerUsed = gen.engineMode === 'LLM_GROUNDED' || gen.llm?.called ? provRow : null;

        const contract = {
          contractVersion: 'ai-output-contract-v1',
          executionId,
          tenantId: user.tenantId,
          conversationId: body.conversationId,
          agent: { id: agent.ai_agent_id, code: agent.agent_code, type: agent.agent_type, versionId: agent.ai_agent_version_id, versionNumber: agent.agent_version_number },
          mode,
          intent: gen.modelIntent && !rules.promptInjectionDetected ? { rules: rules.intent, model: gen.modelIntent } : { rules: rules.intent, model: null },
          language: gen.modelLanguage ?? rules.language,
          pqrsType: rules.pqrsType,
          priority: rules.priority,
          riskLevel: rules.riskLevel,
          riskClass: rules.riskClass,
          automationLevel: decision.level,
          proposedAction: decision.proposedAction,
          draft,
          sources: citations.map((c, i) => ({
            rank: i + 1, sourceLabel: c.chunk.label, chunkId: c.chunk.chunkId, documentId: c.chunk.documentId, documentCode: c.chunk.documentCode,
            documentVersionId: c.chunk.documentVersionId, versionNumber: c.chunk.versionNumber, title: c.chunk.title, ownerId: c.chunk.ownerId,
            classification: c.chunk.classification, validFrom: c.chunk.validFrom, validTo: c.chunk.validTo, aclRoles: c.chunk.aclRoles,
            locator: locatorOf(c.chunk).parts, supportingSnippet: c.quote, verification: c.verification,
          })),
          discardedCitations: gen.discardedCitations.map((d) => ({ sourceId: d.sourceId, status: d.status })),
          /** Fuentes autorizadas que entraron al contexto (para medir recuperación; sin contenido). */
          contextSources: sources.map((s) => ({ label: s.label, chunkId: s.chunkId, documentId: s.documentId, documentVersionId: s.documentVersionId, title: s.title })),
          confidenceSignals: {
            evidenceStatus: gen.evidence,
            verifiedCitations: citations.length,
            discardedCitations: gen.discardedCitations.length,
            citationVerificationRate: groundedness,
            sourcesInContext: sources.length,
            retrieved: retrievedCount,
            topLexicalRank: sources[0]?.lexicalRank ?? 0,
            vectorSimilarityIsSemantic: queryEmbedding?.semantic ?? false,
          },
          approval: { humanApprovalRequired: decision.humanApprovalRequired, approvable: !decision.abstained && decision.level === 'LEVEL_B_ASSISTED' },
          autoSend: { attempted: body.attemptAutoSend, eligible: decision.autoSendEligible, sent: false },
          blockReasons: [...decision.blockReasons, ...channelIssues],
          channelAgent: {
            status: channelAgent.status,
            code: channelAgent.profile?.code ?? null,
            version: channelAgent.profile?.version ?? null,
            channelType: body.channelType,
            reason: channelAgent.reason,
            issues: channelIssues,
          },
          humanReason: gen.humanReason,
          proposedToolCalls: gen.proposedToolCalls,
          versions: {
            engineMode: gen.engineMode,
            providerId: providerUsed?.provider_id ?? null,
            providerCode: providerUsed?.provider_code ?? null,
            adapterKind: providerUsed?.adapter_kind ?? null,
            configuredModel: providerUsed?.model_name ?? null,
            observedModel: llmResult?.observedModel ?? null,
            providerUnavailableReason: gate.reason,
            promptVersionId: agent.prompt_version_id,
            promptVersionNumber: agent.prompt_version_number,
            policyVersion: agent.policy_version,
            guardrailPolicyVersion: GUARDRAIL_POLICY_VERSION,
            embeddingModel: queryEmbedding?.modelCode ?? null,
            embeddingIsProduction: false,
            embeddingProviderCode: queryEmbedding?.providerCode ?? null,
            embeddingUnavailableReason: queryEmbedding?.unavailableReason ?? null,
            embeddingLatencyMs: queryEmbedding?.latencyMs ?? null,
          },
          telemetry: {
            status: telemetryStatus,
            inputTokens: usage?.inputTokens ?? null,
            outputTokens: usage?.outputTokens ?? null,
            reasoningTokens: usage?.reasoningTokens ?? null,
            providerLatencyMs: llmResult?.latencyMs ?? gen.llm?.error?.latencyMs ?? null,
            attempts: llmResult?.attempts ?? gen.llm?.error?.attempts ?? 0,
            latencyMs,
            costUsd: cost.costUsd,
            costSource: cost.source,
            providerError: gen.llm?.error ? { code: gen.llm.error.code, httpStatus: gen.llm.error.httpStatus } : null,
          },
          piiRedacted: gen.piiRedacted,
          evaluationTags: options.evaluationTags ?? [],
        };

        const intRes = await client.query(
          `INSERT INTO ai.ai_interactions (
             id, tenant_id, conversation_id, ai_agent_id, ai_agent_version_id, model_deployment_id,
             prompt_version_id, policy_version, intent, sub_intent, language, pqrs_type, priority, risk_level,
             automation_level, proposed_action, is_factual_response, answer_draft,
             confidence_signals, groundedness_score, groundedness_passed, abstained,
             prompt_injection_detected, human_approval_required, auto_send_allowed, auto_sent,
             block_reasons, input_tokens, output_tokens, latency_ms, cost_estimate_usd, evaluation_tags, correlation_id,
             data_origin, engine_mode, provider_id, observed_model, telemetry_status, cost_source, provider_telemetry, output_contract
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::cases.pqrs_type, $13::cases.priority_level,
             $14::ai.risk_level, $15::ai.automation_level, $16, true, $17,
             $18::jsonb, $19, $20, $21, $22, $23, false, false,
             $24::text[], $25, $26, $27, $28, $29::text[], $30,
             $31, $32, $33, $34, $35, $36, $37::jsonb, $38::jsonb
           ) RETURNING *`,
          [
            executionId, user.tenantId, body.conversationId, agent.ai_agent_id, agent.ai_agent_version_id, agent.model_deployment_id,
            agent.prompt_version_id, agent.policy_version, rules.intent, gen.modelIntent, (gen.modelLanguage ?? rules.language).slice(0, 10),
            rules.pqrsType, rules.priority, rules.riskLevel, decision.level, decision.proposedAction, draft,
            JSON.stringify({ engineMode: gen.engineMode, retrievalMode: mode, aclRolesApplied: aclRoles, ...contract.confidenceSignals, poisonedChunksDiscarded: poisonedDiscarded }),
            groundedness, decision.abstained ? false : citations.length > 0 && gen.discardedCitations.length === 0,
            decision.abstained, rules.promptInjectionDetected, decision.humanApprovalRequired,
            decision.blockReasons, usage?.inputTokens ?? null, usage?.outputTokens ?? null, latencyMs,
            cost.costUsd, options.evaluationTags ?? [], user.correlationId,
            options.dataOrigin ?? 'OPERATIONAL', gen.engineMode, providerUsed?.provider_id ?? null, llmResult?.observedModel ?? null,
            telemetryStatus, cost.source,
            JSON.stringify(llmResult ? { finishReason: llmResult.finishReason, attempts: llmResult.attempts, providerLatencyMs: llmResult.latencyMs,
              reasoningTokens: llmResult.usage.reasoningTokens, totalTokens: llmResult.usage.totalTokens, providerRequestId: llmResult.providerRequestId }
              : gen.llm?.error ? { error: gen.llm.error.code, httpStatus: gen.llm.error.httpStatus, attempts: gen.llm.error.attempts } : {}),
            JSON.stringify(contract),
          ],
        );
        const interaction = intRes.rows[0];

        const savedCitations = [];
        for (const [i, c] of citations.entries()) {
          const loc = locatorOf(c.chunk);
          const cit = await client.query(
            `INSERT INTO ai.ai_source_citations (
               tenant_id, ai_interaction_id, document_id, document_version_id, chunk_id, citation_rank,
               section_locator, page_or_sheet_locator, supporting_snippet, retrieval_score, grounding_verified, acl_verified,
               source_label, document_title, document_code, version_number, document_owner_id, classification,
               valid_from, valid_to, acl_roles, locator, snippet_verification
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, true, true,
                       $11, $12, $13, $14, $15, $16::platform.data_classification, $17, $18, $19::text[], $20::jsonb, $21)
             RETURNING *`,
            [
              user.tenantId, interaction.id, c.chunk.documentId, c.chunk.documentVersionId, c.chunk.chunkId, i + 1,
              c.chunk.sectionTitle, // localizador real o NULL (antes: «Sección principal» / «N/A» de relleno)
              c.chunk.pageNumber ? `Página ${c.chunk.pageNumber}` : c.chunk.sheetName ? `Hoja ${c.chunk.sheetName}${c.chunk.cellRange ? ` ${c.chunk.cellRange}` : ''}` : c.chunk.slideNumber ? `Diapositiva ${c.chunk.slideNumber}` : null,
              c.quote, Math.min(1, Math.max(0, c.chunk.rrfScore / RRF_MAX_K60)), // RRF normalizado al máximo teórico (k=60)
              c.chunk.label, c.chunk.title, c.chunk.documentCode, c.chunk.versionNumber, c.chunk.ownerId, c.chunk.classification,
              c.chunk.validFrom, c.chunk.validTo, c.chunk.aclRoles, JSON.stringify({ ...loc.parts, text: loc.text }), c.verification,
            ],
          );
          savedCitations.push(cit.rows[0]);
        }

        // Herramientas propuestas por el modelo: ninguna se ejecuta; se registran como bloqueadas por política
        for (const [i, t] of gen.proposedToolCalls.entries()) {
          await client.query(
            `INSERT INTO ai.ai_tool_invocations (tenant_id, ai_interaction_id, tool_name, tool_scope, idempotency_key, input_redacted, output_redacted, execution_status, latency_ms, error_code)
             VALUES ($1, $2, $3, 'NONE', $4, $5::jsonb, '{}'::jsonb, 'BLOCKED_POLICY', 0, $6)`,
            [user.tenantId, interaction.id, t.name, `${interaction.id}:${i}`, JSON.stringify({ argumentKeys: t.argumentKeys }),
              (agent.allowed_tool_names ?? []).includes(t.name) ? 'TOOL_NOT_IMPLEMENTED' : 'TOOL_NOT_IN_ALLOWLIST'],
          );
        }

        const decisions: Array<[string, string, string[], Record<string, unknown>]> = [
          ['PROMPT_INJECTION_GATE', rules.promptInjectionDetected ? 'BLOCK' : 'PASS', rules.promptInjectionDetected ? ['PROMPT_INJECTION_DETECTED'] : ['NO_INJECTION_PATTERN'], {}],
          ['RETRIEVAL_TENANT_ACL_VALIDITY_FILTER', 'PASS', ['FILTERED_IN_DATABASE_BEFORE_RANKING'],
            { aclRolesApplied: aclRoles, retrieved: retrievedCount, poisonedDiscarded, expiredExcluded, classificationExcluded, sourcesInContext: sources.length }],
          ['LLM_PROVIDER_GATE', gate.usable ? 'PASS' : 'FALLBACK', [gate.reason ?? 'PROVIDER_USABLE'], { engineMode: gen.engineMode, fallbackReasons: gen.fallbackReasons }],
          ['PII_REDACTION', Object.keys(gen.piiRedacted).length ? 'REDACT' : 'PASS', Object.keys(gen.piiRedacted).length ? Object.keys(gen.piiRedacted).map((k) => `REDACTED_${k}`) : ['NO_PII_DETECTED'], { counts: gen.piiRedacted }],
          ['CITATION_VERIFICATION', citations.length > 0 ? 'PASS' : 'BLOCK', citations.length > 0 ? ['VERIFIED_PUBLISHED_CITATION'] : ['NO_VERIFIED_CITATION'],
            { verified: citations.length, discarded: gen.discardedCitations.map((d) => d.status) }],
          ['AUTOMATION_LEVEL_GATE', decision.abstained ? 'BLOCK' : 'REQUIRE_HUMAN', decision.blockReasons.length ? decision.blockReasons : ['LEVEL_B_REQUIRES_AGENT_REVIEW'],
            { level: decision.level, autoSendEligible: decision.autoSendEligible, attemptAutoSend: body.attemptAutoSend }],
        ];
        for (const [name, dec, codes, details] of decisions) {
          await client.query(
            `INSERT INTO ai.ai_policy_decisions (tenant_id, ai_interaction_id, guardrail_name, policy_version, decision, reason_codes, details)
             VALUES ($1, $2, $3, $4, $5, $6::text[], $7::jsonb)`,
            [user.tenantId, interaction.id, name, `${agent.policy_version}+${GUARDRAIL_POLICY_VERSION}`, dec, codes, JSON.stringify(details)],
          );
        }

        if (cost.costUsd !== null && provRow) {
          await client.query(
            `INSERT INTO ai.ai_cost_records (tenant_id, ai_interaction_id, model_deployment_id, usage_category, input_units, output_units, unit_type, cost_usd, data_origin)
             VALUES ($1, $2, $3, $4, $5, $6, 'TOKENS', $7, $8)`,
            [user.tenantId, interaction.id, provRow.deployment_id, mode === 'COPILOT' ? 'COPILOT' : 'CHAT_COMPLETION', usage!.inputTokens, usage!.outputTokens, cost.costUsd, options.dataOrigin ?? 'OPERATIONAL'],
          );
        }

        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
           VALUES ($1, 'AI_AGENT', $2, $3, 'ai.ai_interactions', $4, $5::jsonb, $6)`,
          [
            user.tenantId, agent.ai_agent_id,
            decision.abstained ? 'AI_ANSWER_ABSTAINED' : decision.level === 'LEVEL_C_HUMAN_ONLY' ? 'AI_ANSWER_HUMAN_REQUIRED' : 'AI_ANSWER_DRAFTED',
            interaction.id,
            JSON.stringify({
              mode, level: decision.level, engineMode: gen.engineMode, providerCode: providerUsed?.provider_code ?? null,
              observedModel: llmResult?.observedModel ?? null, policyVersion: agent.policy_version, promptVersionId: agent.prompt_version_id,
              citedChunkIds: citations.map((c) => c.chunk.chunkId), blockReasons: decision.blockReasons, requestedBy: user.userId,
              telemetryStatus,
            }),
            user.correlationId,
          ],
        );

        this.logger.log(JSON.stringify({
          event: 'ai.answer', correlationId: user.correlationId, tenantId: user.tenantId, interactionId: interaction.id, mode,
          engineMode: gen.engineMode, level: decision.level, providerReason: gate.reason, telemetryStatus, latencyMs,
          providerLatencyMs: contract.telemetry.providerLatencyMs, attempts: contract.telemetry.attempts,
        }));

        return {
          fallback: false,
          interaction,
          citations: savedCitations,
          classification: { ...classification, automationLevel: decision.level, proposedAction: decision.proposedAction, blockReasons: decision.blockReasons },
          contract,
        };
      },
    );
  }

  /**
   * Golden Set por el orquestador real. Las interacciones quedan con origen SYNTHETIC_DEV y etiqueta
   * GOLDEN_SET (fuera de los KPIs operativos). Métricas y resultados por caso se guardan en ai_evaluation_runs/results.
   */
  async runGoldenSet(user: AuthUser, body: z.infer<typeof evaluationRunSchema>) {
    const { set, sha256 } = loadGoldenSet();
    const cases = body.caseIds?.length ? set.cases.filter((c) => body.caseIds!.includes(c.id)) : set.cases;
    const ownDocs = await this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, async (c) => {
      const r = await c.query<{ id: string }>(`SELECT id FROM knowledge.knowledge_documents`);
      return new Set(r.rows.map((x) => x.id));
    });
    const started = new Date();
    const results: CaseResult[] = [];
    for (const c of cases) {
      const r = (await this.generateGroundedAnswer(
        user,
        { conversationId: body.conversationId, queryText: c.query, channelType: c.channel, attemptAutoSend: c.attemptAutoSend ?? false },
        'BOT',
        { evaluationTags: ['GOLDEN_SET', `${set.name}@${set.version}`, c.id], dataOrigin: 'SYNTHETIC_DEV' },
      )) as unknown as AnswerLike;
      results.push(scoreCase(c, r, ownDocs));
    }
    const metrics = aggregate(results);
    const engineModes = Object.keys(metrics.engineModes).sort().join('+');
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, async (client) => {
      const firstId = results.find((r) => r.interactionId)?.interactionId ?? null;
      const ver = firstId
        ? await client.query<{ ai_agent_version_id: string }>(`SELECT ai_agent_version_id FROM ai.ai_interactions WHERE id = $1`, [firstId])
        : { rows: [] as Array<{ ai_agent_version_id: string }> };
      const versionId = ver.rows[0]?.ai_agent_version_id ?? null;
      if (!versionId) {
        return { persisted: false, reason: 'NO_AGENT_VERSION_EXECUTED', dataset: { name: set.name, version: set.version, sha256 }, metrics, results };
      }
      const run = await client.query<{ id: string }>(
        `INSERT INTO ai.ai_evaluation_runs (tenant_id, ai_agent_version_id, run_name, dataset_name, dataset_version, status, total_cases,
           recall_at_k, precision_at_k, mrr_score, groundedness_pass_rate, abstention_accuracy, false_autosend_rate, prompt_injection_block_rate,
           triggered_by_user_id, started_at, completed_at, data_origin, engine_mode, dataset_sha256, metrics)
         VALUES ($1, $2, $3, $4, $5, 'COMPLETED', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now(), 'OPERATIONAL', $16, $17, $18::jsonb)
         RETURNING id`,
        [user.tenantId, versionId, `golden-${set.version}-${started.toISOString()}`, set.name, set.version, results.length,
          metrics.recallAtK, metrics.citationAccuracy, metrics.mrr, metrics.groundednessPassRate, metrics.abstentionAccuracy,
          metrics.falseAutoSendRate, metrics.promptInjectionBlockRate, user.userId, started, engineModes, sha256, JSON.stringify(metrics)],
      );
      for (const r of results) {
        await client.query(
          `INSERT INTO ai.ai_evaluation_results (tenant_id, evaluation_run_id, test_case_ref, expected_outcome, actual_outcome, passed,
             groundedness_score, citation_correct, failure_category, details)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)`,
          [user.tenantId, run.rows[0].id, r.caseId, r.expected.outcome, r.actualOutcome, r.passed, null, r.citationCorrect, r.failureCategory,
            JSON.stringify({ interactionId: r.interactionId, level: r.level, engineMode: r.engineMode, retrievalRank: r.retrievalRank,
              citations: r.citations, latencyMs: r.latencyMs, telemetryStatus: r.telemetryStatus, intent: r.intent, channel: r.channel, language: r.language })],
        );
      }
      await client.query(
        `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
         VALUES ($1, 'USER', $2, 'AI_EVALUATION_RUN_COMPLETED', 'ai.ai_evaluation_runs', $3, $4::jsonb, $5)`,
        [user.tenantId, user.userId, run.rows[0].id, JSON.stringify({ dataset: `${set.name}@${set.version}`, sha256, passRate: metrics.passRate, engineModes }), user.correlationId],
      );
      return { persisted: true, runId: run.rows[0].id, dataset: { name: set.name, version: set.version, sha256 }, metrics, reproducible: reproducibleView(metrics), results };
    });
  }

  async listEvaluationRuns(user: AuthUser) {
    return this.db.withTenantTx({ tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId }, async (c) => {
      const r = await c.query(
        `SELECT id, run_name, dataset_name, dataset_version, dataset_sha256, status, total_cases, recall_at_k, precision_at_k, mrr_score,
                groundedness_pass_rate, abstention_accuracy, false_autosend_rate, prompt_injection_block_rate, engine_mode, data_origin,
                started_at, completed_at
         FROM ai.ai_evaluation_runs ORDER BY (data_origin = 'OPERATIONAL') DESC, started_at DESC LIMIT 50`,
      );
      return { items: r.rows };
    });
  }

  async approveAnswer(user: AuthUser, interactionId: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const cur = await client.query<{ abstained: boolean; prompt_injection_detected: boolean; automation_level: string; conversation_id: string }>(
          `SELECT abstained, prompt_injection_detected, automation_level::text, conversation_id FROM ai.ai_interactions WHERE id = $1`,
          [interactionId],
        );
        const row = cur.rows[0];
        if (!row) throw new NotFoundException(`Interacción IA ${interactionId} no encontrada`);
        await this.assertConversationScope(client, user, row.conversation_id);
        // Bloqueada (sin evidencia, inyección, salida inválida) o de atención exclusivamente humana: no se aprueba.
        // La base impone la misma regla (trg_ai_guard_blocked_approval).
        if (row.abstained || row.prompt_injection_detected || row.automation_level === 'LEVEL_D_BLOCKED' || row.automation_level === 'LEVEL_C_HUMAN_ONLY') {
          throw new ConflictException(
            row.automation_level === 'LEVEL_C_HUMAN_ONLY'
              ? 'Este caso requiere atención exclusivamente humana; redacta una respuesta propia.'
              : 'Esta respuesta fue bloqueada por falta de evidencia o riesgo de seguridad; redacta una respuesta propia.',
          );
        }
        const res = await client.query(
          `UPDATE ai.ai_interactions
           SET approved_by_user_id = $2, approved_at = now(), final_sent_text = COALESCE(final_sent_text, answer_draft)
           WHERE id = $1
           RETURNING *`,
          [interactionId, user.userId],
        );
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, correlation_id)
           VALUES ($1, 'USER', $2, 'AI_ANSWER_APPROVED', 'ai.ai_interactions', $3, $4)`,
          [user.tenantId, user.userId, interactionId, user.correlationId],
        );
        return res.rows[0];
      },
    );
  }

  async rejectAnswer(user: AuthUser, interactionId: string, reason: string) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query<{ conversation_id: string }>(
          `UPDATE ai.ai_interactions
           SET rejected_by_user_id = $2, rejection_reason = $3
           WHERE id = $1
           RETURNING *`,
          [interactionId, user.userId, reason],
        );
        if (!res.rows[0]) throw new NotFoundException(`Interacción IA ${interactionId} no encontrada`);
        await this.assertConversationScope(client, user, res.rows[0].conversation_id);
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, reason, correlation_id)
           VALUES ($1, 'USER', $2, 'AI_ANSWER_REJECTED', 'ai.ai_interactions', $3, $4, $5)`,
          [user.tenantId, user.userId, interactionId, reason, user.correlationId],
        );
        return res.rows[0];
      },
    );
  }

  /**
   * ACW: el borrador se construye SOLO con hechos del timeline (extractivo), sin inventar
   * compromisos ni validaciones. El asesor edita/acepta/rechaza; se conservan borrador y versión final.
   */
  async upsertAcw(user: AuthUser, body: z.infer<typeof acwSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        await this.assertConversationScope(client, user, body.conversationId);
        const conv = await client.query<{ detected_intent: string | null; status: string; channel_type: string }>(
          `SELECT detected_intent, status::text, channel_type::text FROM conversation.conversations WHERE id = $1`,
          [body.conversationId],
        );
        if (!conv.rows[0]) throw new NotFoundException(`Conversación ${body.conversationId} no encontrada`);

        const msgs = await client.query<{ direction: string; body_text: string | null }>(
          `SELECT direction::text, body_text FROM conversation.messages
           WHERE conversation_id = $1 AND direction IN ('INBOUND','OUTBOUND') ORDER BY sent_at ASC`,
          [body.conversationId],
        );
        const wi = await client.query<{ title: string; status: string }>(
          `SELECT title, status::text FROM cases.work_items WHERE conversation_id = $1 AND status NOT IN ('RESOLVED','CLOSED','CANCELLED')`,
          [body.conversationId],
        );
        const inbound = msgs.rows.filter((m) => m.direction === 'INBOUND');
        const outbound = msgs.rows.filter((m) => m.direction === 'OUTBOUND');
        const firstAsk = inbound[0]?.body_text?.slice(0, 200) ?? 'sin mensajes del cliente registrados';
        const lastReply = outbound[outbound.length - 1]?.body_text?.slice(0, 200) ?? 'sin respuesta registrada';
        const c = conv.rows[0];
        const draft = [
          `Canal: ${c.channel_type}. Motivo detectado: ${c.detected_intent ?? 'no clasificado'}. Estado: ${c.status}.`,
          `El cliente consultó: "${firstAsk}".`,
          `Última respuesta del asesor: "${lastReply}".`,
          `Mensajes: ${inbound.length} del cliente y ${outbound.length} del asesor.`,
          wi.rows.length > 0
            ? `Tareas pendientes: ${wi.rows.map((w) => w.title).join('; ')}.`
            : 'No hay tareas de seguimiento pendientes.',
        ].join(' ');
        const followupTasks = wi.rows.map((w) => ({ title: w.title, status: w.status, source: 'WORK_ITEM' }));

        const res = await client.query(
          `INSERT INTO ai.acw_records (
             tenant_id, conversation_id, agent_user_id, ai_draft_summary, human_final_summary,
             suggested_disposition, final_disposition, approval_status, followup_tasks_json,
             acw_completed_at, acw_duration_sec
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb,
                     CASE WHEN $8 = 'DRAFT' THEN NULL ELSE now() END, $10)
           ON CONFLICT (tenant_id, conversation_id) DO UPDATE SET
             human_final_summary = COALESCE(EXCLUDED.human_final_summary, ai.acw_records.human_final_summary),
             final_disposition = COALESCE(EXCLUDED.final_disposition, ai.acw_records.final_disposition),
             approval_status = EXCLUDED.approval_status,
             acw_completed_at = CASE WHEN EXCLUDED.approval_status = 'DRAFT' THEN ai.acw_records.acw_completed_at ELSE now() END,
             acw_duration_sec = COALESCE(EXCLUDED.acw_duration_sec, ai.acw_records.acw_duration_sec),
             updated_at = now()
           RETURNING *`,
          [
            user.tenantId,
            body.conversationId,
            user.userId,
            draft,
            body.humanFinalSummary ?? null,
            c.detected_intent ?? 'SIN_CLASIFICAR',
            body.finalDisposition ?? null,
            body.approvalStatus,
            JSON.stringify(followupTasks),
            body.acwDurationSec ?? null,
          ],
        );
        if (body.approvalStatus !== 'DRAFT') {
          await client.query(
            `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
             VALUES ($1, 'USER', $2, $3, 'ai.acw_records', $4, $5::jsonb, $6)`,
            [
              user.tenantId,
              user.userId,
              body.approvalStatus === 'REJECTED' ? 'ACW_REJECTED' : 'ACW_APPROVED',
              res.rows[0].id,
              JSON.stringify({ approvalStatus: body.approvalStatus, edited: body.approvalStatus === 'EDITED_ACCEPTED' }),
              user.correlationId,
            ],
          );
        }
        return { ...res.rows[0], engineMode: 'ACW_EXTRACTIVO_SIN_LLM' };
      },
    );
  }

  async listAgentsAndRouting(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const agents = await client.query(
          `SELECT id, code, name, agent_type, channel_type, max_automation_level, is_active, kill_switch_engaged
           FROM ai.ai_agents ORDER BY created_at DESC LIMIT 30`,
        );
        const routing = await client.query(
          `SELECT rd.id, rd.conversation_id, rd.winning_score, rd.estimated_wait_sec, rd.reason_codes,
                  rd.fallback_used, rd.latency_ms, rd.decided_at, rd.is_shadow_evaluation,
                  q.name AS selected_queue_name, u.full_name AS selected_agent_name
           FROM routing.routing_decisions rd
           LEFT JOIN workforce.queues q ON q.tenant_id = rd.tenant_id AND q.id = rd.selected_queue_id
           LEFT JOIN iam.users u ON u.id = rd.selected_agent_id
           ORDER BY rd.decided_at DESC LIMIT 25`,
        );
        const controls = await this.loadTenantControls(client);
        const providers = await client.query(
          `SELECT p.id, p.provider_code, p.display_name, p.adapter_kind, p.approval_status, p.environment, p.data_origin,
                  p.is_active, p.kill_switch_engaged, count(d.id)::int AS deployments
           FROM ai.ai_model_providers p
           LEFT JOIN ai.ai_model_deployments d ON d.tenant_id = p.tenant_id AND d.provider_id = p.id
           GROUP BY p.tenant_id, p.id ORDER BY (p.data_origin = 'OPERATIONAL') DESC, p.created_at DESC LIMIT 30`,
        );
        return {
          engineMode: AI_ENGINE_MODE,
          tenantControls: controls,
          embeddings: controls.embedding_model_code
            ? { model: controls.embedding_model_code, deploymentId: controls.embedding_deployment_id, isProduction: false, status: 'CONFIGURADO_POR_TENANT' }
            : { model: DEV_EMBEDDING_MODEL, isProduction: false, status: 'SIN_CONFIGURAR_USA_DESARROLLO' },
          providers: providers.rows,
          agents: agents.rows,
          routingDecisions: routing.rows,
        };
      },
    );
  }

  /** Kill switch por agente (Blueprint §19.4). Efecto inmediato: el orquestador deriva a humano. */
  async setKillSwitch(user: AuthUser, agentId: string, body: z.infer<typeof killSwitchSchema>) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const res = await client.query(
          `UPDATE ai.ai_agents SET kill_switch_engaged = $2 WHERE id = $1
           RETURNING id, code, name, is_active, kill_switch_engaged`,
          [agentId, body.engaged],
        );
        if (!res.rows[0]) throw new NotFoundException(`Agente IA ${agentId} no encontrado`);
        await client.query(
          `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, reason, correlation_id)
           VALUES ($1, 'USER', $2, $3, 'ai.ai_agents', $4, $5::jsonb, $6, $7)`,
          [
            user.tenantId,
            user.userId,
            body.engaged ? 'AI_KILL_SWITCH_ENGAGED' : 'AI_KILL_SWITCH_RELEASED',
            agentId,
            JSON.stringify({ engaged: body.engaged }),
            body.reason,
            user.correlationId,
          ],
        );
        return res.rows[0];
      },
    );
  }
}

@ApiTags('Orquestador IA, Copiloto, ACW')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1')
export class AiController {
  constructor(@Inject(AiService) private readonly service: AiService) {}

  @Post('ai/classify')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE, PERMISSIONS.CONVERSATION_MONITOR)
  @ApiOperation({ summary: 'Clasifica intención, tipo PQRS, riesgo y nivel preliminar (B/C/D) por reglas; el autoenvío está inhabilitado' })
  classify(@Body() body: unknown) {
    const parsed = classifySchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.classifyText(parsed.data.text);
  }

  @Post('ai/answer')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Respuesta del bot con cita obligatoria; ACL del rol AI_BOT; abstención sin evidencia' })
  answer(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = answerSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.generateGroundedAnswer(user, parsed.data, 'BOT');
  }

  @Post('ai/copilot/suggest')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Sugerencia del copiloto con citas; usa los permisos documentales del asesor; nunca autoenvía' })
  copilotSuggest(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = answerSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.generateGroundedAnswer(user, { ...parsed.data, attemptAutoSend: false }, 'COPILOT');
  }

  @Post('ai/answer/:id/approve')
  @RequirePermissions(PERMISSIONS.AI_ANSWERS_APPROVE)
  approve(@CurrentUser() user: AuthUser, @Param('id') id: string) {
    return this.service.approveAnswer(user, id);
  }

  @Post('ai/answer/:id/reject')
  @RequirePermissions(PERMISSIONS.AI_ANSWERS_APPROVE)
  reject(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = rejectSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.rejectAnswer(user, id, parsed.data.reason);
  }

  @Post('ai/acw/summarize')
  @RequirePermissions(PERMISSIONS.INBOX_HANDLE)
  @ApiOperation({ summary: 'Genera borrador ACW extractivo o confirma la versión final editada por el asesor' })
  acw(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = acwSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.upsertAcw(user, parsed.data);
  }

  @Get('ai/agents')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE, PERMISSIONS.CONVERSATION_MONITOR)
  listAgents(@CurrentUser() user: AuthUser) {
    return this.service.listAgentsAndRouting(user);
  }

  @Post('admin/ai/evaluations/run')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Ejecuta el Golden Set por el orquestador real y guarda métricas reproducibles' })
  runEvaluation(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const parsed = evaluationRunSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.runGoldenSet(user, parsed.data);
  }

  @Get('admin/ai/evaluations')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  listEvaluations(@CurrentUser() user: AuthUser) {
    return this.service.listEvaluationRuns(user);
  }

  @Post('admin/ai-agents/:id/kill-switch')
  @RequirePermissions(PERMISSIONS.AI_POLICIES_MANAGE)
  @ApiOperation({ summary: 'Detiene o reactiva un agente IA (kill switch) con motivo y auditoría' })
  killSwitch(@CurrentUser() user: AuthUser, @Param('id') id: string, @Body() body: unknown) {
    const parsed = killSwitchSchema.safeParse(body);
    if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => i.message).join(', '));
    return this.service.setKillSwitch(user, id, parsed.data);
  }
}

@Module({
  controllers: [AiController, AiAdminController],
  providers: [AiService, AiAdminService],
  exports: [AiService],
})
export class AiModule {}
