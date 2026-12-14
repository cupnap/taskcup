import {requireLiveMutationToken} from '../../core/token-admission';
import {Inject, Injectable} from '@nestjs/common';
import {addedMentionIds, type Actor} from '@taskcup/shared';
import {AccessService, ApiError, Database} from '../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {availableDraftMentions, redactUnavailableMentions} from '../issues';

@Injectable()
export class IssueDescriptionTemplates {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async list(actor: Actor, projectId: string) {
    const {rows} = await this.db.pool.query<{typeId: string; description: string}>(
      `SELECT i.type_id AS "typeId",i.description
       FROM issue_ops_description_templates i JOIN issue_types t ON t.id=i.type_id
       WHERE i.project_id=$1 AND t.available ORDER BY t.position,t.id`, [projectId],
    );
    const ids = [...new Set(rows.flatMap(({description}) => addedMentionIds(description)))];
    if (!ids.length) return rows;
    const available = await availableDraftMentions(this.access, this.db.pool, actor, {projectId, authorId:actor.id}, ids);
    return rows.map(row => ({...row, description:redactUnavailableMentions(row.description,available)}));
  }

  set(actor: Actor, projectId: string, typeId: string, description: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client, projectId);
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor,'issue-ops.templates.manage',projectId,client);
      await requireLiveMutationToken(client,actor,projectId);
      const {rows:[type]} = await client.query<{id: string}>(
        'SELECT id FROM issue_types WHERE project_id=$1 AND id=$2 AND available', [projectId,typeId],
      );
      if (!type) throw new ApiError(404,'NOT_FOUND','Issue type not found');
      const ids = addedMentionIds(description);
      const available = await availableDraftMentions(this.access, client, actor, {projectId, authorId:actor.id}, ids);
      if (available.size !== ids.length) throw new ApiError(404,'NOT_FOUND','Mention recipient not found');
      if (description) await client.query(
        `INSERT INTO issue_ops_description_templates(project_id,type_id,description) VALUES($1,$2,$3)
         ON CONFLICT (project_id,type_id) DO UPDATE SET description=excluded.description`, [projectId,typeId,description],
      );
      else await client.query('DELETE FROM issue_ops_description_templates WHERE project_id=$1 AND type_id=$2', [projectId,typeId]);
      tx.publish({type:'issue-ops.template.changed',payload:{actorId:actor.id,projectId,typeId}});
      return {typeId,description};
    });
  }
}
