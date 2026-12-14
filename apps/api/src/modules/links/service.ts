import {Inject, Injectable} from '@nestjs/common';
import type {Actor, ExternalLink, ExternalLinkCreate, ExternalLinkList, ExternalLinkUpdate, IssueRemoteLinkInput, IssueSummary} from '@taskcup/shared';
import {AccessService, ApiError, Database, type Transaction} from '../../core';
import {queryPage} from '../../core/pagination';
import {requireSiteFeature} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import {presentRemoteLinks} from '../issue-extras';
import {IssueReader, recordIssueChanges, registerIssueExtension, type IssueConnection} from '../issues';
import {queuePreviews, refreshPreviews, withPreviews, type Pending} from './preview-cache';
import {previewTarget} from './preview-target';

export type LinkScope = {projectId: string} | {issueKey: string};
type Owner = {projectId: string; issue?: IssueSummary};
type Operation = 'created' | 'updated' | 'deleted';
type LinkRow = Omit<ExternalLink, 'preview'> & {createdAt?: string; remote?: IssueRemoteLinkInput};

const issueColumns = `r.id,r.data->'object'->>'url' AS url,r.data->'object'->>'title' AS title,
  r.data->'object'->>'summary' AS summary,r.kind,r.display,r.version,r.created_at AS "createdAt",
  CASE WHEN r.global_id LIKE 'peer-site:%' THEN r.data END AS remote`;
const pageColumns = 'l.id,l.url,l.title,NULL::text AS summary,l.kind,l.display,l.version,l.created_at AS "createdAt"';
const issueRows = `SELECT ${issueColumns} FROM issue_remote_links r WHERE r.issue_id=$1`;
const pageRows = `SELECT ${pageColumns} FROM external_links l WHERE l.project_id=$1`;
const order = {keys: [{column: 'createdAt'}], id: {column: 'id'}} as const;
const issueLinkLimit = 100;
const missing = () => new ApiError(404, 'NOT_FOUND', 'Resource not found');
const stale = () => new ApiError(409, 'CONFLICT', 'This link has changed. Reload it and try again');

registerIssueExtension({key: 'externalLink', history: {labelKey: 'links.history'}});

const rows = (owner: Owner) => owner.issue ? issueRows : pageRows;
const ownerId = (owner: Owner) => owner.issue?.id ?? owner.projectId;
const view = ({createdAt: _createdAt, remote: _remote, ...link}: LinkRow & {preview: ExternalLink['preview']}): ExternalLink => link;

