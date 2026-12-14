import {Inject, Injectable, Module} from '@nestjs/common';
import {agentProfileSchema, searchPageSchema, agentMessageSchema, agentSessionPageSchema, agentSessionSchema, agentSessionSummarySchema,
  agentSessionUpdateSchema, idSchema, pageResultSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AgentProfiles, AgentSessions, featureModule as AgentModule} from '../ai-agents';
import {taskcupTool, type TaskcupTool} from './tools';

const session = z.object({sessionId: idSchema}).strict();
const change = session.extend({version: agentSessionUpdateSchema.options[0].shape.version});
const feedback = change.extend({text: agentMessageSchema.shape.text});
const access = {action: 'ai-agents.sessions', serviceAccountOnly: true} as const;
const read = {...access, group: 'read', idempotent: true} as const;
const write = {...access, group: 'write', idempotent: false, destructive: false, output: agentSessionSchema} as const;

@Injectable()
export class AgentTools {
  readonly tools: TaskcupTool[];

  constructor(@Inject(AgentSessions) sessions: AgentSessions, @Inject(AgentProfiles) profiles: AgentProfiles) {
    const browse = {action: 'ai-agents.browse', group: 'read', idempotent: true} as const;
    this.tools = [
      taskcupTool({...browse, name: 'listTaskcupProjectAgents',
        input: searchPageSchema.extend({projectId: idSchema}).strict(), output: pageResultSchema(agentProfileSchema),
        description: 'List available agents and their public instructions in a project.',
        run: (actor, {projectId, ...page}) => profiles.list(actor, projectId, page)}),
      taskcupTool({...browse, name: 'getTaskcupProjectAgent',
        input: z.object({projectId: idSchema, agentId: idSchema}).strict(), output: agentProfileSchema,
        description: 'Read an agent profile and its public instructions.',
        run: async (actor, {projectId, agentId}) => agentProfileSchema.parse(await profiles.studio(actor, projectId, agentId))}),
      taskcupTool({...read, name: 'listTaskcupAgentAssignments', input: agentSessionPageSchema,
        output: pageResultSchema(agentSessionSummarySchema),
        description: 'List active sessions assigned to the service account. Start with queued assignments and resume running work after reconnecting.',
        run: (actor, page) => sessions.list(actor, page, true)}),
      taskcupTool({...read, name: 'getTaskcupAgentSession', input: session, output: agentSessionSchema,
        description: 'Read the instructions, conversation and current version of an assigned session.',
        run: (actor, {sessionId}) => sessions.read(actor, sessionId)}),
      taskcupTool({...write, name: 'claimTaskcupAgentSession', input: change,
        description: 'Claim a queued assignment before processing it. Pass the current version to avoid concurrent claims.',
        run: (actor, {sessionId, version}) => sessions.update(actor, sessionId, {operation: 'claim', version})}),
      taskcupTool({...write, name: 'askTaskcupAgentSession', input: feedback,
        description: 'Pause a running assignment and ask the requester for information.',
        run: (actor, {sessionId, version, text}) => sessions.update(actor, sessionId, {operation: 'ask', version, text})}),
      taskcupTool({...write, name: 'completeTaskcupAgentSession', input: feedback,
        description: 'Finish a running assignment and return its result to the requester.',
        run: (actor, {sessionId, version, text}) => sessions.update(actor, sessionId, {operation: 'complete', version, text})}),
      taskcupTool({...write, name: 'failTaskcupAgentSession', input: feedback,
        description: 'Finish a running assignment with a brief failure explanation for the requester.',
        run: (actor, {sessionId, version, text}) => sessions.update(actor, sessionId, {operation: 'fail', version, text})}),
    ];
  }
}

@Module({imports: [AgentModule], providers: [AgentTools], exports: [AgentTools]})
export class AgentToolsModule {}
