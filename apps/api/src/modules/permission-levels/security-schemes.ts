import {randomUUID} from 'node:crypto';
import {Inject, Injectable} from '@nestjs/common';
import type {
  Actor, IssueSecurityAssociation, IssueSecurityImpact, IssueSecurityMigration, IssueSecurityScheme,
  IssueSecuritySchemeLevel, Page,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {byName, queryPage} from '../../core/pagination';
import {validatePrincipals} from '../../core/permission-principals';
import {requireLiveMutationToken} from '../../core/token-admission';
import {recordIssueChangesFrom} from '../issues';

type Connection = Pick<PoolClient, 'query'>;
type Configuration = Pick<IssueSecurityScheme, 'name' | 'description' | 'levels' | 'defaultLevelId'>;
type Replacements = Record<string, string | null>;
type LocalLevel = {id: string; name: string; canonical: string | null; occupied: boolean};
type Move = {projectId: string; fromId: string; toId: string | null};
type Operation = 'created' | 'updated' | 'deleted' | 'attached' | 'detached';

const missing = () => new ApiError(404, 'NOT_FOUND', 'Issue security scheme not found');
const busy = () => new ApiError(409, 'SECURITY_SCHEME_MIGRATING', 'A security level replacement is in progress');
const duplicate = () => new ApiError(409, 'SECURITY_SCHEME_NAME_USED', 'Issue security scheme name already exists');
const unknownReplacement = () => new ApiError(400, 'SECURITY_LEVEL_INVALID_REPLACEMENT', 'Choose a replacement level in the target scheme');
const migrationFields = 'id,state,processed,error_code AS "errorCode"';
const schemeRows = `SELECT s.id,s.name,s.description,s.version,s.default_level_id AS "defaultLevelId",
  s.migration_id AS "migrationId",
  (SELECT count(*)::int FROM project_issue_security_schemes p WHERE p.scheme_id=s.id) AS "projectCount",
  (SELECT coalesce(jsonb_agg(jsonb_build_object('id',l.id,'name',l.name,'principals',l.principals,'description',l.description)
    ORDER BY l.name,l.id),'[]') FROM issue_security_scheme_levels l WHERE l.scheme_id=s.id) AS levels
  FROM issue_security_schemes s`;

async function localLevels(client: Connection, projectId: string) {
  return (await client.query<LocalLevel>(
    `SELECT l.id,l.name,l.scheme_level_id AS canonical,
       EXISTS (SELECT 1 FROM issues i WHERE i.security_level_id=l.id AND i.project_id=l.project_id) AS occupied
     FROM permission_levels l WHERE l.project_id=$1 AND NOT l.retiring AND NOT l.system_managed ORDER BY l.name,l.id`, [projectId],
  )).rows;
}

function replacementsFor(sources: LocalLevel[], replacements: Replacements, targetIds: Set<string>, canonical: boolean) {
  const keyed = new Map(sources.map(source => [canonical ? source.canonical : source.id, source]));
  for (const [sourceId, targetId] of Object.entries(replacements)) {
    if (!keyed.has(sourceId) || (targetId !== null && !targetIds.has(targetId))) throw unknownReplacement();
  }
  return sources.flatMap(source => {
    const key = canonical ? source.canonical! : source.id;
    const target = replacements[key];
    if (target === undefined && source.occupied)
      throw new ApiError(409, 'SECURITY_LEVEL_REPLACEMENT_REQUIRED', 'Choose a replacement for the security level in use', {levelId: key});
    return target === undefined || !source.occupied ? [] : [{source, target}];
  });
}

async function installProjection(
  client: Connection, projectId: string, config: Configuration, current: LocalLevel[],
  planned: ReturnType<typeof replacementsFor>,
): Promise<Move[]> {
  const canonical = new Map(current.filter(level => level.canonical).map(level => [level.canonical, level.id]));
  const entries = config.levels.map(level => ({
    ...level,
    localId: canonical.get(level.id) ?? randomUUID(),
    isDefault: level.id === config.defaultLevelId,
  }));
  const ids = new Map(entries.map(level => [level.id, level.localId]));
  // Remove old entries from the active name index before installing the next set, including name swaps.
  await client.query(
    'UPDATE permission_levels SET retiring=true,is_default=false WHERE project_id=$1 AND NOT retiring AND NOT system_managed',
    [projectId],
  );
  await client.query(
    `INSERT INTO permission_levels(id,project_id,scheme_level_id,name,principals,is_default)
     SELECT c."localId",$1,c.id,c.name,c.principals,c."isDefault"
     FROM jsonb_to_recordset($2::jsonb) c("localId" uuid,id uuid,name text,principals text[],"isDefault" boolean)
     ON CONFLICT(id) DO UPDATE SET retiring=false,replacement_level_id=NULL,
       name=excluded.name,principals=excluded.principals,is_default=excluded.is_default`,
    [projectId, JSON.stringify(entries)],
  );
  const plan = planned.map(({source, target}) => ({
    projectId,
    fromId: source.id,
    toId: target ? ids.get(target)! : null,
  }));
  // Old references keep exactly the new level's access until the worker rewrites them.
  await client.query(
    `WITH replacements AS (
       SELECT * FROM jsonb_to_recordset($2::jsonb) r("fromId" uuid,"toId" uuid)
     )
     UPDATE permission_levels old SET scheme_level_id=NULL, replacement_level_id=r."toId",
       principals=CASE WHEN r."fromId" IS NULL THEN '{}'::text[]
         WHEN r."toId" IS NULL THEN ARRAY['authenticated'] ELSE target.principals END
     FROM unnest($3::uuid[]) AS sources(id)
     LEFT JOIN replacements r ON r."fromId"=sources.id
     LEFT JOIN permission_levels target ON target.id=r."toId"
     WHERE old.id=sources.id AND old.project_id=$1 AND old.retiring`,
    [projectId, JSON.stringify(plan), current.map(({id}) => id)],
  );
  return plan;
}

async function writeLevels(client: Connection, schemeId: string, levels: IssueSecuritySchemeLevel[]) {
  const ids = levels.map(({id}) => id);
  if ((await client.query('SELECT 1 FROM issue_security_scheme_levels WHERE id=ANY($1::uuid[]) AND scheme_id<>$2 LIMIT 1',
    [ids, schemeId])).rowCount)
    throw new ApiError(409, 'SECURITY_LEVEL_ID_USED', 'Security level identifier belongs to another scheme');
  await client.query('SET CONSTRAINTS security_scheme_level_names DEFERRED');
  await client.query(
    `INSERT INTO issue_security_scheme_levels(id,scheme_id,name,description,principals)
     SELECT l.id,$1,l.name,coalesce(l.description,''),l.principals
     FROM jsonb_to_recordset($2::jsonb) l(id uuid,name text,description text,principals text[])
     ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,principals=excluded.principals`,
    [schemeId, JSON.stringify(levels)],
  );
}

async function publishChange(tx: Transaction, actorId: string, schemeId: string, operation: Operation,
  projectIds: string[] = [], moves: Move[] = []) {
  const {client} = tx;
  for (const projectId of projectIds) tx.publish({type: 'permissions.changed', payload: {projectId}});
  const event = {type: 'permission-levels.scheme.changed' as const, payload: {schemeId, operation, projectIds}};
  if (!moves.length) return tx.publish(event);
  const id = randomUUID();
  await client.query(
    'INSERT INTO issue_security_migrations(id,scheme_id,actor_id,moves,event) VALUES($1,$2,$3,$4,$5)',
    [id, schemeId, actorId, JSON.stringify(moves), event],
  );
  await client.query('UPDATE issue_security_schemes SET migration_id=$2 WHERE id=$1', [schemeId, id]);
  await client.query('UPDATE project_issue_security_schemes SET migration_id=$2 WHERE project_id=ANY($1::uuid[])',
    [projectIds, id]);
  wakeWorkOnCommit(client, 'issue_security_migrations');
}

@Injectable()
export class IssueSecurityTransfer extends IssueTransferWorker<Move> {
  constructor(@Inject(Database) database: Database) {
    super(database, {
      table: 'issue_security_migrations',
      touches: ['issues','issue_history'],
      lock: 'permission-levels.migrations',
      errorCode: 'SECURITY_MIGRATION_BATCH_FAILED',
      moveBatch: async (tx, job, move, size) => {
        const {client} = tx;
        const {rows} = await client.query<{id: string}>(
          `SELECT id FROM issues WHERE security_level_id=$1 AND project_id=$2 AND ($3::uuid IS NULL OR id>$3)
           ORDER BY id LIMIT $4 FOR UPDATE`,
          [move.fromId, move.projectId, job.cursor, size],
        );
        const ids = rows.map(({id}) => id);
        if (ids.length) await recordIssueChangesFrom(tx, job.actor_id, {
          cte: `moved AS (
            UPDATE issues SET security_level_id=$2,updated_at=statement_timestamp()
            WHERE id=ANY($1::uuid[]) RETURNING id
          )`,
          sql: `SELECT id AS issue_id,'securityLevelId' AS field,to_jsonb($3::uuid) AS before,to_jsonb($2::uuid) AS after FROM moved`,
          values: [ids, move.toId, move.fromId],
        });
        return ids;
      },
      finish: async (tx, job) => {
        await tx.client.query(
          "UPDATE permission_levels SET principals='{}' WHERE id=ANY($1::uuid[]) AND retiring",
          [job.moves.map(move => move.fromId)],
        );
        await tx.client.query('UPDATE project_issue_security_schemes SET migration_id=NULL WHERE migration_id=$1', [job.id]);
        await tx.client.query('UPDATE issue_security_schemes SET migration_id=NULL WHERE migration_id=$1', [job.id]);
      },
    });
  }
}

@Injectable()
export class IssueSecuritySchemes {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  list(page: {limit: number; cursor?: string}): Promise<Page<IssueSecurityScheme>> {
    return queryPage<IssueSecurityScheme>(this.db, {sql: schemeRows}, page, byName);
  }

  async read(id: string, client: Connection = this.db.pool) {
    const {rows: [scheme]} = await client.query<IssueSecurityScheme>(schemeRows + ' WHERE s.id=$1', [id]);
    if (!scheme) throw missing();
    return scheme;
  }

  private change<T>(actor: Actor, run: (tx: Transaction) => Promise<T>, projectId?: string) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client);
      if (projectId) await this.requireActiveProject(tx.client, projectId);
      await requireLiveMutationToken(tx.client, actor, projectId);
      if (!await this.access.can(actor, 'permission-levels.admin', projectId ? {projectId} : {}, tx.client, 'write'))
        throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      return run(tx);
    });
  }

  private async requireActiveProject(client: PoolClient, id: string) {
    await this.access.lockProjectArchive(client, id);
    const {rows: [project]} = await client.query<{archived: boolean}>('SELECT archived FROM projects WHERE id=$1', [id]);
    if (!project) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    if (project.archived) throw new ApiError(409, 'PROJECT_ARCHIVED', 'Project is archived and read-only');
  }

  create(actor: Actor, config: Configuration) {
    return this.change(actor, async tx => {
      const {client} = tx;
      await validatePrincipals(client, config.levels.flatMap(level => level.principals), true);
      const {rows: [created]} = await client.query<{id: string}>(
        `INSERT INTO issue_security_schemes(name,description,default_level_id) VALUES($1,$2,$3)
         ON CONFLICT(name) DO NOTHING RETURNING id`, [config.name, config.description, config.defaultLevelId],
      );
      if (!created) throw duplicate();
      await writeLevels(client, created.id, config.levels);
      await publishChange(tx, actor.id, created.id, 'created');
      return this.read(created.id, client);
    });
  }

  update(actor: Actor, id: string, config: Configuration & {version: number; replacements: Replacements}) {
    return this.change(actor, async tx => {
      const {client} = tx;
      const prior = await this.read(id, client);
      if (prior.migrationId) throw busy();
      if (prior.version !== config.version)
        throw new ApiError(409, 'SECURITY_SCHEME_STALE', 'Reload the latest issue security scheme');
      if ((await client.query('SELECT 1 FROM issue_security_schemes WHERE id<>$1 AND name=$2', [id, config.name])).rowCount)
        throw duplicate();
      await validatePrincipals(client, config.levels.flatMap(level => level.principals), true);
      const targets = new Set(config.levels.map(level => level.id));
      const removed = new Set(prior.levels.filter(level => !targets.has(level.id)).map(level => level.id));
      for (const [source, target] of Object.entries(config.replacements)) {
        if (!removed.has(source) || (target !== null && !targets.has(target))) throw unknownReplacement();
      }
      const {rows: projects} = await client.query<{project_id: string}>(
        'SELECT project_id FROM project_issue_security_schemes WHERE scheme_id=$1 ORDER BY project_id', [id],
      );
      await writeLevels(client, id, config.levels);
      const moves: Move[] = [];
      for (const {project_id: projectId} of projects) {
        const current = await localLevels(client, projectId);
        const plan = replacementsFor(current.filter(level => level.canonical && removed.has(level.canonical)),
          Object.fromEntries(Object.entries(config.replacements).filter(([source]) => current.some(level => level.canonical === source))),
          targets, true);
        moves.push(...await installProjection(client, projectId, config, current, plan));
      }
      await client.query('DELETE FROM issue_security_scheme_levels WHERE scheme_id=$1 AND id=ANY($2::uuid[])', [id, [...removed]]);
      await client.query(
        'UPDATE issue_security_schemes SET name=$2,description=$3,default_level_id=$4,version=version+1 WHERE id=$1',
        [id, config.name, config.description, config.defaultLevelId],
      );
      await publishChange(tx, actor.id, id, 'updated', projects.map(project => project.project_id), moves);
      return this.read(id, client);
    });
  }

  remove(actor: Actor, id: string) {
    return this.change(actor, async tx => {
      const current = await this.read(id, tx.client);
      if (current.migrationId) throw busy();
      if (current.projectCount) throw new ApiError(409, 'SECURITY_SCHEME_IN_USE', 'Detach all projects before deleting the scheme');
      await tx.client.query('DELETE FROM issue_security_schemes WHERE id=$1', [id]);
      await publishChange(tx, actor.id, id, 'deleted');
    });
  }

  async association(projectId: string, client: Connection = this.db.pool) {
    const {rows: [association]} = await client.query<IssueSecurityAssociation>(
      `SELECT s.id AS "schemeId",s.name,a.migration_id AS "migrationId",
        l.id AS "defaultLevelId" FROM projects p
       LEFT JOIN project_issue_security_schemes a ON a.project_id=p.id
       LEFT JOIN issue_security_schemes s ON s.id=a.scheme_id
       LEFT JOIN permission_levels l ON l.project_id=p.id AND l.is_default WHERE p.id=$1`, [projectId],
    );
    if (!association) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    return association;
  }

  async preview(actor: Actor, projectId: string, schemeId: string): Promise<IssueSecurityImpact> {
    if (!await this.access.can(actor, 'permission-levels.admin', {projectId}, this.db.pool, 'read'))
      throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    const association = await this.association(projectId);
    const target = await this.read(schemeId);
    if (association.migrationId || target.migrationId) throw busy();
    const levels = association.schemeId === schemeId ? [] : await localLevels(this.db.pool, projectId);
    return {levels: levels.filter(level => level.occupied).map(({id, name}) => ({id, name}))};
  }

  attach(actor: Actor, projectId: string, schemeId: string | null, replacements: Replacements) {
    return this.change(actor, async tx => {
      const {client} = tx;
      const association = await this.association(projectId, client);
      if (association.migrationId) throw busy();
      if (association.schemeId === schemeId || !schemeId) {
        if (Object.keys(replacements).length) throw unknownReplacement();
        if (!schemeId && association.schemeId) {
          await client.query('DELETE FROM project_issue_security_schemes WHERE project_id=$1', [projectId]);
          await client.query('UPDATE permission_levels SET scheme_level_id=NULL WHERE project_id=$1', [projectId]);
          await publishChange(tx, actor.id, association.schemeId, 'detached', [projectId]);
        }
        return {...await this.association(projectId, client), projectId};
      }
      if ((await client.query("SELECT 1 FROM projects WHERE id=$1 AND management='team'",[projectId])).rowCount)
        throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own security levels');
      const target = await this.read(schemeId, client);
      if (target.migrationId) throw busy();
      const current = await localLevels(client, projectId);
      const plan = replacementsFor(current, replacements, new Set(target.levels.map(level => level.id)), false);
      const moves = await installProjection(client, projectId, target, current, plan);
      await client.query(
        `INSERT INTO project_issue_security_schemes(project_id,scheme_id) VALUES($1,$2)
         ON CONFLICT(project_id) DO UPDATE SET scheme_id=excluded.scheme_id`, [projectId, schemeId],
      );
      await publishChange(tx, actor.id, schemeId, 'attached', [projectId], moves);
      return {...await this.association(projectId, client), projectId};
    }, projectId);
  }

  async migration(id: string, client: Connection = this.db.pool) {
    const {rows: [result]} = await client.query<IssueSecurityMigration>(
      `SELECT ${migrationFields} FROM issue_security_migrations WHERE id=$1`, [id],
    );
    if (!result) throw new ApiError(404, 'NOT_FOUND', 'Security level migration not found');
    return result;
  }

  retry(actor: Actor, id: string) {
    return this.change(actor, async ({client}) => {
      const {rows: [result]} = await client.query<IssueSecurityMigration>(
        `UPDATE issue_security_migrations SET state='queued',attempts=0,error_code=NULL,ready_at=clock_timestamp()
         WHERE id=$1 AND state='failed' RETURNING ${migrationFields}`, [id],
      );
      if (result) {
        wakeWorkOnCommit(client, 'issue_security_migrations');
        return result;
      }
      await this.migration(id, client);
      throw new ApiError(409, 'SECURITY_MIGRATION_NOT_FAILED', 'Only a failed security level migration can be retried');
    });
  }
}
