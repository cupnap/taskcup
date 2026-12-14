import {Inject, Injectable} from '@nestjs/common';
import {projectFeatureEnabled, type Actor, type Project, type TimelineSettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, ApiError, Database, notFound} from '../../core';
import {requireLiveMutationToken} from '../../core/token-admission';

const fields = 'timeline_child_scheduling AS "childScheduling",timeline_settings_version AS version';

@Injectable()
export class TimelineConfig {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async read(projectId: string, client: Pick<PoolClient,'query'> = this.db.pool) {
    const {rows:[row]} = await client.query<TimelineSettings>('SELECT ' + fields + ' FROM projects WHERE id=$1', [projectId]);
    if (!row) throw notFound('Project');
    return row;
  }

  // Timeline is a project feature: a switched-off Timeline answers like a missing project.
  async readEnabled(projectId: string, client: Pick<PoolClient,'query'>) {
    const {rows:[row]} = await client.query<TimelineSettings & Pick<Project,'features'>>(
      'SELECT features,' + fields + ' FROM projects WHERE id=$1', [projectId]);
    if (!row || !projectFeatureEnabled(row, 'timeline')) throw notFound('Project');
    const {features: _features, ...settings} = row;
    return settings;
  }

  update(actor: Actor, projectId: string, input: TimelineSettings) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await requireLiveMutationToken(client, actor, projectId);
      await this.access.requireProject(actor, 'timeline.manage', projectId, client, undefined, 'write');
      const {rows:[row]} = await client.query<TimelineSettings>(`UPDATE projects
        SET timeline_child_scheduling=$3,timeline_settings_version=timeline_settings_version+1
        WHERE id=$1 AND timeline_settings_version=$2 AND timeline_settings_version<2147483647
        RETURNING ${fields}`, [projectId, input.version, input.childScheduling]);
      if (!row) throw new ApiError(409, 'CONFLICT', 'Timeline settings changed. Reload before saving.');
      tx.publish({type:'timeline.settings.changed',payload:{projectId,actorId:actor.id}});
      return row;
    });
  }
}
