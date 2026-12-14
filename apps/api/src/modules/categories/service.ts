import {Inject, Injectable} from '@nestjs/common';
import type {Actor, CategoryInput, CategoryOption, CategoryPatch, CategoryTransfer, IssueCategory} from '@taskcup/shared';
import {AccessService, ApiError, Database, resourceNotFound, wakeWorkOnCommit, type Transaction} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import type {IssueConnection} from '../issues';
import {retiringCategory, staleCategory} from './storage';

const categoryFields = 'id,name,color,version,retiring';
const jobFields = 'id,source_id AS "categoryId",state';
type CategoryRow = Omit<IssueCategory, 'issueCount'>;
type JobRow = Omit<CategoryTransfer, 'remaining'>;
type Page = {limit: number; cursor?: string; q?: string};
const busy = () => new ApiError(409, 'CATEGORY_TRANSFER_BUSY', 'Finish the current category removal first');

@Injectable()
export class CategoryCatalogue {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async counts(actor: Actor, projectId: string, ids: string[], client: IssueConnection) {
    if (!ids.length) return new Map<string, number>();
    const visibility = this.access.visibleIssueLinks(actor, projectId);
    const links = `FROM issue_categories WHERE category_id=ANY($${visibility.values.length + 1}::uuid[])`;
    const project = '$' + (visibility.values.length + 2);
    const {rows} = await client.query<{id: string; n: number}>(
      `SELECT category_id AS id,count(*)::int AS n ${links}
       AND (${visibility.predicate('issue_id', 'SELECT issue_id ' + links)})
       AND issue_id NOT IN (SELECT i.id FROM issues i
         WHERE i.project_id=${project} AND i.archived_at IS NOT NULL AND i.deleted_at IS NULL)
       GROUP BY category_id`,
      [...visibility.values, ids, projectId],
    );
    return new Map(rows.map(({id, n}) => [id, n]));
  }

  private async row(projectId: string, id: string, client: IssueConnection, lock = false) {
    const {rows: [item]} = await client.query<CategoryRow>(
      `SELECT ${categoryFields} FROM project_issue_categories WHERE project_id=$1 AND id=$2${lock ? ' FOR NO KEY UPDATE' : ''}`, [projectId, id],
    );
    if (!item) throw resourceNotFound();
    return item;
  }

  async get(actor: Actor, projectId: string, id: string) {
    const item = await this.row(projectId, id, this.db.pool);
    return {...item, issueCount: (await this.counts(actor, projectId, [id], this.db.pool)).get(id) ?? 0};
  }

  private source(projectId: string, q?: string) {
    return {
      sql: 'FROM project_issue_categories WHERE project_id=$1' + (q ? ' AND strpos(lower(name),lower($2))>0' : ''),
      values: q ? [projectId, q] : [projectId],
    };
  }

  async list(actor: Actor, projectId: string, page: Page) {
    const {sql, values} = this.source(projectId, page.q);
    const result = await queryPage<CategoryRow>(this.db, {sql: `SELECT ${categoryFields} ${sql}`, values}, page, byName);
    const counts = await this.counts(actor, projectId, result.items.map(({id}) => id), this.db.pool);
    return {...result, items: result.items.map(item => ({...item, issueCount: counts.get(item.id) ?? 0}))};
  }

  options(projectId: string, page: Page) {
    const {sql, values} = this.source(projectId, page.q);
    return queryPage<CategoryOption>(this.db, {sql: `SELECT id,name,color ${sql} AND NOT retiring`, values}, page, byName);
  }

