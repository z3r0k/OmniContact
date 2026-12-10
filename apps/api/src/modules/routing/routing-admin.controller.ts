import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Put, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { AuthUser, CurrentUser } from '../../auth/auth.types';
import { PERMISSIONS, RequirePermissions } from '../../auth/permissions';
import {
  approvePolicySchema, createQueueSchema, createSkillSchema, draftPolicySchema, memberSchema, reasonSchema, RoutingAdminService, simulateSchema,
  statusSchema, updateQueueSchema, updateSkillSchema, userSkillSchema,
} from './routing-admin.service';

function parse<T extends z.ZodTypeAny>(schema: T, body: unknown): z.infer<T> {
  const r = schema.safeParse(body ?? {});
  if (!r.success) throw new BadRequestException(r.error.issues.map((i) => `${i.path.join('.') || 'cuerpo'}: ${i.message}`).join('; '));
  return r.data;
}
const Uuid = (name: string) => Param(name, ParseUUIDPipe);
const { ROUTING_QUEUES_MANAGE: QUEUES, ROUTING_POLICIES_MANAGE: POLICIES, ROUTING_POLICIES_APPROVE: APPROVE } = PERMISSIONS;

/** F13-08 — Administración de colas, skills y políticas de enrutamiento. */
@ApiTags('Administración de colas, skills y políticas')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('api/v1/routing-admin')
export class RoutingAdminController {
  constructor(@Inject(RoutingAdminService) private readonly service: RoutingAdminService) {}

  @Get('queues')
  @RequirePermissions(QUEUES)
  listQueues(@CurrentUser() u: AuthUser) { return this.service.listQueues(u); }

  @Post('queues')
  @RequirePermissions(QUEUES)
  createQueue(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.service.createQueue(u, parse(createQueueSchema, b)); }

  @Put('queues/:id')
  @RequirePermissions(QUEUES)
  updateQueue(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.updateQueue(u, id, parse(updateQueueSchema, b)); }

  @Post('queues/:id/status')
  @HttpCode(200)
  @RequirePermissions(QUEUES)
  @ApiOperation({ summary: 'Activa o desactiva una cola (no se desactiva con conversaciones en espera)' })
  queueStatus(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.setQueueStatus(u, id, parse(statusSchema, b)); }

  @Get('queues/:id/members')
  @RequirePermissions(QUEUES)
  listMembers(@CurrentUser() u: AuthUser, @Uuid('id') id: string) { return this.service.listMembers(u, id); }

  @Put('queues/:id/members/:userId')
  @RequirePermissions(QUEUES)
  @ApiOperation({ summary: 'Agrega, cambia la capacidad por canal o retira (isActive=false) a un miembro de la cola' })
  setMember(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Uuid('userId') userId: string, @Body() b: unknown) {
    return this.service.setMember(u, id, userId, parse(memberSchema, b));
  }

  @Get('skills')
  @RequirePermissions(QUEUES, POLICIES, APPROVE)
  listSkills(@CurrentUser() u: AuthUser) { return this.service.listSkills(u); }

  @Post('skills')
  @RequirePermissions(QUEUES)
  createSkill(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.service.createSkill(u, parse(createSkillSchema, b)); }

  @Put('skills/:id')
  @RequirePermissions(QUEUES)
  updateSkill(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.updateSkill(u, id, parse(updateSkillSchema, b)); }

  @Post('skills/:id/status')
  @HttpCode(200)
  @RequirePermissions(QUEUES)
  skillStatus(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.setSkillStatus(u, id, parse(statusSchema, b)); }

  @Get('people')
  @RequirePermissions(QUEUES)
  listPeople(@CurrentUser() u: AuthUser) { return this.service.listPeople(u); }

  @Put('people/:userId/skills/:skillId')
  @RequirePermissions(QUEUES)
  @ApiOperation({ summary: 'Asigna o cambia una habilidad: nivel, certificación y vencimiento' })
  setUserSkill(@CurrentUser() u: AuthUser, @Uuid('userId') userId: string, @Uuid('skillId') skillId: string, @Body() b: unknown) {
    return this.service.setUserSkill(u, userId, skillId, parse(userSkillSchema, b));
  }

  @Delete('people/:userId/skills/:skillId')
  @RequirePermissions(QUEUES)
  removeUserSkill(@CurrentUser() u: AuthUser, @Uuid('userId') userId: string, @Uuid('skillId') skillId: string) { return this.service.removeUserSkill(u, userId, skillId); }

  @Get('policies')
  @RequirePermissions(POLICIES, APPROVE)
  listPolicies(@CurrentUser() u: AuthUser) { return this.service.listPolicies(u); }

  @Post('policies')
  @RequirePermissions(POLICIES)
  createDraft(@CurrentUser() u: AuthUser, @Body() b: unknown) { return this.service.createDraft(u, parse(draftPolicySchema, b)); }

  @Put('policies/:id')
  @RequirePermissions(POLICIES)
  updateDraft(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.updateDraft(u, id, parse(draftPolicySchema, b)); }

  @Post('policies/:id/simulate')
  @HttpCode(200)
  @RequirePermissions(POLICIES, APPROVE)
  @ApiOperation({ summary: 'Compara el borrador con la política en vigor sobre conversaciones reales, sin asignar nada' })
  simulate(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.simulate(u, id, parse(simulateSchema, b)); }

  @Post('policies/:id/approve')
  @HttpCode(200)
  @RequirePermissions(APPROVE)
  @ApiOperation({ summary: 'Pone en vigor un borrador simulado (persona distinta de quien lo creó)' })
  approve(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.approve(u, id, parse(approvePolicySchema, b)); }

  @Post('policies/:id/restore')
  @HttpCode(200)
  @RequirePermissions(APPROVE)
  @ApiOperation({ summary: 'Vuelve a una versión que ya estuvo en vigor, con motivo' })
  restore(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.restore(u, id, parse(reasonSchema, b)); }

  @Post('policies/:id/discard')
  @HttpCode(200)
  @RequirePermissions(POLICIES, APPROVE)
  discard(@CurrentUser() u: AuthUser, @Uuid('id') id: string, @Body() b: unknown) { return this.service.discard(u, id, parse(reasonSchema, b)); }
}
