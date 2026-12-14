import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {idSchema} from '@taskcup/shared';
import {z} from 'zod';
import {Database, parse} from '../../core';
import {registerAutomationAction,registerAutomationDeferredResult} from '../automation';
import {AgentSessions} from './sessions';

const assignmentSchema = z.object({
  agentId: idSchema,
  prompt: z.string().trim().min(1).max(4000).regex(/^[^\0\p{Cs}]*$/u)
    .refine(value => !value.includes('{{'), 'Agent prompts must use plain text without template expressions'),
}).strict();

@Injectable()
export class AgentAutomation implements OnModuleInit, OnModuleDestroy {
  private unregister?: () => void;
  private unregisterResult?: () => void;

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AgentSessions) private readonly sessions: AgentSessions,
  ) {}

  onModuleInit() {
    this.unregister = registerAutomationAction('ai-agents.assign', async (context, config) => {
      const {agentId, prompt} = parse(assignmentSchema, config);
      const {builtIn,session}=await this.sessions.startFromAutomation(context, agentId, prompt);
      if (builtIn) return {sessionId:session.id};
    }, config => { parse(assignmentSchema, config); }, this.db);
    this.unregisterResult=registerAutomationDeferredResult(this.db,(tx,runId,sessionId,owner)=>
      this.sessions.automationResponse(tx.client,runId,sessionId,owner));
  }

  onModuleDestroy() {
    this.unregister?.();
    this.unregisterResult?.();
  }
}
