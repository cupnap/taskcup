import {Inject, Injectable} from '@nestjs/common';
import type {Actor, TeamPerson, TeamProfile, TeamSummary, teamCreateSchema, teamPatchSchema, teamSearchSchema} from '@taskcup/shared';
import type {z} from 'zod';
import {AccessService, ApiError, Database, type Transaction} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {guestDirectoryFilter, siteDirectoryFilter} from '../../core/guest-access';
import {selectablePerson} from '../../core/selectable-people';
import type {PoolClient} from 'pg';

type Connection = Pick<PoolClient, 'query'>;
type Search = z.output<typeof teamSearchSchema>;
const summary = 'id,name,description,membership,version,(archived_at IS NOT NULL) AS archived';
export const missingTeam = () => new ApiError(404, 'NOT_FOUND', 'Team not found');
export const teamDirectoryVisible = siteDirectoryFilter;
const eligibleMember = `${selectablePerson('u')} AND ${teamDirectoryVisible('u.id')}`;

function pattern(q: string | undefined) {
  return q ? '%' + q.replaceAll('\\','\\\\').replaceAll('%','\\%').replaceAll('_','\\_') + '%' : null;
}

export async function requireTeamDirectory(client: Connection, actor: Actor) {
  const {rowCount} = await client.query(`SELECT 1 WHERE ${teamDirectoryVisible('$1')}`, [actor.id]);
  if (!rowCount) throw missingTeam();
}

function conflict(error: unknown): never {
  if (typeof error === 'object' && error && 'constraint' in error && error.constraint === 'teams_active_name')
    throw new ApiError(409, 'CONFLICT', 'A team with this name already exists');
  throw error;
}

@Injectable()
export class Teams {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  list(actor: Actor, {q,...page}: Search) {
    return queryPage<TeamSummary>(this.db, {
      sql: `SELECT ${summary} FROM teams WHERE archived_at IS NULL AND ${teamDirectoryVisible('$1')}
        AND ($2::text IS NULL OR name ILIKE $2 OR description ILIKE $2)`,
      values: [actor.id,pattern(q)],
    }, page, byName);
  }

  people(actor: Actor, {q,...page}: Search) {
    return queryPage<TeamPerson>(this.db, {
      sql: `SELECT u.id,u.name FROM users u WHERE ${selectablePerson('u')}
        AND ${guestDirectoryFilter('$1','u.id')}
        AND ($2::text IS NULL OR u.name ILIKE $2)`,
      values: [actor.id,pattern(q)],
    }, page, byName);
  }

  async profile(actor: Actor, id: string): Promise<TeamProfile> {
    return this.readProfile(actor, await this.get(actor,id,this.db.pool), this.db.pool);
  }

  async members(actor: Actor, id: string, page: Search) {
    await this.get(actor,id,this.db.pool);
    return this.readMembers(id, page, this.db.pool);
  }

  private readMembers(id: string, {q,...page}: Search, client: Connection) {
    return queryPage<TeamPerson>(this.db, {
      sql: `SELECT u.id,u.name FROM team_members m JOIN teams t ON t.id=m.team_id JOIN users u ON u.id=m.user_id
        WHERE m.team_id=$1 AND t.archived_at IS NULL AND ${eligibleMember}
          AND ($2::text IS NULL OR u.name ILIKE $2)`,
      values: [id,pattern(q)],
    }, page, byName, client);
  }

  private async get(actor: Actor, id: string, client: Connection, lock = false) {
    const {rows: [team]} = await client.query<TeamSummary>(
      `SELECT ${summary} FROM teams WHERE id=$1 AND archived_at IS NULL AND ${teamDirectoryVisible('$2')}
       ${lock ? 'FOR UPDATE' : ''}`, [id,actor.id],
    );
    if (!team) throw missingTeam();
    return team;
  }

  private async member(client: Connection, team: string, person: string) {
    const {rowCount} = await client.query('SELECT 1 FROM team_members WHERE team_id=$1 AND user_id=$2', [team,person]);
    return !!rowCount;
  }

  private async canManage(actor: Actor, team: TeamSummary, isMember: boolean, client: Connection) {
    if (!await this.access.can(actor, 'teams.change', {}, client, 'write')) return false;
    return isMember || team.membership === 'open' || await this.access.can(actor,'teams.admin',{},client,'write');
  }

