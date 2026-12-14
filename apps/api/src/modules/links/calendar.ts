import {Inject, Injectable} from '@nestjs/common';
import type {Actor, LinksCalendarFeed} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, visibleIssues} from '../../core';
import {siteBaseUrl} from '../../core/site-settings';
import {positiveSetting} from '../../core/token-admission';
import {QueryExecution, readableFilterSharing} from '../query';

type Event = {id: string; title: string; start: string; end: string; key?: string; boardId?: string};
type ResolveReader = (client: PoolClient) => Promise<Actor>;

function dateParams(scope: readonly unknown[], feed: LinksCalendarFeed, limit: number) {
  const values = [...scope];
  const bind = (value: unknown) => '$' + values.push(value);
  return {values, project: bind(feed.projectId), past: bind(feed.pastDays), future: bind(feed.futureDays), maximum: bind(limit)};
}

function escapeText(value: string) {
  return value.replaceAll('\\', '\\\\').replaceAll('\r\n', '\n').replaceAll('\r', '\n')
    .replaceAll('\n', '\\n').replaceAll(',', '\\,').replaceAll(';', '\\;').replace(/[\p{Cc}]/gu, '');
}

// RFC 5545 lines are limited in octets. Fold between code points so UTF-8
// readers can unfold the calendar even when the title contains emoji or Cyrillic.
function fold(line: string) {
  if (Buffer.byteLength(line) <= 75) return line;
  let copied = '';
  let size = 0;
  for (const char of line) {
    const bytes = Buffer.byteLength(char);
    if (size + bytes > 75) {
      copied += '\r\n ';
      size = 1;
    }
    copied += char;
    size += bytes;
  }
  return copied;
}

function render(origin: URL, feed: LinksCalendarFeed, events: Event[]) {
  const stamp = new Date().toISOString().replace(/[-:]|\.\d{3}/g, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Taskcup//Calendar//EN', 'CALSCALE:GREGORIAN',
    'X-WR-CALNAME:' + escapeText(feed.name)];
  for (const event of events) {
    const target = event.key ? '/browse/' + encodeURIComponent(event.key) : '/boards/' + event.boardId;
    const url = new URL(target, origin);
    if (event.boardId) url.searchParams.set('sprint', event.id);
    lines.push('BEGIN:VEVENT', `UID:${event.key ? 'issue' : 'sprint'}-${event.id}@${origin.hostname}`, 'DTSTAMP:' + stamp,
      'DTSTART;VALUE=DATE:' + event.start, 'DTEND;VALUE=DATE:' + event.end,
      'SUMMARY:' + escapeText(event.key ? event.key + ' ' + event.title : event.title), 'URL:' + url.href, 'END:VEVENT');
  }
  return lines.map(fold).join('\r\n') + '\r\nEND:VCALENDAR\r\n';
}

const missing = () => new ApiError(404, 'NOT_FOUND', 'Resource not found');

@Injectable()
export class LinkedCalendar {
  constructor(
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(QueryExecution) private readonly queries: QueryExecution,
  ) {}

  async requireProject(client: Pick<PoolClient, 'query'>, actor: Actor, projectId: string) {
    if (!await this.access.can(actor, 'project.view', {projectId}, client, 'read')) throw missing();
    const {rowCount} = await client.query(`SELECT FROM projects WHERE id=$1
      AND id NOT IN (SELECT policy_blocked_projects('export'))
      AND id NOT IN (SELECT policy_blocked_projects('publicLinks'))`, [projectId]);
    if (!rowCount) throw missing();
  }

  private async issues(client: PoolClient, actor: Actor, feed: LinksCalendarFeed, limit: number) {
    const visible = visibleIssues(this.access, actor);
    const {values, project, past, future, maximum} = dateParams(visible.values, feed, limit);
    const {rows} = await client.query<Event>(`SELECT i.id, p.key||'-'||i.number AS key, i.title,
      to_char(i.due_date,'YYYYMMDD') AS start,to_char(i.due_date+1,'YYYYMMDD') AS "end"
      FROM (${visible.sql}) i JOIN projects p ON p.id=i.project_id
      WHERE i.project_id=${project} AND i.deleted_at IS NULL AND i.archived_at IS NULL
        AND i.due_date BETWEEN current_date-${past}::int AND current_date+${future}::int
      ORDER BY i.due_date,i.id LIMIT ${maximum}`, values);
    return rows;
  }

  private async sprints(client: PoolClient, actor: Actor, feed: LinksCalendarFeed, limit: number) {
    if (!await this.access.can(actor, 'board.view', {projectId: feed.projectId}, client, 'read')) return [];
    const sharing = readableFilterSharing(this.access, actor, 'f');
    const {values, project, past, future, maximum} = dateParams(sharing.values, feed, limit);
    const {rows} = await client.query<Event>(`SELECT s.id,s.board_id AS "boardId",s.name AS title,
      to_char(coalesce(s.start_date,s.end_date),'YYYYMMDD') AS start,
      to_char(coalesce(s.end_date,s.start_date)+1,'YYYYMMDD') AS "end"
      FROM board_sprints s JOIN boards b ON b.id=s.board_id AND b.project_id=s.project_id
      WHERE s.project_id=${project} AND s.deleted_at IS NULL AND b.kind='scrum'
        AND b.location_user_id IS NULL AND coalesce(b.location_project_id,b.project_id)=${project}
        AND (b.filter_id IS NULL OR EXISTS (SELECT FROM query_saved_filters f WHERE f.id=b.filter_id AND ${sharing.predicate}))
        AND coalesce(s.start_date,s.end_date)<=current_date+${future}::int
        AND coalesce(s.end_date,s.start_date)>=current_date-${past}::int
      ORDER BY coalesce(s.start_date,s.end_date),s.id LIMIT ${maximum}`, values);
    return rows;
  }

  async download(actor: Actor, feed: LinksCalendarFeed, reader: ResolveReader, signal: AbortSignal) {
    const cap = positiveSetting('LINKS_CALENDAR_MAX_EVENTS', 10_000);
    return this.queries.run(actor, async client => {
      const current = await reader(client);
      await this.requireProject(client, current, feed.projectId);
      const issues = await this.issues(client, current, feed, cap + 1);
      const remaining = cap - issues.length;
      if (remaining < 0) throw this.limit();
      const sprints = await this.sprints(client, current, feed, remaining + 1);
      if (sprints.length > remaining) throw this.limit();
      return render(new URL(await siteBaseUrl(client)), feed, [...issues, ...sprints]);
    }, 'export', signal);
  }

  private limit() {
    return new ApiError(422, 'CALENDAR_EVENT_LIMIT', 'Too many calendar events. Use a shorter date window');
  }
}
