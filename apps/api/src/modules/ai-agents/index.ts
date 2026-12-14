import {Controller, Delete, Get, Header, HttpCode, Inject, Module, Patch, Post, Req} from '@nestjs/common';
import {taskcupUnion,agentProfileDeleteSchema, agentProfileInputSchema, agentProfileSchema, agentProfileUpdateSchema, agentSessionInputSchema, agentSessionPageSchema,
  agentSessionSchema, agentSessionSummarySchema, agentSessionUpdateSchema, agentStudioSchema, idSchema, pageResultSchema,
  searchPageSchema} from '@taskcup/shared';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {featureModule as AiModule} from '../ai';
import {featureModule as IssuesModule} from '../issues';
import {featureModule as MailModule} from '../mail';
import {SecretsModule} from '../secrets';
import {AgentAutomation} from './automation';
import {AgentErasure} from './erasure';
import {AgentInvocations} from './invocations';
import {AgentNotices} from './notices';
import {AgentProfiles} from './profiles';
import {AgentRuntime} from './runtime';
import {SecretScanner} from './secret-scanner';
import {AgentSessions} from './sessions';

// Nobody waits for the checks of a request whose client has gone.
function disconnected({res}: ActorRequest) {
  const controller = new AbortController();
  if (res?.destroyed) controller.abort();
  res?.once('close', () => controller.abort());
  return controller.signal;
}

@Controller('projects/:projectId/agents')
class ProjectAgentsController {
  constructor(@Inject(AgentProfiles) private readonly profiles: AgentProfiles,
    @Inject(AgentSessions) private readonly sessions: AgentSessions) {}

  @Get() @Require('ai-agents.browse', 'projectId') @Header('Cache-Control', 'no-store') @ApiResponse(pageResultSchema(agentProfileSchema))
  list(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) project: unknown, @ApiQuery(searchPageSchema) query: unknown) {
    return this.profiles.list(req.actor, parse(idSchema, project), parse(searchPageSchema, query));
  }

  @Post() @Require('ai-agents.manage', 'projectId') @Header('Cache-Control', 'no-store') @ApiAdditionalResponse(429) @ApiResponse(agentStudioSchema)
  create(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) project: unknown, @ApiBody(agentProfileInputSchema) body: unknown) {
    return this.profiles.create(req.actor, parse(idSchema, project), parse(agentProfileInputSchema, body), disconnected(req));
  }

  @Get(':agentId') @UnscopedParams('agentId') @Require('ai-agents.browse', 'projectId')
  @Header('Cache-Control', 'no-store') @ApiResponse(taskcupUnion([agentStudioSchema, agentProfileSchema]))
  studio(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) project: unknown, @ApiParam('agentId', idSchema) id: unknown) {
    return this.profiles.studio(req.actor, parse(idSchema, project), parse(idSchema, id));
  }

  @Patch(':agentId') @UnscopedParams('agentId') @Require('ai-agents.manage', 'projectId')
  @Header('Cache-Control', 'no-store') @ApiAdditionalResponse(409, 429) @ApiResponse(agentStudioSchema)
  update(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) project: unknown, @ApiParam('agentId', idSchema) id: unknown,
    @ApiBody(agentProfileUpdateSchema) body: unknown) {
    return this.profiles.update(req.actor, parse(idSchema, project), parse(idSchema, id), parse(agentProfileUpdateSchema, body), disconnected(req));
  }

  @Delete(':agentId') @UnscopedParams('agentId') @Require('ai-agents.manage', 'projectId')
  @HttpCode(204) @ApiAdditionalResponse(409)
  remove(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) project: unknown, @ApiParam('agentId', idSchema) id: unknown,
    @ApiBody(agentProfileDeleteSchema) body: unknown) {
    return this.profiles.remove(req.actor, parse(idSchema, project), parse(idSchema, id), parse(agentProfileDeleteSchema, body).version);
  }

  @Post(':agentId/sessions') @UnscopedParams('agentId') @Require('ai-agents.start', 'projectId')
  @Header('Cache-Control', 'no-store') @ApiResponse(agentSessionSchema)
  start(@Req() req: ActorRequest, @ApiParam('projectId', idSchema) project: unknown, @ApiParam('agentId', idSchema) id: unknown,
    @ApiBody(agentSessionInputSchema) body: unknown) {
    return this.sessions.start(req.actor, parse(idSchema, project), parse(idSchema, id), parse(agentSessionInputSchema, body), disconnected(req));
  }
}

@Controller('ai/agent-sessions')
@Require('ai-agents.sessions')
class AgentSessionsController {
  constructor(@Inject(AgentSessions) private readonly sessions: AgentSessions) {}

  @Get() @Header('Cache-Control', 'no-store') @ApiResponse(pageResultSchema(agentSessionSummarySchema))
  list(@Req() req: ActorRequest, @ApiQuery(agentSessionPageSchema) query: unknown) {
    return this.sessions.list(req.actor, parse(agentSessionPageSchema, query), false, disconnected(req));
  }

  @Get('assigned') @Header('Cache-Control', 'no-store') @ApiAdditionalResponse(429) @ApiResponse(pageResultSchema(agentSessionSummarySchema))
  assigned(@Req() req: ActorRequest, @ApiQuery(agentSessionPageSchema) query: unknown) {
    return this.sessions.list(req.actor, parse(agentSessionPageSchema, query), true, disconnected(req));
  }

  @Get(':agentSessionId') @UnscopedParams('agentSessionId') @Header('Cache-Control', 'no-store') @ApiAdditionalResponse(429) @ApiResponse(agentSessionSchema)
  session(@Req() req: ActorRequest, @ApiParam('agentSessionId', idSchema) id: unknown) {
    return this.sessions.read(req.actor, parse(idSchema, id), disconnected(req));
  }

  @Patch(':agentSessionId') @UnscopedParams('agentSessionId') @Header('Cache-Control', 'no-store')
  @ApiResponse(agentSessionSchema) @ApiAdditionalResponse(409, 429)
  update(@Req() req: ActorRequest, @ApiParam('agentSessionId', idSchema) id: unknown, @ApiBody(agentSessionUpdateSchema) body: unknown) {
    return this.sessions.update(req.actor, parse(idSchema, id), parse(agentSessionUpdateSchema, body), disconnected(req));
  }
}

@Module({
  imports: [AiModule, IssuesModule, MailModule, SecretsModule],
  controllers: [ProjectAgentsController, AgentSessionsController],
  providers: [AgentProfiles, AgentSessions, AgentAutomation, AgentNotices,AgentRuntime,AgentInvocations,AgentErasure,SecretScanner],
  exports: [AgentProfiles, AgentSessions],
})
export class featureModule {}
export {AgentProfiles} from './profiles';
export {AgentSessions} from './sessions';
