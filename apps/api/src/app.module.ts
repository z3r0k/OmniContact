import { Controller, Get, Inject, Module } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthModule } from './auth/auth.module';
import { DatabaseModule } from './database/database.module';
import { DatabaseService } from './database/database.service';
import { AdminModule } from './modules/admin/admin.module';
import { AiModule } from './modules/ai/ai.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { CasesModule } from './modules/cases/cases.module';
import { ChannelsModule } from './modules/channels/channels.module';
import { ContactsModule } from './modules/contacts/contacts.module';
import { ConversationsModule } from './modules/conversations/conversations.module';
import { BreakGlassModule } from './modules/iam/break-glass.module';
import { IamModule } from './modules/iam/iam.module';
import { KnowledgeModule } from './modules/knowledge/knowledge.module';
import { AuditGovernanceModule } from './modules/audit/audit-governance.module';
import { SlaModule } from './modules/sla/sla.module';
import { MessagingAdminModule } from './modules/messaging/messaging-admin.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { QaModule } from './modules/qa/qa.module';
import { RoutingModule } from './modules/routing/routing.module';
import { AlertsModule } from './modules/alerts/alerts.module';
import { WfmModule } from './modules/wfm/wfm.module';
import { TrainingModule } from './modules/training/training.module';
import { SentimentModule } from './modules/sentiment/sentiment.module';
import { RealtimeModule } from './realtime/realtime.gateway';

@ApiTags('Health')
@Controller('api/v1/health')
export class HealthController {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  @Get()
  @ApiOperation({ summary: 'Verifica conectividad en vivo con PostgreSQL 18 y extensiones requeridas' })
  async health() {
    const dbInfo = await this.db.checkHealth();
    return {
      status: 'ok',
      service: 'omnicontact-api',
      version: '2.0.0',
      database: dbInfo,
      timestamp: new Date().toISOString(),
    };
  }
}

@Module({
  imports: [
    DatabaseModule,
    RealtimeModule,
    AuthModule,
    ConversationsModule,
    ContactsModule,
    CasesModule,
    KnowledgeModule,
    AiModule,
    QaModule,
    AnalyticsModule,
    AdminModule,
    IamModule,
    BreakGlassModule,
    RoutingModule,
    AlertsModule,
    SentimentModule,
    WfmModule,
    TrainingModule,
    ChannelsModule,
    NotificationsModule,
    MessagingAdminModule,
    AuditGovernanceModule,
    SlaModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
