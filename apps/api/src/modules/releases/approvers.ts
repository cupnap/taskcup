import { Inject, Injectable } from '@nestjs/common';
import type {
  Actor, ReleaseApprover, ReleaseApprovers, releaseApprovalSchema, releaseApproverPatchSchema, searchPageSchema,
} from '@taskcup/shared';
import type { z } from 'zod';
import { AccessService, ApiError, Database, projectRoleHoldersSql } from '../../core';
import { queryPage } from '../../core/pagination';
import { registeredPerson, selectablePerson } from '../../core/selectable-people';
import { type IssueConnection } from '../issues';
import { findVersion, lockVersionOperation, publishVersion, versionState } from './store';

const missingApprover = () => new ApiError(404, 'NOT_FOUND', 'Approver not found');
const open = (version: {released: boolean; archived: boolean}) => !version.released && !version.archived;
const approverProjection = `a.user_id AS "userId",u.name,a.description,a.state,a.reason`;

@Injectable()
export class ReleaseApprovals {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async list(actor: Actor, projectId: string, versionId: string, client: IssueConnection): Promise<ReleaseApprovers> {
    const version = await findVersion(client, projectId, versionId);
    const {rows} = await client.query<ReleaseApprover>(
      `SELECT ${approverProjection} FROM release_approvers a JOIN users u ON u.id=a.user_id
       WHERE a.version_id=$1 AND ${registeredPerson('u')} ORDER BY u.name,u.id`, [versionId],
    );
    const canManage = open(version) && await this.access.can(actor, 'releases.manage', {projectId}, client);
    return {items: rows, canManage};
  }

  get(actor: Actor, projectId: string, versionId: string) {
    return this.list(actor, projectId, versionId, this.db.pool);
  }

  async candidates(projectId: string, versionId: string, page: z.output<typeof searchPageSchema>) {
    await findVersion(this.db.pool, projectId, versionId);
    return queryPage<{id: string; name: string}>(this.db, {
      sql: `SELECT u.id,u.name FROM (${projectRoleHoldersSql('$1')}) roster JOIN users u ON u.id=roster.user_id
        WHERE ${selectablePerson('u')} AND NOT u.service_account AND ($2::text IS NULL OR strpos(lower(u.name),lower($2))>0)`,
      values: [projectId, page.q ?? null],
    }, page, {keys: [{column: 'name'}], id: {column: 'id'}});
  }

  replace(actor: Actor, projectId: string, versionId: string, {items}: z.output<typeof releaseApproverPatchSchema>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'releases.manage', projectId, client);
      await findVersion(client, projectId, versionId);
      await lockVersionOperation(client, versionId);
      const version = await findVersion(client, projectId, versionId);
      if (!open(version)) throw versionState();
      const ids = items.map(({userId}) => userId);
      const {rows} = await client.query<{id: string; sysadmin: boolean}>(
        `SELECT u.id,u.sysadmin FROM (${projectRoleHoldersSql('$1')}) roster JOIN users u ON u.id=roster.user_id
         WHERE u.id=ANY($2::uuid[]) AND ${selectablePerson('u')} AND NOT u.service_account`, [projectId, ids],
      );
      if (rows.length !== ids.length) throw missingApprover();
      for (const person of rows) {
        if (!await this.access.can({...person, sessionId: ''}, 'project.view', {projectId}, client, 'read'))
          throw missingApprover();
      }
      const {rows: previous} = await client.query<{user_id: string}>(
        'SELECT user_id FROM release_approvers WHERE version_id=$1', [versionId],
      );
      const alreadyAssigned = new Set(previous.map(({user_id}) => user_id));
      const removed = await client.query(
        'DELETE FROM release_approvers WHERE version_id=$1 AND NOT user_id=ANY($2::uuid[])', [versionId, ids],
      );
      const changed = await client.query(
        `INSERT INTO release_approvers(version_id,user_id,description)
         SELECT $1,"userId",description FROM jsonb_to_recordset($2::jsonb) r("userId" uuid,description text)
         ON CONFLICT (version_id,user_id) DO UPDATE SET description=excluded.description
         WHERE release_approvers.description IS DISTINCT FROM excluded.description`,
        [versionId, JSON.stringify(items)],
      );
      if (removed.rowCount || changed.rowCount)
        publishVersion(tx, actor.id, version, 'approvers', ids.filter(id => !alreadyAssigned.has(id)));
      return {id: version.id, approvalList: await this.list(actor, projectId, versionId, client)};
    }).then(({approvalList}) => approvalList);
  }

  decide(actor: Actor, projectId: string, versionId: string, decision: z.output<typeof releaseApprovalSchema>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'releases.approve', projectId, client);
      await this.access.requireProject(actor, 'project.view', projectId, client, undefined, 'read');
      await findVersion(client, projectId, versionId);
      await lockVersionOperation(client, versionId);
      const version = await findVersion(client, projectId, versionId);
      const {rows: [current]} = await client.query<ReleaseApprover>(
        `SELECT ${approverProjection} FROM release_approvers a JOIN users u ON u.id=a.user_id
         WHERE a.version_id=$1 AND a.user_id=$2 AND ${selectablePerson('u')} AND NOT u.service_account`,
        [versionId, actor.id],
      );
      if (!current) throw missingApprover();
      if (!open(version)) throw versionState();
      const {state} = decision;
      const reason = state === 'declined' ? decision.reason || null : null;
      if (state === current.state && reason === current.reason) return {id: version.id, approver: current};
      await client.query(
        'UPDATE release_approvers SET state=$3,reason=$4 WHERE version_id=$1 AND user_id=$2', [versionId, actor.id, state, reason],
      );
      publishVersion(tx, actor.id, version, 'approval');
      return {id: version.id, approver: {...current, state, reason}};
    }).then(({approver}) => approver);
  }
}