  private mutate<T>(actor: Actor, projectId: string, work: (tx: Transaction) => Promise<T>) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client, 'shared');
      await this.access.requireProject(actor, 'categories.manage', projectId, tx.client);
      await requireLiveMutationToken(tx.client, actor, projectId);
      return work(tx);
    }).catch((error: unknown) => {
      if (error && typeof error === 'object' && 'constraint' in error) {
        if (error.constraint === 'project_issue_categories_name')
          throw new ApiError(409, 'CATEGORY_NAME_TAKEN', 'This project already has a category with that name');
        if (error.constraint === 'category_transfers_projects') throw busy();
      }
      throw error;
    });
  }

  create(actor: Actor, projectId: string, input: CategoryInput) {
    return this.mutate(actor, projectId, async tx => {
      const {rows: [row]} = await tx.client.query<CategoryRow>(
        `INSERT INTO project_issue_categories(project_id,name,color) VALUES($1,$2,$3) RETURNING ${categoryFields}`,
        [projectId, input.name, input.color],
      );
      tx.publish({type: 'categories.changed', payload: {
        actorId: actor.id, projectId, categoryId: row!.id, operation: 'created',
      }});
      return {...row!, issueCount: 0};
    });
  }

  private async editable(client: IssueConnection, projectId: string, id: string, version: number) {
    const current = await this.row(projectId, id, client, true);
    if (current.retiring) throw retiringCategory();
    if (current.version !== version) throw staleCategory();
    return current;
  }

  update(actor: Actor, projectId: string, id: string, patch: CategoryPatch) {
    return this.mutate(actor, projectId, async tx => {
      const current = await this.editable(tx.client, projectId, id, patch.version);
      const {rows: [row]} = await tx.client.query<CategoryRow>(
        `UPDATE project_issue_categories SET name=$3,color=$4,version=version+1 WHERE project_id=$1 AND id=$2
         RETURNING ${categoryFields}`, [projectId, id, patch.name ?? current.name, patch.color ?? current.color],
      );
      tx.publish({type: 'categories.changed', payload: {actorId: actor.id, projectId, categoryId: id, operation: 'updated'}});
      return {...row!, issueCount: (await this.counts(actor, projectId, [id], tx.client)).get(id) ?? 0};
    });
  }

  retire(actor: Actor, projectId: string, id: string, version: number) {
    return this.mutate(actor, projectId, async tx => {
      const {client} = tx;
      await this.editable(client, projectId, id, version);
      await client.query('UPDATE project_issue_categories SET retiring=true,version=version+1 WHERE id=$1', [id]);
      const event = {type: 'categories.changed', payload: {actorId: actor.id, projectId, categoryId: id, operation: 'retired'}};
      const {rows: [job]} = await client.query<JobRow>(
        `INSERT INTO category_transfers(project_id,actor_id,source_id,moves,event,total)
         SELECT $1,$2,$3,$4,$5,count(*)::int FROM issue_categories WHERE category_id=$3 RETURNING ${jobFields}`,
        [projectId, actor.id, id, JSON.stringify([{projectId, sourceId: id}]), event],
      );
      wakeWorkOnCommit(client, 'category_transfers');
      return {...job!, remaining: (await this.counts(actor, projectId, [id], client)).get(id) ?? 0};
    });
  }

  async progress(actor: Actor, projectId: string, id: string, client: IssueConnection = this.db.pool) {
    const {rows: [job]} = await client.query<JobRow>(
      `SELECT ${jobFields} FROM category_transfers WHERE project_id=$1 AND id=$2`, [projectId, id],
    );
    if (!job) throw resourceNotFound();
    return {...job, remaining: job.state === 'completed' ? 0 :
      (await this.counts(actor, projectId, [job.categoryId], client)).get(job.categoryId) ?? 0};
  }

  async activeTransfer(actor: Actor, projectId: string) {
    const {rows: [job]} = await this.db.pool.query<JobRow>(
      `SELECT ${jobFields} FROM category_transfers WHERE project_id=$1 AND state<>'completed'`, [projectId],
    );
    if (!job) return null;
    return {...job, remaining: (await this.counts(actor, projectId, [job.categoryId], this.db.pool)).get(job.categoryId) ?? 0};
  }

  retry(actor: Actor, projectId: string, id: string) {
    return this.mutate(actor, projectId, async ({client}) => {
      const result = await client.query(
        `UPDATE category_transfers SET state='queued',attempts=0,ready_at=clock_timestamp(),error_code=NULL
         WHERE project_id=$1 AND id=$2 AND state='failed'`, [projectId, id],
      );
      const job = await this.progress(actor, projectId, id, client);
      if (!result.rowCount)
        throw new ApiError(409, 'CATEGORY_TRANSFER_NOT_FAILED', 'Only failed category removals can be retried');
      wakeWorkOnCommit(client, 'category_transfers');
      return job;
    });
  }
}
