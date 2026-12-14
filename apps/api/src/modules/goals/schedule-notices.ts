import {Inject, Injectable, type OnModuleDestroy, type OnModuleInit} from '@nestjs/common';
import {localizationText, type Actor} from '@taskcup/shared';
import {AccessService} from '../../core';
import {siteBaseUrl} from '../../core/site-settings';
import type {IssueConnection} from '../issues';
import {MailNotices} from '../mail';
import {canReadHomeProject} from './home-project-access';
import {statusMail} from './notices';
import {scheduleKinds, type ScheduleKind, type ScheduleSource} from './schedule';

type Notice = {projectId: string; source: ScheduleSource; startsAt: Date; endsAt: Date};
type Entry = {id: string; goalId?: string; body: string};
const activeGoal = "g.archived_at IS NULL AND g.status NOT IN ('achieved','dropped','paused')";

@Injectable()
export class GoalScheduleNotices implements OnModuleInit, OnModuleDestroy {
  private readonly cleanup: (() => void)[] = [];

  constructor(@Inject(AccessService) private readonly access: AccessService, @Inject(MailNotices) private readonly notices: MailNotices) {}

  onModuleInit() {
    for (const kind of scheduleKinds)
      this.cleanup.push(this.notices.register('goals.schedule.' + kind, (actor,id,client) => this.render(actor,id,client,kind)));
  }

  onModuleDestroy() {
    for (const cleanup of this.cleanup.splice(0)) cleanup();
  }

  private async render(actor: Actor, id: string, client: IssueConnection, kind: ScheduleKind) {
    const {rows:[notice]} = await client.query<Notice>(`SELECT source,project_id AS "projectId",starts_at AS "startsAt",ends_at AS "endsAt"
      FROM goal_schedule_notices WHERE id=$1 AND user_id=$2 AND kind=$3 AND
        EXISTS (SELECT FROM goal_schedule_settings WHERE singleton AND enabled)`, [id,actor.id,kind]);
    if (!notice) return;
    const {source,projectId} = notice;
    if (source === 'home' ? !(await canReadHomeProject(client,actor,projectId))
      : !await this.access.can(actor,'project.view',{projectId},client,'read') ||
        !await this.access.can(actor,'goals.view',{projectId},client,'read')) return;
    const digest = kind.endsWith('digest');
    const goal = kind.startsWith('goal-');
    const entries = digest ? await this.digest(client,actor,notice,goal) : await this.reminders(client,actor,notice,goal);
    if (!entries.length) return;
    const base = await siteBaseUrl(client);
    const language = actor.language ?? 'en';
    const subject = localizationText(language, digest ? 'goals.updateDigest' : 'goals.updateReminder')!;
    const action = localizationText(language, digest ? 'goals.openUpdate' : 'goals.postUpdate')!;
    return statusMail(subject, entries.map(entry => ({
      body: entry.body,
      url: base + (source === 'home' ? '/status-updates/home-projects/' + projectId
        : '/projects/' + projectId + (entry.goalId ? '/goals/' + entry.goalId : '/status-updates'))
        + (digest ? '#status-update-' + entry.id : ''),
    })), action);
  }

  private async digest(client: IssueConnection, actor: Actor, notice: Notice, goal: boolean) {
    const values = [notice.projectId,actor.id,notice.startsAt,notice.endsAt];
    if (notice.source === 'home') return (await client.query<Entry>(`
      SELECT u.id,u.body FROM goal_home_projects p JOIN goal_home_project_followers f ON f.home_project_id=p.id
      JOIN goal_home_project_updates u ON u.home_project_id=p.id
      WHERE p.id=$1 AND p.archived_at IS NULL AND f.user_id=$2 AND f.following AND u.created_at>=$3 AND u.created_at<$4
      ORDER BY u.created_at DESC,u.id DESC LIMIT 12`,values)).rows;
    if (!goal) return (await client.query<Entry>(`
      SELECT u.id,u.body FROM projects p JOIN goal_project_followers f ON f.project_id=p.id
      JOIN goal_status_updates u ON u.project_id=p.id AND u.goal_id IS NULL
      WHERE p.id=$1 AND NOT p.archived AND f.user_id=$2 AND f.following AND u.created_at>=$3 AND u.created_at<$4
      ORDER BY u.created_at DESC,u.id DESC LIMIT 12`,values)).rows;
    return (await client.query<Entry>(`
      SELECT u.id,g.id AS "goalId",u.body FROM goal_followers f JOIN project_goals g ON g.id=f.goal_id
      JOIN projects p ON p.id=g.project_id AND NOT p.archived
      CROSS JOIN LATERAL (
        SELECT id,body,created_at FROM goal_status_updates WHERE project_id=g.project_id AND goal_id=g.id
          AND created_at>=$3 AND created_at<$4 ORDER BY created_at DESC,id DESC LIMIT 12
      ) u
      WHERE g.project_id=$1 AND g.archived_at IS NULL AND f.user_id=$2 AND f.following
      ORDER BY u.created_at DESC,u.id DESC LIMIT 12`,values)).rows;
  }

  private async reminders(client: IssueConnection, actor: Actor, notice: Notice, goal: boolean) {
    const values = [notice.projectId,actor.id,notice.startsAt];
    if (notice.source === 'home') return (await client.query<Entry>(`
      SELECT p.id,p.name AS body FROM goal_home_projects p
      WHERE p.id=$1 AND p.owner_id=$2 AND p.archived_at IS NULL AND p.status NOT IN ('achieved','dropped','paused')
        AND NOT EXISTS (SELECT FROM goal_home_project_updates u WHERE u.home_project_id=p.id AND u.created_at>=$3)`,values)).rows;
    if (!goal) return (await client.query<Entry>(`
      SELECT p.id,p.name AS body FROM projects p WHERE p.id=$1 AND p.lead_id=$2 AND NOT p.archived
        AND NOT EXISTS (SELECT FROM goal_status_updates u WHERE u.project_id=p.id AND u.goal_id IS NULL AND u.created_at>=$3)`,values)).rows;
    return (await client.query<Entry>(`
      SELECT g.id,g.id AS "goalId",g.name AS body FROM project_goals g JOIN projects p ON p.id=g.project_id AND NOT p.archived
      WHERE g.project_id=$1 AND g.owner_id=$2 AND ${activeGoal}
        AND NOT EXISTS (SELECT FROM goal_status_updates u WHERE u.project_id=g.project_id AND u.goal_id=g.id AND u.created_at>=$3)
      ORDER BY g.name,g.id LIMIT 12`,values)).rows;
  }
}