@Injectable()
export class ExternalLinks {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly issues: IssueReader,
  ) {}

  private async resolve(actor: Actor, scope: LinkScope, client: IssueConnection, write: boolean): Promise<Owner> {
    if ('issueKey' in scope) {
      const issue = await this.issues.find(actor, {key: scope.issueKey}, client, write);
      if (write) {
        await this.access.requireProject(actor, 'links.issue.manage', issue.projectId, client, issue.id, 'write');
        await this.access.requireProject(actor, 'link.manage', issue.projectId, client, issue.id, 'write');
      }
      return {projectId: issue.projectId, issue};
    }
    await this.access.requireProject(actor, write ? 'links.pages.manage' : 'links.pages.view',
      scope.projectId, client, undefined, write ? 'write' : 'read');
    return {projectId: scope.projectId};
  }

  private async read<T>(actor: Actor, scope: LinkScope, work: (tx: Transaction, owner: Owner) => Promise<{result: T; pending: Pending[]}>) {
    const {result, pending} = await this.db.transaction(async tx => {
      const {client} = tx;
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const owner = await this.resolve(actor, scope, client, false);
      return work(tx, owner);
    });
    refreshPreviews(this.db, pending);
    return result;
  }

  private write<T>(actor: Actor, scope: LinkScope, work: (tx: Transaction, owner: Owner) => Promise<T>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      const owner = await this.resolve(actor, scope, client, true);
      await requireLiveMutationToken(client, actor, owner.projectId);
      return work(tx, owner);
    });
  }

  list(actor: Actor, scope: LinkScope, page: ExternalLinkList) {
    return this.read(actor, scope, async (tx, owner) => {
      const {client} = tx;
      const values: unknown[] = [ownerId(owner)];
      const alias = owner.issue ? 'r' : 'l';
      const filter = page.kind === 'related' ? ` AND ${alias}.kind<>'design'` : page.kind ? ` AND ${alias}.kind=$` + values.push(page.kind) : '';
      const found = await queryPage<LinkRow>(this.db, {sql: rows(owner) + filter, values}, page, order, client);
      const {items, pending} = await withPreviews(client, found.items, () => owner.projectId);
      return {result: {...found, items: await this.present(tx, owner, items.map(view), items)}, pending};
    });
  }

  private async present(tx: Transaction, owner: Owner, links: ExternalLink[], rows: LinkRow[]) {
    const remote = rows.flatMap(({id,remote}) => remote ? [{...remote,id}] : []);
    if (!owner.issue || !remote.length) return links;
    const peers = await presentRemoteLinks(tx, owner.issue, remote);
    const byId = new Map(peers.map(({id,peer}) => [id,peer]));
    return links.map(link => ({...link, peer: byId.get(link.id)}));
  }

  async projectPages(actor: Actor, references: readonly {projectId: string; id: string}[], client: IssueConnection) {
    if (!references.length) return new Map<string, ExternalLink>();
    const visible = this.access.accessibleProjects(actor, 'links.pages.view', 'read');
    const {rows: found} = await client.query<LinkRow & {projectId: string}>(`
      SELECT ${pageColumns},l.project_id AS "projectId" FROM external_links l
      JOIN unnest($${visible.values.length + 1}::uuid[], $${visible.values.length + 2}::uuid[]) requested(project_id,id) USING (project_id,id)
      JOIN (${visible.sql}) allowed ON allowed.id=l.project_id`,
    [...visible.values, references.map(({projectId}) => projectId), references.map(({id}) => id)]);
    const {items, pending} = await withPreviews(client, found, page => page.projectId);
    refreshPreviews(this.db, pending);
    return new Map(items.map(({projectId, ...page}) => [projectId + '/' + page.id, view(page)]));
  }

  private async get(client: IssueConnection, owner: Owner, id: string, lock = false) {
    const alias = owner.issue ? 'r' : 'l';
    const {rows: [link]} = await client.query<LinkRow>(`${rows(owner)} AND ${alias}.id=$2${lock ? ' FOR UPDATE' : ''}`, [ownerId(owner), id]);
    if (!link) throw missing();
    return link;
  }

  detail(actor: Actor, scope: LinkScope, id: string) {
    return this.read(actor, scope, async (tx, owner) => {
      const {client} = tx;
      const {items: [link], pending} = await withPreviews(client, [await this.get(client, owner, id)], () => owner.projectId);
      return {result: (await this.present(tx, owner, [view(link!)], [link!]))[0]!, pending};
    });
  }

  private async record(tx: Transaction, actor: Actor, owner: Owner, link: LinkRow, operation: Operation, before?: LinkRow) {
    if (owner.issue) await recordIssueChanges(tx, owner.issue, actor.id, [{
      field: 'externalLink',
      before: before ? {operation, title: before.title} : null,
      after: {operation, title: link.title},
    }]);
    tx.publish({type: 'links.changed', payload: {
      actorId: actor.id, projectId: owner.projectId, issueId: owner.issue?.id, linkId: link.id, version: link.version, operation,
    }});
  }

  private async requestPreview(tx: Transaction, owner: Owner, link: LinkRow) {
    const target = previewTarget(link.url, link.display);
    if (target) await queuePreviews(tx.client, [{ownerId: owner.projectId, target}]);
  }

  private validateOwner(owner: Owner, input: ExternalLinkCreate) {
    if (!owner.issue && input.kind !== 'page') throw new ApiError(400, 'INVALID_INPUT', 'Choose the page link type');
  }

  private async insert(tx: Transaction, owner: Owner, input: ExternalLinkCreate) {
    if (!owner.issue) {
      const {rows: [link]} = await tx.client.query<LinkRow>(
        `INSERT INTO external_links AS l(project_id,url,title,kind,display) VALUES($1,$2,$3,$4,$5) RETURNING ${pageColumns}`,
        [owner.projectId, input.url, input.title, input.kind, input.display]);
      return link!;
    }
    const {rows: [usage]} = await tx.client.query<{count: number}>(
      'SELECT count(*)::int AS count FROM issue_remote_links WHERE issue_id=$1', [owner.issue.id]);
    if (usage!.count >= issueLinkLimit)
      throw new ApiError(409, 'ISSUE_REMOTE_LINK_LIMIT', 'An issue can have at most 100 remote links');
    // A web link is found by issuesWithRemoteLinksByGlobalId under its URL unless another link of the issue holds it.
    const {rows: [link]} = await tx.client.query<LinkRow>(
      `WITH candidate AS (
        SELECT CASE WHEN length($2::text)<=255 AND NOT EXISTS (
          SELECT FROM issue_remote_links WHERE issue_id=$1 AND global_id=$2::text) THEN $2::text END AS global_id
       )
       INSERT INTO issue_remote_links AS r(issue_id,global_id,data,kind,display)
       SELECT $1,global_id,jsonb_strip_nulls(jsonb_build_object('globalId',global_id,
         'object',jsonb_build_object('url',$2::text,'title',$3::text,'summary',$6::text))),$4,$5 FROM candidate
       RETURNING ${issueColumns}`,
      [owner.issue.id, input.url, input.title, input.kind, input.display, input.summary]);
    return link!;
  }

  create(actor: Actor, scope: LinkScope, input: ExternalLinkCreate) {
    return this.write(actor, scope, async (tx, owner) => {
      this.validateOwner(owner, input);
      await requireSiteFeature(tx.client, 'links');
      const link = await this.insert(tx, owner, input);
      await this.record(tx, actor, owner, link, 'created');
      await this.requestPreview(tx, owner, link);
      return view({...link, preview: null});
    });
  }

  private async replace(tx: Transaction, owner: Owner, current: LinkRow, input: ExternalLinkUpdate) {
    if (!owner.issue) {
      const {rows: [link]} = await tx.client.query<LinkRow>(
        `UPDATE external_links AS l SET url=$2,title=$3,kind=$4,display=$5,version=version+1 WHERE id=$1 RETURNING ${pageColumns}`,
        [current.id, input.url, input.title, input.kind, input.display]);
      return link!;
    }
    // Fields that only the remote link API sets (global ID, summary, icon, status) are kept.
    const {rows: [link]} = await tx.client.query<LinkRow>(
      `WITH candidate AS (
         SELECT CASE WHEN global_id IS DISTINCT FROM $6::text THEN global_id
           WHEN length($2::text)<=255 AND NOT EXISTS (
             SELECT FROM issue_remote_links o WHERE o.issue_id=r.issue_id AND o.global_id=$2::text AND o.id<>r.id)
           THEN $2::text END AS global_id FROM issue_remote_links r WHERE id=$1
       )
       UPDATE issue_remote_links AS r SET
         data=(r.data-'globalId') || jsonb_strip_nulls(jsonb_build_object('globalId',candidate.global_id)) ||
           jsonb_build_object('object', (r.data->'object') ||
             jsonb_build_object('url',$2::text,'title',$3::text) ||
             CASE WHEN $8::boolean THEN jsonb_build_object('summary',$7::text) ELSE '{}'::jsonb END),
         global_id=candidate.global_id, kind=$4,display=$5,version=r.version+1
       FROM candidate WHERE r.id=$1 RETURNING ${issueColumns}`,
      [current.id, input.url, input.title, input.kind, input.display, current.url, input.summary, input.summary !== undefined]);
    return link!;
  }

  update(actor: Actor, scope: LinkScope, id: string, input: ExternalLinkUpdate) {
    return this.write(actor, scope, async (tx, owner) => {
      this.validateOwner(owner, input);
      const current = await this.get(tx.client, owner, id, true);
      if (current.version !== input.version) throw stale();
      if (current.url === input.url && current.title === input.title && current.kind === input.kind && current.display === input.display &&
          (input.summary === undefined || input.summary === current.summary))
        return (await withPreviews(tx.client, [current], () => owner.projectId)).items.map(view)[0]!;
      await requireSiteFeature(tx.client, 'links');
      const link = await this.replace(tx, owner, current, input);
      await this.record(tx, actor, owner, link, 'updated', current);
      await this.requestPreview(tx, owner, link);
      return (await withPreviews(tx.client, [link], () => owner.projectId)).items.map(view)[0]!;
    });
  }

  remove(actor: Actor, scope: LinkScope, id: string, version: number) {
    return this.write(actor, scope, async (tx, owner) => {
      const current = await this.get(tx.client, owner, id, true);
      if (current.version !== version) throw stale();
      await tx.client.query(owner.issue ? 'DELETE FROM issue_remote_links WHERE id=$1' : 'DELETE FROM external_links WHERE id=$1', [id]);
      await this.record(tx, actor, owner, current, 'deleted');
      return {id};
    });
  }
}
