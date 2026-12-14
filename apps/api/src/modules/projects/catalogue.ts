import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Put, Req} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {
  idSchema, pageResultSchema, pageSchema, projectCategoryCreateSchema, projectCategoryPatchSchema, projectCategorySchema,
  projectShortcutCreateSchema, projectShortcutPatchSchema, projectShortcutSchema, type Actor, type ProjectCategory, type ProjectShortcut,
} from '@taskcup/shared';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {byName, queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';

const empty = z.object({}).strict();
const categoryFields = 'id,name,description';
const shortcutFields = 'id,name,url';
const missingCategory = () => new ApiError(404,'NOT_FOUND','Project category not found');
const missingShortcut = () => new ApiError(404,'NOT_FOUND','Project shortcut not found');
type Operation = 'created' | 'updated' | 'deleted';

@Injectable()
export class ProjectCatalogue {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService) {}

  categories(query:unknown) {
    return queryPage<ProjectCategory>(this.db,{sql:`SELECT ${categoryFields} FROM project_categories`},parse(pageSchema,query),byName);
  }

  private editCategory(actor:Actor, operation:Operation, write:(client:PoolClient) => Promise<ProjectCategory | undefined>) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client,'shared');
      await requireLiveMutationToken(tx.client,actor);
      if (!await this.access.can(actor,'projects.categories.manage',{},tx.client,'write'))
        throw new ApiError(403,'FORBIDDEN','Permission denied');
      const result = await write(tx.client);
      if (!result) throw missingCategory();
      tx.publish({type:'projects.category.changed',payload:{categoryId:result.id,actorId:actor.id,operation}});
      return result;
    }).catch((error:unknown) => {
      if (error && typeof error === 'object' && 'constraint' in error && error.constraint === 'project_categories_by_name')
        throw new ApiError(409,'CONFLICT','A project category already uses this name');
      throw error;
    });
  }

  addCategory(actor:Actor, body:unknown) {
    const {name,description} = parse(projectCategoryCreateSchema,body);
    return this.editCategory(actor,'created',async client => (await client.query<ProjectCategory>(
      `INSERT INTO project_categories(name,description) VALUES($1,$2) RETURNING ${categoryFields}`,[name,description],
    )).rows[0]);
  }

  updateCategory(actor:Actor, categoryId:string, body:unknown) {
    const {name,description} = parse(projectCategoryPatchSchema,body);
    return this.editCategory(actor,'updated',async client => (await client.query<ProjectCategory>(
      `UPDATE project_categories SET name=coalesce($2,name),description=coalesce($3,description)
        WHERE id=$1 RETURNING ${categoryFields}`,[categoryId,name,description],
    )).rows[0]);
  }

  removeCategory(actor:Actor, categoryId:string) {
    return this.editCategory(actor,'deleted',async client => (await client.query<ProjectCategory>(
      `DELETE FROM project_categories WHERE id=$1 RETURNING ${categoryFields}`,[categoryId],
    )).rows[0]);
  }

  async shortcuts(actor:Actor, projectId:string, query:unknown) {
    const page = parse(pageSchema,query);
    const allowed = this.access.accessibleProjects(actor,'project.view');
    return queryPage<ProjectShortcut>(this.db,{
      sql:`SELECT s.id,s.name,s.url FROM project_shortcuts s JOIN (${allowed.sql}) allowed ON allowed.id=s.project_id
        WHERE s.project_id=$${allowed.values.length + 1}`,
      values:[...allowed.values,projectId], cursorContext:'project shortcuts ' + projectId,
    },page,byName);
  }

  private editShortcut(actor:Actor, projectId:string, operation:Operation,
    write:(client:PoolClient) => Promise<ProjectShortcut | undefined>) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client,'shared');
      await this.access.requireProject(actor,'project.update',projectId,tx.client,undefined,'write');
      await requireLiveMutationToken(tx.client,actor,projectId);
      const result = await write(tx.client);
      if (!result) throw missingShortcut();
      tx.publish({type:'projects.shortcut.changed',payload:{projectId,shortcutId:result.id,actorId:actor.id,operation}});
      return result;
    });
  }

  addShortcut(actor:Actor, projectId:string, body:unknown) {
    const {name,url} = parse(projectShortcutCreateSchema,body);
    return this.editShortcut(actor,projectId,'created',async client => (await client.query<ProjectShortcut>(
      `INSERT INTO project_shortcuts(project_id,name,url) VALUES($1,$2,$3) RETURNING ${shortcutFields}`,[projectId,name,url],
    )).rows[0]);
  }

  updateShortcut(actor:Actor, projectId:string, shortcutId:string, body:unknown) {
    const {name,url} = parse(projectShortcutPatchSchema,body);
    return this.editShortcut(actor,projectId,'updated',async client => (await client.query<ProjectShortcut>(
      `UPDATE project_shortcuts SET name=coalesce($3,name),url=coalesce($4,url)
        WHERE project_id=$1 AND id=$2 RETURNING ${shortcutFields}`,[projectId,shortcutId,name,url],
    )).rows[0]);
  }

  removeShortcut(actor:Actor, projectId:string, shortcutId:string) {
    return this.editShortcut(actor,projectId,'deleted',async client => (await client.query<ProjectShortcut>(
      `DELETE FROM project_shortcuts WHERE project_id=$1 AND id=$2 RETURNING ${shortcutFields}`,[projectId,shortcutId],
    )).rows[0]);
  }

  setStar(actor:Actor, projectId:string, starred:boolean) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client,'shared');
      await this.access.requireProject(actor,'project.view',projectId,tx.client,undefined,'write');
      await requireLiveMutationToken(tx.client,actor,projectId);
      const sql = starred
        ? 'INSERT INTO project_stars(user_id,project_id) VALUES($1,$2) ON CONFLICT DO NOTHING'
        : 'DELETE FROM project_stars WHERE user_id=$1 AND project_id=$2';
      await tx.client.query(sql,[actor.id,projectId]);
    });
  }
}

