import { Controller, Delete, Get, HttpCode, Inject, Module, Param, Patch, Post, Put, Req } from '@nestjs/common';
import {
  checklistTemplateInputSchema, checklistTemplateListSchema, checklistTemplatePatchSchema, checklistTemplateSchema,
  editorSettingsPatchSchema, editorSettingsSchema, idSchema, pageResultSchema,
} from '@taskcup/shared';
import { z } from 'zod';
import { parse, registerProjectScope, Require, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { EditorSettingsStore } from './settings';
import {EditorTransfers} from './transfers';
import { ChecklistTemplates } from './templates';

export { ChecklistTemplates, EditorSettingsStore };
export { lockEditorRenderer, readEditorRenderer } from './renderer';

const empty = z.object({}).strict();
registerProjectScope('checklistTemplateId', async (id, db) => (
  await db.pool.query<{projectId: string}>('SELECT project_id AS "projectId" FROM checklist_templates WHERE id=$1', [id])
).rows[0]?.projectId ?? null);

@Controller('projects/:projectId/editor-settings')
class EditorSettingsController {
  constructor(@Inject(EditorSettingsStore) private readonly settings: EditorSettingsStore) {}

  @Get()
  @Require('project.view', 'projectId')
  @ApiResponse(editorSettingsSchema)
  read(@Param('projectId') projectId: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.settings.read(projectId);
  }

  @Patch()
  @Require('editor.manage', 'projectId')
  @ApiResponse(editorSettingsSchema)
  patch(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiBody(editorSettingsPatchSchema) body: unknown) {
    return this.settings.update(req.actor, projectId, parse(editorSettingsPatchSchema, body));
  }

  @Put()
  @Require('editor.manage', 'projectId')
  @ApiResponse(editorSettingsSchema)
  replace(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiBody(editorSettingsPatchSchema) body: unknown) {
    return this.settings.update(req.actor, projectId, parse(editorSettingsPatchSchema, body));
  }
}

@Controller('projects/:projectId/checklist-templates')
class ChecklistTemplatesController {
  constructor(@Inject(ChecklistTemplates) private readonly templates: ChecklistTemplates) {}

  @Get()
  @Require('project.view', 'projectId')
  @ApiResponse(pageResultSchema(checklistTemplateSchema))
  list(@Param('projectId') projectId: string, @ApiQuery(checklistTemplateListSchema) query: unknown) {
    return this.templates.list(projectId, parse(checklistTemplateListSchema, query));
  }

  @Post()
  @Require('editor.manage', 'projectId')
  @ApiResponse(checklistTemplateSchema)
  create(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiBody(checklistTemplateInputSchema) body: unknown) {
    return this.templates.create(req.actor, projectId, parse(checklistTemplateInputSchema, body));
  }

  @Patch(':checklistTemplateId')
  @Require('editor.manage', 'projectId')
  @ApiResponse(checklistTemplateSchema)
  update(
    @Req() req: ActorRequest, @Param('projectId') projectId: string,
    @ApiParam('checklistTemplateId', idSchema) id: unknown, @ApiBody(checklistTemplatePatchSchema) body: unknown,
  ) {
    return this.templates.update(req.actor, projectId, parse(idSchema, id), parse(checklistTemplatePatchSchema, body));
  }

  @Delete(':checklistTemplateId')
  @Require('editor.manage', 'projectId')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('checklistTemplateId', idSchema) id: unknown) {
    return this.templates.remove(req.actor, projectId, parse(idSchema, id));
  }
}

@Module({
  controllers: [EditorSettingsController, ChecklistTemplatesController],
  providers: [EditorSettingsStore, ChecklistTemplates, EditorTransfers],
  exports: [EditorSettingsStore, ChecklistTemplates],
})
export class featureModule {}
