import {
  BadRequestException, Body, ConflictException, Controller, Get, Inject, Injectable, Module, NotFoundException, Param,
  ParseUUIDPipe, Post, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser, RequireMfa } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';
import { DETECTOR_CODE, DETECTOR_VERSION, LEXICON_SHA256, SIGNALS, SUPPORTED_LANGUAGES, ThresholdSet } from '../../sentiment/detector';
import { EVAL_SET, EVAL_SET_CODE, EVAL_SET_SHA256, EVAL_SET_VERSION } from '../../sentiment/eval-set';
import { evaluateDetector } from '../../sentiment/evaluate';

/**
 * Fase 10 — Gobierno del detector de sentimiento (M19/P09).
 *
 *  - Evaluación: corre el detector contra el set etiquetado (hoy SINTÉTICO) con umbrales de prueba y
 *    guarda precisión/recall por idioma × canal × señal (inmutable).
 *  - Política: umbrales por idioma/canal ligados a una evaluación de la MISMA versión del detector.
 *    Propuesta → aprobación por otra persona con MFA (cuatro ojos) → retiro. Sin política aprobada el
 *    detector corre en SOMBRA y no levanta alertas.
 *  - Estado: modo efectivo, cobertura (analizados/omitidos por motivo) y precisión operativa
 *    observada en revisiones humanas de alertas (confirmadas vs. falsos positivos; el recall operativo
 *    no se puede medir sin etiquetar negativos y se informa como tal).
 */
const signalThresholds = z.object(Object.fromEntries(SIGNALS.map((s) => [s, z.number().min(0.05).max(1).optional()]))).strict();
const thresholdSet = z.object({
  default: signalThresholds,
  byLanguage: z.record(z.enum(SUPPORTED_LANGUAGES as [string, ...string[]]), signalThresholds).optional(),
  byChannel: z.record(z.string().regex(/^[A-Z_]{3,30}$/), signalThresholds).optional(),
}).strict();
const evalSchema = z.object({ thresholds: thresholdSet }).strict();
const proposeSchema = z.object({
  thresholds: thresholdSet,
  languages: z.array(z.enum(SUPPORTED_LANGUAGES as [string, ...string[]])).min(1),
  channels: z.array(z.enum(['WHATSAPP', 'TELEPHONY', 'EMAIL', 'VOICEBOT', 'WEB_CHAT', 'SOCIAL_FACEBOOK', 'SOCIAL_INSTAGRAM', 'SOCIAL_X', 'OTHER'])).default([]),
  evaluationRunId: z.string().uuid(),
  rationale: z.string().trim().min(10).max(2000),
}).strict();
const decisionSchema = z.object({ notes: z.string().trim().min(5).max(1000) }).strict();

const bad = (e: z.ZodError) => new BadRequestException(e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', '));

