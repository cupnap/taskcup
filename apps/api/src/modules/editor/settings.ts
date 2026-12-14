import { Inject, Injectable } from '@nestjs/common';
import {
  editorFieldSchema, type DomainEvent, type Actor, type EditorSettings, type editorSettingsPatchSchema,
} from '@taskcup/shared';
import type { z } from 'zod';
import { AccessService, ApiError, Database, wakeWorkOnCommit } from '../../core';
import {hasPendingRendererConversion,hasRendererValues, type RendererMove} from './transfers';
import { editorRendererColumns, lockEditorRenderer, readEditorRenderers } from './renderer';

type Renderers = EditorSettings['renderers'];

@Injectable()
export class EditorSettingsStore {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async read(projectId: string): Promise<EditorSettings> {
    return {renderers: await readEditorRenderers(this.db.pool, projectId)};
  }

  update(actor: Actor, projectId: string, patch: z.infer<typeof editorSettingsPatchSchema>) {
    const {description, comment} = patch.renderers;
    const supplied = editorFieldSchema.options.filter(field => patch.renderers[field] !== undefined);
    return this.db.transaction(async (tx) => {
      const {client, publish} = tx;
      if (comment!==undefined || supplied.some(field => patch.renderers[field] === 'plain'))
        await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'editor.manage', projectId, client, undefined, 'write');
      for (const field of supplied) await lockEditorRenderer(client, projectId, field, true);
      const current = await readEditorRenderers(client, projectId);
      const changed = supplied.filter(field => patch.renderers[field] !== current[field]);
      if (!changed.length) {
        if (patch.confirmLoss && supplied.some(field => patch.renderers[field] === 'plain') &&
            await this.access.canViewAllProjectIssues(actor, projectId, client)) {
          const {rowCount} = await client.query(`UPDATE editor_transfers SET state='queued',attempts=0,error_code=NULL,ready_at=now()
            WHERE project_id=$1 AND state='failed' AND EXISTS (
              SELECT FROM jsonb_array_elements(moves) m WHERE m->>'field'=ANY($2::text[])
            )`, [projectId, supplied.filter(field => patch.renderers[field] === 'plain')]);
          if (rowCount) wakeWorkOnCommit(client, 'editor_transfers');
        }
        return {renderers: current};
      }
      if (await hasPendingRendererConversion(client,this.access,actor,projectId,changed))
        throw new ApiError(409, 'EDITOR_CONVERSION_PENDING', 'Wait for the current field conversion to finish');
      const moves: RendererMove[] = [];

      const plain = changed.filter(field => patch.renderers[field] === 'plain');
      if (plain.length) {
        if (!patch.confirmLoss) throw new ApiError(400, 'INVALID_INPUT', 'Confirm the loss of formatting before switching to plain text');
        if (!await this.access.canViewAllProjectIssues(actor, projectId, client))
          throw new ApiError(403, 'EDITOR_CONVERSION_FORBIDDEN', 'Switching to plain text requires access to all issues in the project');
        for (const field of plain) {
          if (await hasRendererValues(tx, projectId, field)) moves.push({projectId, field});
        }
      }

      const {rows: [row]} = await client.query<Renderers>(
        `INSERT INTO editor_settings(project_id,description_renderer,comment_renderer)
         VALUES($1,coalesce($2,'rich'),coalesce($3,'rich'))
         ON CONFLICT (project_id) DO UPDATE SET
           description_renderer=coalesce($2,editor_settings.description_renderer),
           comment_renderer=coalesce($3,editor_settings.comment_renderer),
           updated_at=clock_timestamp()
         RETURNING ${editorRendererColumns}`,
        [projectId, description ?? null, comment ?? null],
      );
      const event: DomainEvent = {type: 'editor.settings.changed', payload: {
        projectId: projectId.toLowerCase(), fields: changed, actorId: actor.id,
      }};
      if (moves.length) {
        await client.query('INSERT INTO editor_transfers(project_id,actor_id,moves,event) VALUES ($1,$2,$3,$4)',
          [projectId, actor.id, JSON.stringify(moves), event]);
        wakeWorkOnCommit(client, 'editor_transfers');
      }
      publish(event);
      return {renderers: row!} satisfies EditorSettings;
    });
  }
}
