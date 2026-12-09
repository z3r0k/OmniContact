import { Controller, Get, Inject, Injectable, Module, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import { DatabaseService } from '../../database/database.service';

@Injectable()
export class AnalyticsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async getOverview(user: AuthUser) {
    // Ejecutado con omnicontact_analytics_user (default_transaction_read_only = on + RLS)
    return this.db.withAnalyticsTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const executive = await client.query(
            `SELECT * FROM analytics.v_daily_executive_summary ORDER BY metric_date_utc DESC, channel_type LIMIT 60`,
          );
        const channels = await client.query(
            `SELECT
               channel_type,
               SUM(offered_volume)::int AS offered_volume,
               SUM(handled_volume)::int AS handled_volume,
               SUM(abandoned_volume)::int AS abandoned_volume,
               SUM(resolved_volume)::int AS resolved_volume,
               ROUND(AVG(sla_compliance_rate), 4) AS avg_sla_rate,
               ROUND(AVG(aht_avg_sec), 2) AS avg_aht_sec,
               ROUND(AVG(fcr_rate), 4) AS avg_fcr_rate
             FROM analytics.v_operational_kpis_hourly
             GROUP BY channel_type
             ORDER BY offered_volume DESC`,
          );
        const qaCoverage = await client.query(
            `SELECT * FROM analytics.v_qa_100_coverage ORDER BY day_bucket_utc DESC LIMIT 30`,
          );
        const pqrsSummary = await client.query(
            `SELECT sla_health_status, count(*)::int AS total
             FROM analytics.v_pqrs_coordination_backlog
             GROUP BY sla_health_status
             ORDER BY total DESC`,
          );

        const totals = executive.rows.reduce(
          (acc, row) => {
            acc.totalConversations += Number(row.total_conversations ?? 0);
            acc.resolvedConversations += Number(row.resolved_conversations ?? 0);
            acc.abandonedConversations += Number(row.abandoned_conversations ?? 0);
            acc.botContained += Number(row.bot_contained_conversations ?? 0);
            acc.botEligible += Number(row.bot_eligible_conversations ?? 0);
            acc.aiTotalCostUsd += Number(row.ai_total_cost_usd ?? 0);
            return acc;
          },
          {
            totalConversations: 0,
            resolvedConversations: 0,
            abandonedConversations: 0,
            botContained: 0,
            botEligible: 0,
            aiTotalCostUsd: 0,
          },
        );

        return {
          kpis: {
            ...totals,
            botContainmentRate:
              totals.botEligible > 0 ? Number((totals.botContained / totals.botEligible).toFixed(4)) : 0,
            aiTotalCostUsd: Number(totals.aiTotalCostUsd.toFixed(6)),
          },
          dailyExecutiveSummary: executive.rows,
          byChannel: channels.rows,
          qaCoverage: qaCoverage.rows,
          pqrsSlaSummary: pqrsSummary.rows,
        };
      },
    );
  }

  async getAiMetrics(user: AuthUser) {
    return this.db.withAnalyticsTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const rows = await client.query(
          `SELECT * FROM analytics.v_ai_performance_kpis ORDER BY day_bucket_utc DESC, total_ai_interactions DESC LIMIT 50`,
        );
        return { items: rows.rows };
      },
    );
  }

  async getAgentMetrics(user: AuthUser) {
    return this.db.withAnalyticsTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const rows = await client.query(
          `SELECT * FROM analytics.v_human_agent_kpis ORDER BY day_bucket_utc DESC, handled_conversations DESC LIMIT 50`,
        );
        return { items: rows.rows };
      },
    );
  }

  // WFM y capacitación: trasladados a WfmModule y TrainingModule (Fase 10) con datos reales y demostración aparte.

  async getWorkforceOverview(user: AuthUser) {
    return this.db.withTenantTx(
      { tenantId: user.tenantId, actorId: user.userId, correlationId: user.correlationId },
      async (client) => {
        const queues = await client.query(
            `SELECT q.id, q.code, q.name, q.channel_types, q.sla_target_sec, q.max_wait_sec,
                    (SELECT count(*) FROM conversation.conversations cv
                     WHERE cv.tenant_id = q.tenant_id AND cv.queue_id = q.id
                       AND cv.status NOT IN ('CLOSED','RESOLVED','ABANDONED','FAILED'))::int AS active_conversations,
                    (SELECT count(*) FROM workforce.queue_members qm
                     WHERE qm.tenant_id = q.tenant_id AND qm.queue_id = q.id AND qm.is_active = true)::int AS assigned_agents
             FROM workforce.queues q
             WHERE q.is_active = true
             ORDER BY active_conversations DESC, q.name ASC
             LIMIT 30`,
          );
        const agents = await client.query(
            `SELECT DISTINCT ON (s.user_id)
                    s.user_id, u.full_name, s.presence_state, s.active_voice_count,
                    s.active_chat_count, s.active_email_count, s.used_capacity_score,
                    s.max_capacity_score, s.is_routable, s.captured_at
             FROM workforce.agent_capacity_snapshots s
             JOIN iam.users u ON u.id = s.user_id
             ORDER BY s.user_id, s.captured_at DESC
             LIMIT 30`,
          );
        return { queues: queues.rows, agents: agents.rows };
      },
    );
  }
}

@ApiTags('Analytics, WFM, Workforce & Training')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1')
export class AnalyticsController {
  constructor(@Inject(AnalyticsService) private readonly service: AnalyticsService) {}

  @Get('metrics/overview')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'Tablero ejecutivo BI (ejecutado con rol read-only omnicontact_analytics_user)' })
  overview(@CurrentUser() user: AuthUser) {
    return this.service.getOverview(user);
  }

  @Get('metrics/ai')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'KPIs de rendimiento IA separados de asesores humanos' })
  ai(@CurrentUser() user: AuthUser) {
    return this.service.getAiMetrics(user);
  }

  @Get('metrics/agents')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  @ApiOperation({ summary: 'KPIs de asesores humanos estratificados por complejidad' })
  agents(@CurrentUser() user: AuthUser) {
    return this.service.getAgentMetrics(user);
  }

  @Get('metrics/channels')
  @RequirePermissions(PERMISSIONS.METRICS_READ)
  channels(@CurrentUser() user: AuthUser) {
    return this.service.getOverview(user).then((r) => ({ items: r.byChannel }));
  }

  @Get('workforce/overview')
  @RequirePermissions(PERMISSIONS.CONVERSATION_MONITOR, PERMISSIONS.WFM_MANAGE)
  @ApiOperation({ summary: 'Colas activas y capacidad de agentes para Supervisor Console' })
  workforce(@CurrentUser() user: AuthUser) {
    return this.service.getWorkforceOverview(user);
  }
}

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