@Injectable()
export class SentimentService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private ctx(user: AuthUser) {
    return { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId };
  }

  status(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const policy = (await c.query(
        `SELECT id, version_number, detector_version, languages, channels::text[] AS channels, thresholds, decided_at
           FROM qa.sentiment_policies WHERE status = 'APPROVED'`)).rows[0] ?? null;
      const analyzed = await c.query(
        `SELECT mode, language, channel_type::text AS channel, count(*)::int AS n
           FROM qa.sentiment_events WHERE data_origin = 'OPERATIONAL' AND detector_version = $1 AND detected_at > now() - interval '7 days'
          GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`, [DETECTOR_VERSION]);
      const skipped = await c.query(
        `SELECT reason, language, count(*)::int AS n FROM qa.sentiment_skips
          WHERE detector_version = $1 AND created_at > now() - interval '7 days' GROUP BY 1, 2 ORDER BY 1, 2`, [DETECTOR_VERSION]);
      const reviews = await c.query<{ review_outcome: string; n: number }>(
        `SELECT review_outcome, count(*)::int AS n FROM qa.alerts
          WHERE alert_type = 'SENTIMENT_ESCALATION' AND data_origin = 'OPERATIONAL' AND review_outcome IS NOT NULL GROUP BY 1`);
      const r = Object.fromEntries(reviews.rows.map((x) => [x.review_outcome, x.n]));
      const confirmed = r.CONFIRMED ?? 0;
      const fp = r.FALSE_POSITIVE ?? 0;
      return {
        detector: { code: DETECTOR_CODE, version: DETECTOR_VERSION, lexiconSha256: LEXICON_SHA256, languages: SUPPORTED_LANGUAGES, signals: SIGNALS },
        effectiveMode: policy && policy.detector_version === DETECTOR_VERSION ? 'ACTIVE' : 'SHADOW',
        approvedPolicy: policy,
        policyForOtherDetectorVersion: Boolean(policy && policy.detector_version !== DETECTOR_VERSION),
        last7Days: { analyzed: analyzed.rows, skipped: skipped.rows },
        humanReview: {
          confirmed, falsePositive: fp, notActionable: r.NOT_ACTIONABLE ?? 0,
          operationalPrecision: confirmed + fp > 0 ? Math.round((confirmed / (confirmed + fp)) * 10_000) / 10_000 : null,
          recall: null,
          note: 'La precisión operativa sale de alertas revisadas por personas. El recall operativo requiere etiquetar mensajes sin alerta y no se calcula.',
        },
        safeguards: [
          'Solo señales operativas (frustración, urgencia, riesgo de reclamo); sin inferencias clínicas ni atributos sensibles.',
          'Solo mensajes entrantes de clientes; no evalúa a asesores.',
          'Señal de apoyo con revisión humana; nunca base de sanciones ni decisiones laborales.',
          'Evidencia por referencia (mensaje y posiciones); no se copia texto.',
        ],
      };
    });
  }

  evaluate(user: AuthUser, body: z.infer<typeof evalSchema>) {
    const { segments, errors } = evaluateDetector(EVAL_SET, body.thresholds as ThresholdSet);
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const ins = await c.query<{ id: string; created_at: string }>(
        `INSERT INTO qa.sentiment_evaluation_runs (tenant_id, detector_code, detector_version, dataset_code, dataset_version, dataset_origin,
           dataset_sha256, sample_count, probe_thresholds, metrics, created_by)
         VALUES ($1, $2, $3, $4, $5, 'SYNTHETIC_DEV', $6, $7, $8::jsonb, $9::jsonb, $10) RETURNING id, created_at`,
        [user.tenantId, DETECTOR_CODE, DETECTOR_VERSION, EVAL_SET_CODE, EVAL_SET_VERSION, EVAL_SET_SHA256, EVAL_SET.length,
          JSON.stringify(body.thresholds), JSON.stringify({ segments, errors }), user.userId],
      );
      return {
        id: ins.rows[0].id, createdAt: ins.rows[0].created_at, detectorVersion: DETECTOR_VERSION,
        dataset: { code: EVAL_SET_CODE, version: EVAL_SET_VERSION, origin: 'SYNTHETIC_DEV', samples: EVAL_SET.length, sha256: EVAL_SET_SHA256 },
        overall: segments.filter((s) => s.language === '*'), segments: segments.filter((s) => s.language !== '*'), errors,
        caveat: 'Set sintético redactado por el equipo: describe el comportamiento del detector sobre estos ejemplos, no su desempeño en producción.',
      };
    });
  }

  listEvaluations(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => ({
      items: (await c.query(
        `SELECT id, detector_version, dataset_code, dataset_version, dataset_origin, sample_count, probe_thresholds,
                metrics -> 'segments' AS segments, created_by, created_at
           FROM qa.sentiment_evaluation_runs ORDER BY created_at DESC LIMIT 20`)).rows,
    }));
  }

  listPolicies(user: AuthUser) {
    return this.db.withTenantTx(this.ctx(user), async (c) => ({
      items: (await c.query(
        `SELECT p.id, p.version_number, p.detector_version, p.thresholds, p.languages, p.channels::text[] AS channels,
                p.evaluation_run_id, p.rationale, p.status, p.proposed_by, pu.full_name AS proposed_by_name, p.proposed_at,
                p.decided_by, du.full_name AS decided_by_name, p.decided_at, p.decision_notes, p.retired_at,
                (p.detector_version = $1) AS matches_current_detector
           FROM qa.sentiment_policies p
           LEFT JOIN iam.users pu ON pu.id = p.proposed_by LEFT JOIN iam.users du ON du.id = p.decided_by
          ORDER BY p.version_number DESC`, [DETECTOR_VERSION])).rows,
    }));
  }

  propose(user: AuthUser, b: z.infer<typeof proposeSchema>) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const run = (await c.query<{ detector_version: string }>(
        `SELECT detector_version FROM qa.sentiment_evaluation_runs WHERE id = $1`, [b.evaluationRunId])).rows[0];
      if (!run) throw new NotFoundException('Evaluación no encontrada');
      if (run.detector_version !== DETECTOR_VERSION) {
        throw new ConflictException('La evaluación corresponde a otra versión del detector: evalúe la versión vigente');
      }
      await c.query(`SELECT pg_advisory_xact_lock(hashtextextended('sentiment-policy:' || $1, 0))`, [user.tenantId]);
      const next = (await c.query<{ n: number }>(`SELECT COALESCE(max(version_number), 0) + 1 AS n FROM qa.sentiment_policies`)).rows[0].n;
      const ins = await c.query<{ id: string }>(
        `INSERT INTO qa.sentiment_policies (tenant_id, version_number, detector_code, detector_version, thresholds, languages, channels,
           evaluation_run_id, rationale, proposed_by)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7::channel.channel_type[], $8, $9, $10) RETURNING id`,
        [user.tenantId, next, DETECTOR_CODE, DETECTOR_VERSION, JSON.stringify(b.thresholds), b.languages, b.channels,
          b.evaluationRunId, b.rationale, user.userId],
      );
      await this.audit(c, user, 'SENTIMENT_POLICY_PROPOSED', ins.rows[0].id, { version: next, languages: b.languages, channels: b.channels });
      return { id: ins.rows[0].id, versionNumber: next, status: 'PROPOSED' };
    });
  }

  decide(user: AuthUser, id: string, decision: 'APPROVED' | 'REJECTED' | 'RETIRED', notes: string) {
    return this.db.withTenantTx(this.ctx(user), async (c) => {
      const p = (await c.query<{ status: string; proposed_by: string; detector_version: string }>(
        `SELECT status, proposed_by, detector_version FROM qa.sentiment_policies WHERE id = $1 FOR UPDATE`, [id])).rows[0];
      if (!p) throw new NotFoundException('Política no encontrada');
      if (decision !== 'RETIRED') {
        if (p.status !== 'PROPOSED') throw new ConflictException(`La política está ${p.status}`);
        if (p.proposed_by === user.userId) throw new ConflictException('Quien propone no puede decidir su propia política (cuatro ojos)');
        if (decision === 'APPROVED' && p.detector_version !== DETECTOR_VERSION) {
          throw new ConflictException('La política es de otra versión del detector');
        }
      } else if (p.status !== 'APPROVED') {
        throw new ConflictException('Solo se retira una política aprobada');
      }
      if (decision === 'APPROVED') {
        // La política aprobada anterior se retira en la misma transacción
        await c.query(
          `UPDATE qa.sentiment_policies SET status = 'RETIRED', retired_by = $1, retired_at = now() WHERE status = 'APPROVED'`, [user.userId]);
      }
      await c.query(
        decision === 'RETIRED'
          ? `UPDATE qa.sentiment_policies SET status = 'RETIRED', retired_by = $2, retired_at = now(), decision_notes = COALESCE(decision_notes, '') || $3 WHERE id = $1`
          : `UPDATE qa.sentiment_policies SET status = $4, decided_by = $2, decided_at = now(), decision_notes = $3 WHERE id = $1`,
        decision === 'RETIRED' ? [id, user.userId, ` | Retiro: ${notes}`] : [id, user.userId, notes, decision],
      );
      await this.audit(c, user, `SENTIMENT_POLICY_${decision}`, id, { notes });
      return { id, status: decision };
    });
  }

  private audit(c: import('pg').PoolClient, user: AuthUser, action: string, id: string, after: Record<string, unknown>) {
    return c.query(
      `INSERT INTO audit.audit_events (tenant_id, actor_type, actor_id, action, resource_type, resource_id, after_redacted, correlation_id)
       VALUES ($1, 'USER', $2, $3, 'qa.sentiment_policies', $4, $5::jsonb, $6)`,
      [user.tenantId, user.userId, action, id, JSON.stringify(after), user.correlationId],
    );
  }
}

