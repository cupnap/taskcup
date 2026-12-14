import {guestDirectoryFilter, requireProjectRoleRecipient} from '../../core/guest-access';
import {cleanupLegacyGuestAdmin, guestMemberRole} from '../../core/legacy-guest-admin';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import { Inject, Injectable } from '@nestjs/common';
import { pageSchema, type RosterMember, type Actor, type Member, type ProjectRole } from '@taskcup/shared';
import { AccessService, ApiError, Database, parse } from '../../core';
import { Projects } from '../projects';
import { queryPage } from '../../core/pagination';

function withEmail<T extends {email: string | null}>(row: T) {
  const {email, ...other} = row;
  return {...other, ...(email === null ? {} : {email})};
}

@Injectable()
export class Roster {
  constructor(
    @Inject(Projects) private readonly projects: Projects,
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  upsert(actor: Actor, id: string, userId: string, role: ProjectRole, onlyIfAbsent = false) {
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client);
      const project = await this.projects.lockForChange(
        tx.client,
        id,
        actor,
        'project.members.manage',
      );
      if (userId === project.leadId && role !== 'admin')
        throw new ApiError(
          409,
          'CONFLICT',
          {template: 'Assign another project lead for {value} first', value: project.key},
        );
      await this.access.requireRoleGrant(actor, id, role, tx.client);
      await requireProjectRoleRecipient(tx.client, role, userId);
      await cleanupLegacyGuestAdmin(tx.client,userId);
      const result = await tx.client.query<Omit<Member, 'email'> & {email: string | null}>(
        `WITH changed AS (
          INSERT INTO project_members(project_id,user_id,role) SELECT $1,u.id,$3 FROM users u WHERE u.id=$2 AND ${selectablePerson('u')}
          ON CONFLICT(project_id,user_id) ${onlyIfAbsent ? 'DO NOTHING' : 'DO UPDATE SET role=excluded.role'} RETURNING user_id,role
        ) SELECT c.user_id AS "userId",c.role,u.name,directory_visible_email(u,d,$4) AS email
          FROM changed c JOIN users u ON u.id=c.user_id CROSS JOIN directory_policy d`,
        [id, userId, role, actor.id],
      );
      if (!result.rows[0] && onlyIfAbsent) return;
      if (!result.rows[0])
        throw new ApiError(404, 'NOT_FOUND', 'Active user not found');
      await this.access.assertManagers(tx.client, [id]);
      tx.publish({
        type: 'project.member.changed',
        payload: { projectId: id, userId, role },
      });
      return withEmail(result.rows[0]);
    });
  }
  async list(actor: Actor, projectId: string, query: unknown) {
    const page = parse(pageSchema, query);
    const allowed = this.access.accessibleProjects(
      actor,
      'project.members.view',
    );
    const result = await queryPage<Omit<RosterMember, 'email'> & {email: string | null}>(
      this.db,
      {
        sql: `SELECT m.user_id AS "userId",directory_visible_email(u,d,$5) AS email,u.name,u.active,u.service_account AS "serviceAccount",
       ${guestMemberRole('m.role','m.user_id')} AS role FROM (${allowed.sql}) allowed
       JOIN project_members m ON m.project_id=allowed.id JOIN users u ON u.id=m.user_id
       CROSS JOIN directory_policy d
       WHERE allowed.id=$4 AND ${registeredPerson('u')} AND ${guestDirectoryFilter('$5','u.id')}`,
        values: [...allowed.values, projectId, actor.id],
        cursorContext: JSON.stringify(['project-members',actor.id,projectId]),
      },
      page,
      { keys: [{ column: 'name' }], id: { column: 'userId' } },
    );
    return {...result, items:result.items.map(row => ({...withEmail(row), serviceAccount: row.serviceAccount || undefined}))};
  }
}