@Controller('projects')
export class ProjectCatalogueController {
  constructor(@Inject(ProjectCatalogue) private readonly catalogue:ProjectCatalogue) {}

  @Get('categories')
  @Require('project.list')
  @ApiResponse(pageResultSchema(projectCategorySchema))
  categories(@ApiQuery(pageSchema) query:unknown) {return this.catalogue.categories(query);}

  @Post('categories')
  @Require('projects.categories.manage')
  @ApiResponse(projectCategorySchema)
  addCategory(@Req() req:ActorRequest,@ApiBody(projectCategoryCreateSchema) body:unknown) {
    return this.catalogue.addCategory(req.actor,body);
  }

  @Patch('categories/:categoryId')
  @UnscopedParams('categoryId')
  @Require('projects.categories.manage')
  @ApiResponse(projectCategorySchema)
  updateCategory(@Req() req:ActorRequest,@ApiParam('categoryId',idSchema) id:unknown,@ApiBody(projectCategoryPatchSchema) body:unknown) {
    return this.catalogue.updateCategory(req.actor,parse(idSchema,id),body);
  }

  @Delete('categories/:categoryId')
  @HttpCode(204)
  @UnscopedParams('categoryId')
  @Require('projects.categories.manage')
  removeCategory(@Req() req:ActorRequest,@ApiParam('categoryId',idSchema) id:unknown) {
    return this.catalogue.removeCategory(req.actor,parse(idSchema,id));
  }

  @Get(':projectId/shortcuts')
  @Require('project.view','projectId')
  @ApiResponse(pageResultSchema(projectShortcutSchema))
  shortcuts(@Req() req:ActorRequest,@ApiQuery(pageSchema) query:unknown) {
    return this.catalogue.shortcuts(req.actor,req.scope!.projectId!,query);
  }

  @Post(':projectId/shortcuts')
  @Require('project.update','projectId')
  @ApiResponse(projectShortcutSchema)
  addShortcut(@Req() req:ActorRequest,@ApiBody(projectShortcutCreateSchema) body:unknown) {
    return this.catalogue.addShortcut(req.actor,req.scope!.projectId!,body);
  }

  @Patch(':projectId/shortcuts/:shortcutId')
  @UnscopedParams('shortcutId')
  @Require('project.update','projectId')
  @ApiResponse(projectShortcutSchema)
  updateShortcut(@Req() req:ActorRequest,@ApiParam('shortcutId',idSchema) id:unknown,@ApiBody(projectShortcutPatchSchema) body:unknown) {
    return this.catalogue.updateShortcut(req.actor,req.scope!.projectId!,parse(idSchema,id),body);
  }

  @Delete(':projectId/shortcuts/:shortcutId')
  @HttpCode(204)
  @UnscopedParams('shortcutId')
  @Require('project.update','projectId')
  removeShortcut(@Req() req:ActorRequest,@ApiParam('shortcutId',idSchema) id:unknown) {
    return this.catalogue.removeShortcut(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }

  @Put(':projectId/star')
  @HttpCode(204)
  @Require('project.view','projectId')
  star(@Req() req:ActorRequest,@ApiBody(empty) body:unknown) {
    parse(empty,body ?? {});
    return this.catalogue.setStar(req.actor,req.scope!.projectId!,true);
  }

  @Delete(':projectId/star')
  @HttpCode(204)
  @Require('project.view','projectId')
  unstar(@Req() req:ActorRequest) {
    return this.catalogue.setStar(req.actor,req.scope!.projectId!,false);
  }
}