@ApiTags('Sentimiento')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/sentiment')
export class SentimentController {
  constructor(@Inject(SentimentService) private readonly service: SentimentService) {}

  @Get('status')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Modo efectivo (sombra/activo), cobertura y precisión observada en revisión humana' })
  status(@CurrentUser() user: AuthUser) {
    return this.service.status(user);
  }

  @Post('evaluations')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Evalúa el detector contra el set etiquetado con umbrales de prueba' })
  evaluate(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = evalSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.evaluate(user, p.data);
  }

  @Get('evaluations')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR)
  evaluations(@CurrentUser() user: AuthUser) {
    return this.service.listEvaluations(user);
  }

  @Get('policies')
  @RequirePermissions(PERMISSIONS.QA_MANAGE, PERMISSIONS.CONVERSATION_MONITOR)
  policies(@CurrentUser() user: AuthUser) {
    return this.service.listPolicies(user);
  }

  @Post('policies')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Propone umbrales por idioma/canal ligados a una evaluación de la versión vigente' })
  propose(@CurrentUser() user: AuthUser, @Body() body: unknown) {
    const p = proposeSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.propose(user, p.data);
  }

  @Post('policies/:id/approve')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @RequireMfa()
  @ApiOperation({ summary: 'Aprueba (otra persona, con MFA): activa alertas para los idiomas/canales de la política' })
  approve(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = decisionSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'APPROVED', p.data.notes);
  }

  @Post('policies/:id/reject')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  reject(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = decisionSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'REJECTED', p.data.notes);
  }

  @Post('policies/:id/retire')
  @RequirePermissions(PERMISSIONS.QA_MANAGE)
  @ApiOperation({ summary: 'Retira la política aprobada: el detector vuelve a modo sombra' })
  retire(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    const p = decisionSchema.safeParse(body);
    if (!p.success) throw bad(p.error);
    return this.service.decide(user, id, 'RETIRED', p.data.notes);
  }
}

@Module({ controllers: [SentimentController], providers: [SentimentService] })
export class SentimentModule {}
