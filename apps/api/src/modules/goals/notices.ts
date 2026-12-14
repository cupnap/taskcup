import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {localizationText, type Actor} from '@taskcup/shared';
import {AccessService, Database, EventBus} from '../../core';
import {siteBaseUrl} from '../../core/site-settings';
import type {IssueConnection} from '../issues';
import {enqueueMailNotices, MailNotices} from '../mail';
import {canReadHomeProject} from './home-project-access';

const template = 'goals.status.published';
const homeTemplate = 'goals.home.status.published';
const follows = `CASE WHEN u.goal_id IS NULL THEN EXISTS (
  SELECT FROM goal_project_followers f WHERE f.project_id=u.project_id AND f.user_id=$2 AND f.following
) ELSE EXISTS (
  SELECT FROM goal_followers f WHERE f.goal_id=u.goal_id AND f.user_id=$2 AND f.following
) END`;

const escape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;');

export function statusMail(subject: string, entries: readonly {body: string; url: string}[], action: string) {
  return {
    subject,
    text: entries.map(({body,url}) => body + '\n' + url).join('\n\n'),
    html: entries.map(({body,url}) =>
      `<p style="white-space:pre-wrap">${escape(body)}</p><p><a href="${escape(url)}">${escape(action)}</a></p>`).join(''),
  };
}

@Injectable()
export class GoalNotices implements OnModuleInit, OnModuleDestroy {
  private readonly cleanup: (() => void)[] = [];

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(MailNotices) private readonly notices: MailNotices,
  ) {}

  onModuleInit() {
    this.cleanup.push(
      this.notices.register(template, (actor, id, client) => this.render(actor, id, client)),
      this.notices.register(homeTemplate, (actor,id,client) => this.renderHome(actor,id,client)),
      this.bus.subscribe(async (event, signal) => {
        if (event.type === homeTemplate) {
          const {homeProjectId,updateId,actorId} = event.payload;
          await this.db.transaction(async ({client}) => {
            const {rows} = await client.query<{user_id: string}>(`SELECT user_id FROM goal_home_project_followers
              WHERE home_project_id=$1 AND user_id<>$2 AND following`, [homeProjectId,actorId]);
            await enqueueMailNotices(client,homeTemplate,updateId,rows.map(row => row.user_id));
            signal?.throwIfAborted();
          });
          return;
        }
        if (event.type !== template) return;
        const {updateId, projectId, actorId, goalId} = event.payload;
        await this.db.transaction(async ({client}) => {
          const {rows} = await client.query<{user_id: string}>(goalId
            ? 'SELECT user_id FROM goal_followers WHERE goal_id=$1 AND user_id<>$2 AND following'
            : 'SELECT user_id FROM goal_project_followers WHERE project_id=$1 AND user_id<>$2 AND following',
          [goalId ?? projectId, actorId]);
          await enqueueMailNotices(client, template, updateId, rows.map(row => row.user_id));
          signal?.throwIfAborted();
        });
      }, {name: 'goals.notices', mode: 'durable'}),
    );
  }

  onModuleDestroy() {
    for (const cleanup of this.cleanup.splice(0)) cleanup();
  }

  private async render(actor: Actor, id: string, client: IssueConnection) {
    const {rows: [update]} = await client.query<{project_id: string; goal_id: string | null; body: string}>(
      `SELECT u.project_id,u.goal_id,u.body FROM goal_status_updates u WHERE u.id=$1 AND ${follows}`, [id, actor.id],
    );
    if (!update || !await this.access.can(actor, 'goals.view', {projectId: update.project_id}, client, 'read') ||
      !await this.access.can(actor, 'project.view', {projectId: update.project_id}, client, 'read')) return;
    const language = actor.language ?? 'en';
    const subject = localizationText(language, 'goals.newUpdate')!;
    const route = '/projects/' + update.project_id + (update.goal_id ? '/goals/' + update.goal_id : '/status-updates');
    const url = await siteBaseUrl(client) + route + '#status-update-' + id;
    return statusMail(subject, [{body: update.body, url}], localizationText(language, 'goals.openUpdate')!);
  }

  private async renderHome(actor: Actor, id: string, client: IssueConnection) {
    const {rows:[update]} = await client.query<{projectId: string; body: string}>(`
      SELECT u.home_project_id AS "projectId",u.body FROM goal_home_project_updates u
      JOIN goal_home_project_followers f ON f.home_project_id=u.home_project_id
      WHERE u.id=$1 AND f.user_id=$2 AND f.following`, [id,actor.id]);
    if (!update || !await canReadHomeProject(client,actor,update.projectId)) return;
    const language = actor.language ?? 'en';
    const subject = localizationText(language, 'goals.newUpdate')!;
    const url = await siteBaseUrl(client) + '/status-updates/home-projects/' + update.projectId + '#status-update-' + id;
    return statusMail(subject,[{body:update.body,url}],localizationText(language, 'goals.openUpdate')!);
  }
}
