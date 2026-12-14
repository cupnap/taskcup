import {agentMessages} from './messages';
import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {idSchema, type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService} from '../../core';
import {MailNotices} from '../mail';

export const agentQuestionNotice = 'ai-agents.question';
type Connection = Pick<PoolClient, 'query'>;

@Injectable()
export class AgentNotices implements OnModuleInit, OnModuleDestroy {
  private unregister?: () => void;

  constructor(@Inject(AccessService) private readonly access: AccessService,
    @Inject(MailNotices) private readonly notices: MailNotices) {}

  onModuleInit() {
    this.unregister = this.notices.register(agentQuestionNotice, (actor, reference, client) => this.render(actor, reference, client));
  }

  onModuleDestroy() {
    this.unregister?.();
  }

  private async render(actor: Actor, reference: string, client: Connection) {
    const [id, rawVersion] = reference.split('/');
    const version = Number(rawVersion);
    if (!idSchema.safeParse(id).success || !Number.isInteger(version) || version < 1 || version > 2147483647) return;
    const {rows: [scope]} = await client.query<{projectId: string; issueId: string}>(`SELECT
      a.project_id AS "projectId",s.issue_id AS "issueId" FROM ai_agent_sessions s
      JOIN ai_agent_profiles a ON a.id=s.agent_id AND a.enabled AND a.version=s.agent_version
      JOIN issues i ON i.id=s.issue_id AND i.project_id=a.project_id AND i.deleted_at IS NULL AND i.archived_at IS NULL
      JOIN projects p ON p.id=i.project_id AND NOT p.archived
      WHERE s.id=$1 AND s.owner_id=$2 AND s.version=$3 AND s.state='waiting'`, [id, actor.id, version]);
    if (!scope || !await this.access.can(actor, 'issue.view', scope, client, 'read')) return;
    const {question:subject,followUp:text} = agentMessages(actor.language??'en');
    return {subject, text, html: '<p>' + text + '</p>'};
  }
}