  private async readProfile(actor: Actor, team: TeamSummary, client: Connection) {
    const isMember = await this.member(client,team.id,actor.id);
    const canManage = await this.canManage(actor,team,isMember,client);
    const page = await this.readMembers(team.id,{limit:50},client);
    return {...team,isMember,canManage,members:page.items,nextMemberCursor:page.nextCursor};
  }

  create(actor: Actor, input: z.output<typeof teamCreateSchema>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await requireTeamDirectory(client, actor);
      const {rows: [team]} = await client.query<TeamSummary>(
        `INSERT INTO teams(name,description,membership) VALUES($1,$2,$3) RETURNING ${summary}`,
        [input.name,input.description,input.membership],
      );
      await client.query('INSERT INTO team_members(team_id,user_id) VALUES($1,$2)', [team!.id,actor.id]);
      this.publish(tx,actor,team!.id,'created');
      return this.readProfile(actor,team!,client);
    }).catch(conflict);
  }

  update(actor: Actor, id: string, patch: z.output<typeof teamPatchSchema>) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const team = await this.get(actor,id,client,true);
      const isMember = await this.member(client,id,actor.id);
      await this.assertManage(actor,team,isMember,client);
      if (patch.version !== undefined && team.version !== patch.version)
        throw new ApiError(409,'CONFLICT','The team has changed. Reload it before saving.');
      if (patch.membership !== undefined && patch.membership !== team.membership && !isMember &&
          !await this.access.can(actor,'teams.admin',{},client,'write'))
        throw new ApiError(403,'FORBIDDEN','Only team members can change membership settings');
      const {rows: [saved]} = await client.query<TeamSummary>(
        `UPDATE teams SET name=$2,description=$3,membership=$4,version=version+1 WHERE id=$1 RETURNING ${summary}`,
        [id,patch.name ?? team.name,patch.description ?? team.description,patch.membership ?? team.membership],
      );
      this.publish(tx,actor,id,'updated');
      return this.readProfile(actor,saved!,client);
    }).catch(conflict);
  }

  archive(actor: Actor, id: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const team = await this.get(actor,id,client,true);
      await this.assertManage(actor,team,await this.member(client,id,actor.id),client);
      await client.query('UPDATE teams SET archived_at=clock_timestamp(),version=version+1 WHERE id=$1', [id]);
      this.publish(tx,actor,id,'archived');
    });
  }

  changeMember(actor: Actor, id: string, personId: string, add: boolean) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      // Membership decisions share the lock used by account deactivation and guest conversion.
      await this.access.lockPermissionChanges(client,'shared');
      const team = await this.get(actor,id,client,true);
      const isMember = await this.member(client,id,actor.id);
      if (add || personId !== actor.id) await this.assertManage(actor,team,isMember,client);
      if (add) {
        const {rowCount} = await client.query(
          `SELECT 1 FROM users u WHERE id=$1 AND ${eligibleMember} FOR SHARE`, [personId]);
        if (!rowCount) throw new ApiError(404,'NOT_FOUND','Person not found');
      } else if (await this.member(client,id,personId)) {
        const {rowCount} = await client.query(
          `SELECT 1 FROM team_members m JOIN users u ON u.id=m.user_id
           WHERE m.team_id=$1 AND m.user_id<>$2 AND ${eligibleMember} LIMIT 1 FOR SHARE OF u`, [id,personId]);
        if (!rowCount)
          throw new ApiError(409,'TEAM_LAST_ACTIVE_MEMBER','Add another active member before removing the last one');
      }
      const changed = add
        ? await client.query('INSERT INTO team_members(team_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [id,personId])
        : await client.query('DELETE FROM team_members WHERE team_id=$1 AND user_id=$2', [id,personId]);
      if (changed.rowCount) this.publish(tx,actor,id,add ? 'memberAdded' : 'memberRemoved');
      return this.readProfile(actor,team,client);
    });
  }

  private async assertManage(actor: Actor, team: TeamSummary, member: boolean, client: Connection) {
    if (!await this.canManage(actor,team,member,client))
      throw new ApiError(403,'FORBIDDEN','Team management permission required');
  }

  private publish(tx: Transaction, actor: Actor, teamId: string, operation: 'created' | 'updated' | 'archived' | 'memberAdded' | 'memberRemoved') {
    tx.publish({type:'teams.changed',payload:{actorId:actor.id,teamId,operation}});
  }
}
