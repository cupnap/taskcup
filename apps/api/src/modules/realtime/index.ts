import {readableIssueUpdate} from './issue-update';
import {visibleDevelopmentEvent} from './development-event';
import {commentIssueAudience} from '../../core/comment-audience';
import {readableAutomationRuns} from '../automation';
import {
  Inject,
  Injectable,
  Module,
  type OnApplicationBootstrap,
  type OnModuleDestroy,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { Server, type Socket } from 'socket.io';
import { type Server as HttpServer } from 'node:http';
import {
  reportSubscriptionSchema,
  subscriptionSchema,
  type Actor,
  type DeliveredEvent,
  type ProjectClientEvents,
  type ProjectServerEvents,
  type SubscriptionReply,
} from '@taskcup/shared';
import { AccessService, Database, EventBus, visibleIssues } from '../../core';
import {bulkIssueApprovalRequests, bulkIssueCreations, bulkRankUpdates, rankRebalances, bulkTaskEvents, visibleMoveSources, type BulkCompletion, type MovedFrom} from '../../core/issue-event-projection';
import {networkAllowed,invalidateNetworkPolicy} from '../../core/data-policy';
import {demoMode} from '../../core/demo-mode';
import {canUseSiteDuringMaintenance,readSiteMaintenance} from '../../core/site-maintenance';
import { canReadBoardEvent } from '../boards';
import {commentEventSnapshotSql, featureModule as IssuesModule, IssueReader, readableCommentEvent} from '../issues';
import { featureModule as ReportsModule, SavedReportFilterObservations } from '../report';
import {BulkTaskSockets} from './bulk';
import {demoSocketLimit, socketAdmission} from './admission';

type Client = Socket<ProjectClientEvents, ProjectServerEvents>;
type SocketActor = (socket: Client) => Promise<Actor | null>;
type ProjectNamespace = Server<ProjectClientEvents, ProjectServerEvents>['sockets'];
type WatchedReport = {
  projectId: string;
  reportId: string;
  observation: ReturnType<SavedReportFilterObservations['observe']>;
};
@Injectable()
class ProjectGateway implements OnApplicationBootstrap, OnModuleDestroy {
  private io?: Server<ProjectClientEvents, ProjectServerEvents>;
  private unsubscribe?: () => void;
  private sweep?: NodeJS.Timeout;
  private bulk?: BulkTaskSockets;
  private delivery = Promise.resolve();
  private readonly watchedReports = new Map<Client,WatchedReport>();
  constructor(
    @Inject(HttpAdapterHost) private readonly host: HttpAdapterHost,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(EventBus) private readonly bus: EventBus,
    @Inject(IssueReader) private readonly issues: IssueReader,
    @Inject(Database) private readonly db: Database,
    @Inject(SavedReportFilterObservations) private readonly reportFilters: SavedReportFilterObservations,
  ) {}
  onApplicationBootstrap() {
    const http = this.host.httpAdapter.getHttpServer() as HttpServer;
    const io = (this.io = new Server<ProjectClientEvents, ProjectServerEvents>(
      http,
      {serveClient:false,...socketAdmission(this.db,this.access,() => this.io?.engine.clientsCount ?? 0)},
    ));
    const bulk = this.bulk = new BulkTaskSockets(this.db.pool, async socket => {
      const actor = await this.current(socket);
      return actor && !actor.anonymous && await this.access.can(actor,'bulk.view') ? actor : null;
    });
    io.use((socket, next) => {
      void this.identity(socket)
        .then((actor) => {
          if (!actor || demoSocketLimit(actor.id,io.sockets.sockets.values())) {
            next(Error('UNAUTHENTICATED'));
            return;
          }
          socket.data.userId = actor.id;
          next();
        })
        .catch(() => next(Error('UNAUTHENTICATED')));
    });
    io.on('connection', (socket) => {
      if (!demoMode()) bulk.attach(socket);
      socket.on('user.subscribe', (reply) => {
        if (typeof reply !== 'function') return;
        void this.subscribeUser(socket).then(reply).catch(() => socket.disconnect(true));
      });
      socket.on('project.subscribe', (input, reply) => {
        if (typeof reply !== 'function') return;
        void this.subscribe(socket, input)
          .then(reply)
          .catch(() => socket.disconnect(true));
      });
      socket.on('report.subscribe', (input, reply) => {
        if (typeof reply !== 'function') return;
        void this.watchReport(socket, input).then(reply).catch(() => socket.disconnect(true));
      });
      socket.on('disconnect', () => this.watchedReports.delete(socket));
    });
    // PostgreSQL outbox broadcasts to every API replica. Each replica then
    // authorizes and delivers to its own Socket.IO rooms and connections.
    this.unsubscribe = this.bus.subscribe(
      (event) => {
        this.delivery = this.deliver(event);
        return this.delivery;
      },
      { mode: 'broadcast', name: 'websocket.projects' },
    );
    this.sweep = setInterval(() => {
      const sockets = [...io.sockets.sockets.values()];
      if (!sockets.length) return;
      void readSiteMaintenance(this.db.pool).then(maintenance => Promise.all(sockets.map(socket =>
        this.current(socket,maintenance).catch(() => socket.disconnect(true)),
      ))).catch(() => { for (const socket of sockets) socket.disconnect(true); });
    }, 15000);
    this.sweep.unref();
  }
  private async identity(socket: Client,maintenance?: boolean) {
    const {cookie,authorization}=socket.handshake.headers;
    if (authorization) return null;
    const actor = await (demoMode() || cookie?.split(';').some(part=>part.trim().startsWith('taskcup_session='))
      ? this.access.authenticate(cookie,false) : this.access.authenticateVisitor());
    if (actor && (maintenance ?? await readSiteMaintenance(this.db.pool)) &&
      !await canUseSiteDuringMaintenance(this.access,actor)) return null;
    return actor;
  }
  private async current(socket: Client,maintenance?: boolean) {
    if (!await networkAllowed(this.db.pool,socket.request)) { socket.disconnect(true); return null; }
    const actor = await this.identity(socket,maintenance);
    if (!actor) socket.disconnect(true);
    return actor;
  }
  private async subscribeUser(socket: Client): Promise<SubscriptionReply> {
    const actor = await this.current(socket);
    if (!actor || actor.anonymous) return {error: {code: 'UNAUTHENTICATED', message: 'Sign in required'}};
    await socket.join('user:' + actor.id);
    return {ok: true};
  }
  private async subscribe(
    socket: Client,
    input: unknown,
  ): Promise<SubscriptionReply> {
    const parsed = subscriptionSchema.safeParse(input);
    if (!parsed.success)
      return {
        error: { code: 'INVALID_INPUT', message: 'Invalid project ID' },
      };
    const actor = await this.current(socket);
    if (!actor)
      return {
        error: { code: 'UNAUTHENTICATED', message: 'Sign in required' },
      };
    if (!(await this.access.can(actor, 'project.view', parsed.data)))
      return { error: { code: 'NOT_FOUND', message: 'Project not found' } };
    await socket.join('project:' + parsed.data.projectId);
    return { ok: true };
  }

  private async watchReport(socket: Client, input: unknown): Promise<SubscriptionReply> {
    this.watchedReports.delete(socket);
    if (input === null) return {ok:true};
    const parsed = reportSubscriptionSchema.safeParse(input);
    if (!parsed.success) return {error:{code:'INVALID_INPUT', message:'Invalid report ID'}};
    const projectId = parsed.data.projectId.toLowerCase();
    const reportId = parsed.data.reportId.toLowerCase();
    const observation = this.current(socket).then(actor =>
      actor && !actor.anonymous ? this.reportFilters.observe(actor,projectId,reportId) : undefined);
    const watch = {projectId,reportId,observation};
    this.watchedReports.set(socket,watch);
    if (await observation) return {ok:true};
    if (this.watchedReports.get(socket) === watch) this.watchedReports.delete(socket);
    return {error:{code:'NOT_FOUND',message:'Report not found'}};
  }

  private async updateReportWatches(
    event: Extract<DeliveredEvent,{type:'query.filters.changed' | 'report.saved.changed'}>, resolveActor: SocketActor,
  ) {
    const reads = new Map<string,WatchedReport['observation']>();
    const watchers = [...this.watchedReports];
    const updates = await Promise.allSettled(watchers.map(async ([socket,watch]) => {
      if (event.type === 'report.saved.changed' && event.payload.reportId !== watch.reportId) return;
      const previous = await watch.observation;
      if (!previous || event.type === 'query.filters.changed' &&
          !previous.nested && !previous.direct.has(event.payload.filterId.toLowerCase())) return;
      const actor = await resolveActor(socket);
      if (!actor || this.watchedReports.get(socket) !== watch) return;
      const key = actor.id + '/' + watch.reportId;
      let observation = reads.get(key);
      if (!observation) {
        observation = this.reportFilters.observe(actor,watch.projectId,watch.reportId);
        reads.set(key,observation);
      }
      const current = await observation;
      if (this.watchedReports.get(socket) !== watch) return;
      if (current) watch.observation = observation;
      else this.watchedReports.delete(socket);
      // Only a change in what this user can already observe may invalidate their view.
      if (event.type === 'query.filters.changed' && current?.signature !== previous.signature)
        socket.emit('report.filters.changed',watch.reportId);
    }));
    for (const [index,result] of updates.entries()) {
      if (result.status === 'fulfilled') continue;
      const [socket,watch] = watchers[index]!;
      // The transport reconnects and revalidates this view independently.
      if (this.watchedReports.get(socket) === watch) socket.conn.close();
    }
  }

  private async deliver(event: DeliveredEvent): Promise<void> {
    if (event.type === 'policies.settings.changed') invalidateNetworkPolicy(this.db.pool,event.payload.version);
    if (event.type === 'access-requests.resolved' || event.type === 'import.completed') return;
    const namespace = this.io?.sockets;
    if (!namespace || event.type === 'worklog.recorded' || event.type==='worklog.restricted.changed') return;
    let maintenance: Promise<boolean> | undefined;
    const current = async (socket: Client) => this.current(socket,await (maintenance ??= readSiteMaintenance(this.db.pool)));
    if (event.type === 'site-export.maintenance.changed') {
      if (event.payload.enabled) await Promise.all([...namespace.sockets.values()].map(current));
      return;
    }
    if (event.type === 'query.filters.changed' || event.type === 'report.saved.changed') {
      await this.updateReportWatches(event,current);
      if (event.type === 'query.filters.changed') return;
    }
    // A domain or group policy can change the validity of many open sessions in one commit.
    if (event.type === 'sso.configuration.changed' || event.type==='policies.settings.changed' || event.type==='policies.guest.changed' ||
        event.type === 'permission-directory.changed' || event.type === 'permission-directory.membership.changed' ||
        event.type==='directory-sync.nesting.changed' || event.type==='directory-sync.group.changed' ||
        event.type==='directory-sync.user.changed' || event.type==='directory-sync.completed') {
      await Promise.all([...namespace.sockets.values()].map(async socket=>{
        if ((event.type==='policies.guest.changed' || event.type==='permission-directory.membership.changed') &&
            socket.data.userId!==event.payload.userId) return;
        const actor=await current(socket);
        if (!actor || event.type==='sso.configuration.changed') return;
        for (const room of socket.rooms) {
          if (!room.startsWith('project:')) continue;
          const projectId=room.slice('project:'.length);
          if (!await this.access.can(actor,'project.view',{projectId})) await socket.leave(room);
          socket.emit('project.event',{id:event.id,type:'permissions.changed',payload:{projectId}});
        }
      }));
      return;
    }
    if (event.type === 'session.revoked') {
      await Promise.all(
        [...namespace.sockets.values()]
          .filter((s) => s.data.userId === event.payload.userId)
          .map(current),
      );
      return;
    }
    if (event.type === 'notification.changed' || event.type === 'identity.preferences.changed') {
      const users = event.type === 'notification.changed' ? event.payload.userIds : [event.payload.userId];
      const subscribers = (await Promise.all(users.flatMap((userId) =>
        [...(namespace.adapter.rooms.get('user:' + userId) ?? [])].map(async (id) => {
          const socket = namespace.sockets.get(id);
          if (socket && (await current(socket))?.id === userId) return {socket,userId};
        }),
      ))).filter(subscriber=>subscriber!==undefined);
      const issueId = event.type==='notification.changed' ? event.payload.issueId : undefined;
      if (issueId && subscribers.length) {
        const {rows:[issue]} = await this.db.pool.query<{projectId:string;inactive:boolean}>(`
          SELECT project_id AS "projectId",deleted_at IS NOT NULL OR archived_at IS NOT NULL AS inactive
          FROM issues WHERE id=$1`,[issueId]);
        if (!issue) return;
        const recipients = [...new Set(subscribers.map(({userId})=>userId))];
        const {projectId,inactive} = issue;
        const allowed = new Set(await this.access.readersOfIssue(
          {issueId,projectId,inactive:inactive || undefined},recipients,this.db.pool,true));
        for (const {socket,userId} of subscribers) if (allowed.has(userId)) socket.emit(event.type);
      } else {
        for (const {socket} of subscribers) socket.emit(event.type);
      }
      return;
    }
    if (event.type === 'issue-config.catalogue.changed') {
      // The durable catalogue event invalidates affected rooms without sending
      // catalogue IDs, project lists, or usage information to room subscribers.
      await Promise.all((event.payload.projectIds ?? []).map(projectId =>
        this.deliverToProject(namespace, projectId, current, {
          id: event.id, type: 'issue-config.project.changed', payload: {projectId, actorId: event.payload.actorId},
        })));
      return;
    }
    if (event.type === 'workflow.shared.changed') {
      await Promise.all((event.payload.projectIds ?? []).map(projectId =>
        this.deliverToProject(namespace, projectId, current, {
          id: event.id, type: 'workflow.published', payload: {projectId, version: event.payload.version ?? 0},
        })));
      return;
    }
    if (event.type === 'site-export.project.imported') {
      const {projectId,version} = event.payload;
      await this.deliverToProject(namespace,projectId,current,{id:event.id,type:'workflow.published',payload:{projectId,version}});
      return;
    }
    if (event.type === 'issue.updated' && event.payload.movedFrom) {
      const {movedFrom,...payload} = event.payload;
      // The source scope only needs invalidation for a departed row. Never send
      // the stored source ACL snapshot in the destination's realtime event.
      await this.deliverToProject(namespace,movedFrom.projectId,current,{
        id:event.id,type:'permissions.changed',payload:{projectId:movedFrom.projectId},
      });
      return this.deliver({...event,payload});
    }
    if (event.type === 'issue-ops.bulk.created') {
      for (const projected of [...bulkIssueCreations(event), ...bulkIssueApprovalRequests(event)])
        await this.deliverToProject(namespace,projected.payload.projectId,current,projected);
      return;
    }
    if (event.type === 'rest.bulk.created') {
      for (const created of bulkIssueCreations(event))
        await this.deliverToProject(namespace,created.payload.projectId,current,created);
      return;
    }
    if (event.type === 'rest.rank.changed') {
      for (const item of [...bulkRankUpdates(event),...rankRebalances(event)])
        await this.deliverToProject(namespace,item.payload.projectId,current,item);
      return;
    }
    if (event.type === 'bulk.completed') {
      await this.deliverBulk(namespace,event,current);
      return;
    }
    if (event.type === 'customfields.values.changed' || event.type === 'issue.updated') {
      const {projectId, issueId} = event.payload;
      const prefix = 'customFields.';
      const candidates = event.type === 'customfields.values.changed' ? event.payload.fieldIds
        : event.payload.fields.filter((field) => field.startsWith(prefix)).map((field) => field.slice(prefix.length));
      if (candidates.length) {
        const {rows} = await this.db.pool.query<{id: string}>(
          `SELECT d.id FROM issues i CROSS JOIN customfield_definitions d
           WHERE i.id=$1 AND i.project_id=$2 AND d.id::text=ANY($3::text[]) AND customfield_visible(d,i.project_id,i.type_id)`,
          [issueId, projectId, candidates],
        );
        const allowed = new Set(rows.map(({id}) => id));
        if (event.type === 'customfields.values.changed') {
          const fieldIds = event.payload.fieldIds.filter((field) => allowed.has(field));
          if (fieldIds.length) await this.deliverToProject(namespace, projectId, current, {...event, payload: {...event.payload, fieldIds}});
        } else {
          const fields = event.payload.fields.filter((field) => !field.startsWith(prefix) || allowed.has(field.slice(prefix.length)));
          if (fields.length) await this.deliverToProject(namespace, projectId, current, {...event, payload: {...event.payload, fields}});
        }
        return;
      }
    }
    if (event.type === 'projects.migration.completed') {
      // Each room needs only its own invalidation. The other side of the move
      // can be private to a different set of project subscribers.
      await Promise.all([event.payload.projectId,event.payload.targetProjectId].map(projectId =>
        this.deliverToProject(namespace,projectId,current,{id:event.id,type:'permissions.changed',payload:{projectId}})));
      return;
    }
    if (event.type === 'issue-ops.bulk.archived') {
      const {projectId} = event.payload;
      await this.deliverToProject(namespace,projectId,current,{id:event.id,type:'permissions.changed',payload:{projectId}});
      return;
    }
    if ('projectId' in event.payload && typeof event.payload.projectId === 'string')
      await this.deliverToProject(namespace, event.payload.projectId, current, event);
  }

  private async deliverBulk(namespace: ProjectNamespace, event: BulkCompletion, resolveActor: SocketActor) {
    const projects = new Set(event.payload.projectIds.filter(id => namespace.adapter.rooms.has('project:' + id)));
    if (!projects.size) return;
    const current = new Map<string,Set<string>>();
    const previous = new Map<string,{issueId:string; movedFrom:MovedFrom}[]>();
    const permissionChanges = new Set<string>();
    for (const {event:projected} of await bulkTaskEvents(this.db.pool,event)) {
      const {payload} = projected;
      if (projected.type === 'permissions.changed') permissionChanges.add(projected.payload.projectId);
      if ('issueId' in payload && typeof payload.issueId === 'string' &&
          'projectId' in payload && typeof payload.projectId === 'string' && projects.has(payload.projectId)) {
        let issues = current.get(payload.projectId);
        if (!issues) current.set(payload.projectId,issues = new Set());
        issues.add(payload.issueId);
      }
      if (projected.type === 'issue.updated' && projected.payload.movedFrom) {
        const {issueId,movedFrom} = projected.payload;
        if (!projects.has(movedFrom.projectId)) continue;
        let entries = previous.get(movedFrom.projectId);
        if (!entries) previous.set(movedFrom.projectId,entries = []);
        entries.push({issueId,movedFrom});
      }
    }
    await Promise.all([...projects].map(projectId => {
      const invalidation = {id:event.id,type:'permissions.changed',payload:{projectId}} as const;
      // Preserve the project signal for readers who just lost access to an issue.
      if (permissionChanges.has(projectId)) return this.deliverToProject(namespace,projectId,resolveActor,invalidation);
      const ids = [...(current.get(projectId) ?? [])];
      const departures = previous.get(projectId) ?? [];
      return this.deliverToProject(namespace,projectId,resolveActor,invalidation,
        async actor => {
          if (ids.length) {
            const scope = visibleIssues(this.access,actor,true);
            const project = '$' + (scope.values.length + 1);
            const selected = '$' + (scope.values.length + 2);
            if ((await this.db.pool.query(
              `SELECT FROM (${scope.sql}) i WHERE i.project_id=${project} AND i.id=ANY(${selected}::uuid[]) LIMIT 1`,
              [...scope.values,projectId,ids],
            )).rowCount) return true;
          }
          if (!departures.length) return false;
          const values: unknown[] = [JSON.stringify(departures),projectId];
          const scope = visibleMoveSources(this.access,[actor],'$1::jsonb',value => '$' + values.push(value),'$2::uuid');
          return !!(await this.db.pool.query(`SELECT FROM (${scope}) departed LIMIT 1`,values)).rowCount;
        },
      );
    }));
  }

  private async deliverToProject(
    namespace: ProjectNamespace, projectId: string, current: SocketActor, event: DeliveredEvent, visible?: (actor: Actor) => Promise<boolean>,
  ) {
    const room = 'project:' + projectId;
    const members = namespace.adapter.rooms.get(room);
    if (!members) return;
    await Promise.all(
      [...members].map(async (id) => {
        const socket = namespace.sockets.get(id);
        if (!socket) return;
        const actor = await current(socket);
        if (!actor) return;
        if (!(await this.access.can(actor, 'project.view', { projectId }))) {
          // The subscriber already knows its room. Invalidate open views without disclosing the triggering entity.
          await socket.leave(room);
          socket.emit('project.event', {id:event.id, type:'permissions.changed', payload:{projectId}});
          return;
        }
        if (visible && !await visible(actor)) return;
        if (event.type==='devops.changed' || event.type==='vcs.lifecycle.changed') {
          const development = await visibleDevelopmentEvent(this.access,this.db,actor,projectId,event);
          if (development) socket.emit('project.event',development);
          return;
        }
        if (
          'issueId' in event.payload && typeof event.payload.issueId === 'string' &&
          !(await this.issues.canRead(actor, event.payload.issueId, projectId, event.type === 'issue.deleted',
            this.db.pool,event.type === 'issue.updated' && !!event.payload.archived))
        ) return;
        if (event.type.startsWith('sprint.') || event.type.startsWith('board.')) {
          if ('boardId' in event.payload) {
            if (!await canReadBoardEvent(this.access, actor, {...event.payload,boardId:event.payload.boardId,projectId:event.payload.projectId},
              this.db.pool, event.type === 'board.deleted')) return;
          } else if (!await this.access.can(actor, 'board.view', {projectId})) return;
        }
        if (event.type === 'report.saved.changed' && !await this.access.can(actor, 'report.view', {projectId}, undefined, 'read'))
          return;
        if ('commentId' in event.payload && 'issueId' in event.payload && event.payload.commentId && event.payload.issueId) {
          const {commentId,issueId,commentAccess} = event.payload;
          const next = 'commentNextAccess' in event.payload ? event.payload.commentNextAccess : undefined;
          const readable = await readableCommentEvent(this.db.pool,actor.id,issueId,commentId,commentAccess,event.type==='issue.comment.deleted',next);
          if (!readable) {
            if (event.type==='issue.comment.edited' && event.payload.visibilityChanged) {
              const {rows:[refresh]} = await this.db.pool.query<{allowed:boolean}>(`WITH ${commentIssueAudience('$3','$4')} SELECT
                ${commentEventSnapshotSql('$1::jsonb','keys')} OR ${commentEventSnapshotSql('$2::jsonb','keys')} AS allowed FROM comment_audience`,
              [commentAccess ? JSON.stringify(commentAccess) : null,next ? JSON.stringify(next) : null,actor.id,issueId]);
              if (refresh?.allowed) socket.emit('project.event',{id:event.id,type:'permissions.changed',payload:{projectId}});
            }
            return;
          }
          if (!actor.anonymous) {
            const payload = {...event.payload};
            delete payload.commentAccess;
            if ('commentNextAccess' in payload) delete payload.commentNextAccess;
            if ('visibilityChanged' in payload) delete payload.visibilityChanged;
            socket.emit('project.event',{...event,payload} as DeliveredEvent);
            return;
          }
        }
        if (event.type==='forms.template.changed') {
          if (await this.access.can(actor,'forms.manage',{projectId},undefined,'read')) socket.emit('project.event',event);
          return;
        }
        if (event.type==='forms.attached' || event.type==='forms.submitted' || event.type==='forms.reopened' || event.type==='forms.updated') {
          const {issueId,actorId,formId,templateId,status}=event.payload;
          if (await this.access.can(actor,'forms.read',{projectId,issueId},undefined,'read'))
            socket.emit('project.event',{id:event.id,type:event.type,payload:{projectId,issueId,actorId,formId,templateId,status}});
          return;
        }
        if (event.type === 'categories.changed' && !(await this.access.can(actor, 'categories.view', {projectId}))) return;
        if (event.type.startsWith('goals.') && !(await this.access.can(actor, 'goals.view', {projectId}))) return;
        if (actor.anonymous && event.type!=='issue.link.added' && event.type!=='issue.link.deleted') {
          // A visitor needs enough information to refresh the public view.
          // Membership, configuration and actor identifiers stay inside signed-in sessions.
          if (event.type==='issue.created' || event.type==='issue.deleted') {
            socket.emit('project.event',{id:event.id,type:event.type,payload:{projectId,issueId:event.payload.issueId}});
          } else if (event.type==='issue.updated') {
            const fields = event.payload.fields.filter(field=>!['components','category','goals'].includes(field));
            if (fields.length) socket.emit('project.event',{id:event.id,type:event.type,
              payload:{projectId,issueId:event.payload.issueId,fields}});
          } else {
            socket.emit('project.event',{id:event.id,type:'permissions.changed',payload:{projectId}});
          }
          return;
        }
        if (event.type.startsWith('automation.') && !await this.access.can(actor,'automation.manage',{projectId},undefined,'read')) return;
        if (event.type==='automation.run.finished' && !(await readableAutomationRuns(this.access,this.db.pool,actor,[event.payload.runId])).length) return;
        if (event.type === 'links.changed' && !event.payload.issueId && !await this.access.can(actor, 'links.pages.view', {projectId}, undefined, 'read')) return;
        if (event.type === 'components.changed' && !(await this.access.can(actor, 'components.view', {projectId}))) return;
        if (event.type === 'issue.updated') {
          const projected = await readableIssueUpdate(this.access, this.db.pool, actor, event);
          if (projected) socket.emit('project.event', projected);
          return;
        }
        if (event.type === 'issue.link.added' || event.type === 'issue.link.deleted') {
          const {issueId, relatedIssueIds} = event.payload;
          if (!relatedIssueIds?.length) return;
          const scope = visibleIssues(this.access, actor, event.type === 'issue.link.deleted');
          const peer = await this.db.pool.query(
            `SELECT FROM (${scope.sql}) visible WHERE id=ANY($${scope.values.length + 1}::uuid[]) LIMIT 1`,
            [...scope.values, relatedIssueIds],
          );
          if (peer.rowCount) socket.emit('project.event', {id: event.id, type: event.type, payload: {projectId, issueId}});
          return;
        }
        if ((event.type === 'customfields.context.changed' || event.type === 'customfields.configuration.changed' ||
          event.type === 'customfields.definition.changed') &&
          !await this.access.can(actor, 'customfields.manage', {projectId}, undefined, 'read')) return;
        if (event.type === 'issue-config.project.changed' &&
          !await this.access.can(actor, 'issue-config.project.manage', {projectId}, undefined, 'read')) {
          socket.emit('project.event', {id:event.id, type:event.type, payload:{projectId, actorId:event.payload.actorId}});
          return;
        }
        if (event.type === 'releases.changed' && event.payload.requestedApproverIds) {
          const {requestedApproverIds: _approvers, ...payload} = event.payload;
          socket.emit('project.event', {...event, payload});
          return;
        }
        if (event.type === 'board.deleted') {
          const {...payload} = event.payload;
          socket.emit('project.event', {...event, payload: {...payload, boardFilterId: null}});
          return;
        }
        socket.emit('project.event', event);
      }),
    );
  }

  async onModuleDestroy() {
    this.unsubscribe?.();
    clearInterval(this.sweep);
    await this.bulk?.close();
    await this.delivery.catch(() => undefined);
    await this.io?.close();
  }
}
@Module({ imports: [IssuesModule, ReportsModule], providers: [ProjectGateway] })
export class featureModule {}
