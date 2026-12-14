import {withWorkerSavepoint} from '../../core/issue-transfer';
import {agentMessages} from './messages';
import {Inject,Injectable,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import type {DomainEvent} from '@taskcup/shared';
import {ApiError,Database} from '../../core';
import {appendAudit} from '../../core/audit';
import {registerIssueCollaboration} from '../issues';
import {AgentSessions} from './sessions';

@Injectable()
export class AgentInvocations implements OnModuleInit,OnModuleDestroy {
  private unregister?:()=>void;
  constructor(@Inject(Database) private readonly db:Database,@Inject(AgentSessions) private readonly sessions:AgentSessions) {}

  onModuleInit() {
    this.unregister=registerIssueCollaboration(this.db,async(tx,actor,{projectId,issueId},source)=>{
      if (actor.token?.serviceAccount || actor.token?.pluginInstallationId || (!actor.sessionId && !actor.token)) return;
      const candidates=source.kind==='assignment'?[source.accountId]:source.accountIds;
      const {rows}=await tx.client.query<{id:string}>(`SELECT id FROM ai_agent_profiles
        WHERE project_id=$1 AND account_id=ANY($2::uuid[]) AND deleted_at IS NULL
        AND enabled AND execution='builtIn' ORDER BY id LIMIT 3`,
      [projectId,candidates]);
      for (const {id} of rows) {
        const prompt=source.kind==='mention'?source.text.slice(0,12000).trim().replace(/[\uD800-\uDBFF]$/u,''):
          agentMessages(actor.language).assignment;
        if (!prompt) continue;
        const pending:DomainEvent[]=[];
        await withWorkerSavepoint(tx.client,async()=>{
          const session=await this.sessions.startFromIssue({...tx,publish:event=>pending.push(event)},actor,projectId,id,{issueId,prompt},
            source.kind==='mention'?{kind:source.public?'mention':'privateMention',commentId:source.commentId}:{kind:'assignment'});
          if (session) await appendAudit(tx.client,session,{
            action:'ai-agents.start',actorId:actor.id,via:actor.token?'token':'session',credentialId:actor.token?.id??null,
            oauthClientId:actor.token?.oauthClientId,projectId,objectId:session.id,ip:null,userAgent:'other',
            details:{method:source.kind==='mention'?'POST':'PATCH',route:'issue.'+source.kind},
          });
        },error=>{
          if (!(error instanceof ApiError) || error.getStatus()>=500) throw error;
          pending.length=0;
        });
        for (const event of pending) tx.publish(event);
      }
    });
  }

  onModuleDestroy() { this.unregister?.(); }
}
