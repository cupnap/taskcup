import { Inject, Injectable } from '@nestjs/common';
import {
  checklistTemplatesPerProject, type Actor, type ChecklistTemplate, type checklistTemplateInputSchema,
  type checklistTemplatePatchSchema,
} from '@taskcup/shared';
import { DatabaseError, type PoolClient } from 'pg';
import type { z } from 'zod';
import { AccessService, ApiError, Database, type Transaction } from '../../core';
import { byName, queryPage } from '../../core/pagination';

type Connection = Pick<PoolClient, 'query'>;
const columns = `id,project_id AS "projectId",name,items,created_at AS "createdAt",updated_at AS "updatedAt"`;
export const missingTemplate = () => new ApiError(404, 'NOT_FOUND', 'Resource not found');

async function uniqueName<T>(work: Promise<T>) {
  try {
    return await work;
  } catch (error) {
    if (error instanceof DatabaseError && error.code === '23505' && error.constraint === 'checklist_template_name')
      throw new ApiError(409, 'CHECKLIST_TEMPLATE_NAME_TAKEN', 'A checklist template with this name already exists');
    throw error;
  }
}

async function lockProjectTemplates(client: Connection, projectId: string) {
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('taskcup.editor.templates:' || $1::uuid::text, 0))", [projectId],
  );
}

@Injectable()
export class ChecklistTemplates {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  list(projectId: string, page: {limit: number; cursor?: string}) {
    return queryPage<ChecklistTemplate>(this.db, {
      sql: `SELECT ${columns} FROM checklist_templates WHERE project_id=$1`, values: [projectId],
    }, page, byName);
  }

  create(actor: Actor, projectId: string, input: z.infer<typeof checklistTemplateInputSchema>) {
    return this.change(actor, projectId, async client => {
      await lockProjectTemplates(client, projectId);
      const {rows: [stored]} = await client.query<{count: number}>(
        'SELECT count(*)::int AS count FROM checklist_templates WHERE project_id=$1', [projectId],
      );
      if (stored!.count >= checklistTemplatesPerProject)
        throw new ApiError(422, 'CHECKLIST_TEMPLATE_LIMIT', {
          template: 'A project can have up to {value} checklist templates', value: String(checklistTemplatesPerProject),
        });
      const {rows: [row]} = await uniqueName(client.query<ChecklistTemplate>(
        `INSERT INTO checklist_templates(project_id,name,items,created_by) VALUES($1,$2,$3,$4)
         RETURNING ${columns}`, [projectId, input.name, input.items, actor.id],
      ));
      return row!;
    });
  }

  update(actor: Actor, projectId: string, id: string, patch: z.infer<typeof checklistTemplatePatchSchema>) {
    return this.change(actor, projectId, async client => {
      if (!(await client.query('SELECT 1 FROM checklist_templates WHERE id=$1 AND project_id=$2 FOR UPDATE', [id, projectId])).rowCount)
        throw missingTemplate();
      const {rows: [row]} = await uniqueName(client.query<ChecklistTemplate>(
        `UPDATE checklist_templates SET name=coalesce($3,name),items=coalesce($4,items),updated_at=clock_timestamp()
         WHERE id=$1 AND project_id=$2 RETURNING ${columns}`, [id, projectId, patch.name ?? null, patch.items ?? null],
      ));
      return row!;
    });
  }

  async remove(actor: Actor, projectId: string, id: string) {
    await this.change(actor, projectId, async client => {
      const {rows: [row]} = await client.query<{id: string}>(
        'DELETE FROM checklist_templates WHERE id=$1 AND project_id=$2 RETURNING id', [id, projectId],
      );
      if (!row) throw missingTemplate();
      return row;
    });
  }

  private change<T extends {id: string}>(actor: Actor, projectId: string, apply: (client: Transaction['client']) => Promise<T>) {
    return this.db.transaction(async ({client, publish}) => {
      await this.access.requireProject(actor, 'editor.manage', projectId, client, undefined, 'write');
      const result = await apply(client);
      publish({type: 'editor.templates.changed', payload: {projectId, templateId: result.id, actorId: actor.id}});
      return result;
    });
  }
}
