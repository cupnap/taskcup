import {Controller,Delete,Get,HttpCode,Inject,Put,Req} from '@nestjs/common';
import {directorySyncChildSchema,idSchema,pageResultSchema,pageSchema,type Actor} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {byName,queryPage} from '../../core/pagination';
import {requireLiveAccountActor} from '../users';

export const missingDirectoryItem = () => new ApiError(404,'NOT_FOUND','Directory resource not found');
export const readOnlyGroup = () => new ApiError(409,'DIRECTORY_READ_ONLY','This group is managed by its directory');
export class DirectoryNameConflict extends ApiError {
  constructor() { super(409,'CONFLICT','A directory resource already uses this name'); }
}
export const nameConflict = () => new DirectoryNameConflict();

export async function affectedGroupProjects(client:PoolClient,groups:string[]) {
  const {rows} = await client.query<{id:string}>(`
    WITH ancestors AS (
      SELECT unnest($1::uuid[]) id UNION SELECT parent_id FROM directory_sync_group_closure WHERE child_id=ANY($1::uuid[])
    ), principals AS (SELECT array_agg('group:'||id) tokens FROM ancestors)
    SELECT project_id AS id FROM permission_assignments WHERE group_id IN (SELECT id FROM ancestors)
    UNION SELECT p.id FROM projects p JOIN project_permission_rules r ON r.scheme_id=p.permission_scheme_id
      CROSS JOIN principals WHERE r.principals && principals.tokens
    UNION SELECT project_id FROM permission_levels CROSS JOIN principals WHERE permission_levels.principals && principals.tokens`,[groups]);
  return rows.map(row=>row.id);
}

export async function constrainGroupSessions(client:PoolClient,groups:string[]) {
  if (!groups.length) return;
  await client.query(`SELECT policy_limit_sessions(array_agg(DISTINCT user_id)) FROM permission_effective_group_members
    WHERE group_id=ANY($1::uuid[]) HAVING count(*)>0`,[groups]);
}

export async function replaceChildEdges(tx:Transaction,parent:string,children:string[]) {
  await tx.client.query('DELETE FROM directory_sync_group_edges WHERE parent_id=$1 AND NOT child_id=ANY($2::uuid[])',[parent,children]);
  if (children.includes(parent)) throw new ApiError(409,'DIRECTORY_GROUP_CYCLE','Group nesting forms a cycle');
  try {
    await tx.client.query(`INSERT INTO directory_sync_group_edges(parent_id,child_id)
      SELECT $1,id FROM unnest($2::uuid[]) id ON CONFLICT DO NOTHING`,[parent,children]);
  } catch (error) {
    if (typeof error==='object' && error && 'constraint' in error && error.constraint==='directory_sync_group_cycle')
      throw new ApiError(409,'DIRECTORY_GROUP_CYCLE','Group nesting forms a cycle');
    throw error;
  }
}

@Controller('directory-sync/groups')
@Require('directory-sync.manage')
export class NestedGroupsController {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get(':directoryGroupId') @UnscopedParams('directoryGroupId') @ApiResponse(directorySyncChildSchema)
  async group(@ApiParam('directoryGroupId',idSchema) value:string) {
    const {rows:[group]} = await this.db.pool.query(`SELECT g.id,g.name,s.group_id IS NOT NULL OR m.group_id IS NOT NULL AS managed
      FROM permission_groups g LEFT JOIN directory_sync_groups s ON s.group_id=g.id
      LEFT JOIN sso_group_maps m ON m.group_id=g.id WHERE g.id=$1`,[parse(idSchema,value)]);
    if (!group) throw missingDirectoryItem();
    return group;
  }

  @Get(':directoryGroupId/children') @UnscopedParams('directoryGroupId')
  @ApiResponse(pageResultSchema(directorySyncChildSchema))
  async children(@ApiParam('directoryGroupId',idSchema) parentId:string,@ApiQuery(pageSchema) input:unknown) {
    const parent = parse(idSchema,parentId);
    const page = parse(pageSchema,input);
    if (!(await this.db.pool.query('SELECT FROM permission_groups WHERE id=$1',[parent])).rowCount) throw missingDirectoryItem();
    return queryPage(this.db,{sql:`SELECT g.id,g.name,s.group_id IS NOT NULL OR m.group_id IS NOT NULL AS managed
      FROM directory_sync_group_edges e JOIN permission_groups g ON g.id=e.child_id
      LEFT JOIN directory_sync_groups s ON s.group_id=g.id LEFT JOIN sso_group_maps m ON m.group_id=g.id WHERE e.parent_id=$1`,values:[parent]},page,byName);
  }

  @Put(':directoryGroupId/children/:childGroupId') @UnscopedParams('directoryGroupId','childGroupId') @HttpCode(204)
  add(@Req() req:ActorRequest,@ApiParam('directoryGroupId',idSchema) parent:string,@ApiParam('childGroupId',idSchema) child:string) {
    return this.change(req.actor,parent,child,true);
  }

  @Delete(':directoryGroupId/children/:childGroupId') @UnscopedParams('directoryGroupId','childGroupId') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('directoryGroupId',idSchema) parent:string,@ApiParam('childGroupId',idSchema) child:string) {
    return this.change(req.actor,parent,child,false);
  }

  private change(actor:Actor,parentId:string,childId:string,add:boolean) {
    const parent = parse(idSchema,parentId).toLowerCase();
    const child = parse(idSchema,childId).toLowerCase();
    return this.db.transaction(async tx=>{
      const {client} = tx;
      await this.access.lockPermissionChanges(client);
      await requireLiveAccountActor(client,this.access,actor,'directory-sync.manage');
      const {rows} = await client.query<{id:string;managed:boolean}>(`
        SELECT g.id,s.group_id IS NOT NULL OR m.group_id IS NOT NULL AS managed FROM permission_groups g
        LEFT JOIN directory_sync_groups s ON s.group_id=g.id LEFT JOIN sso_group_maps m ON m.group_id=g.id
        WHERE g.id=ANY($1::uuid[])`,[[parent,child]]);
      const owner = rows.find(row=>row.id===parent);
      if (!owner || !rows.some(row=>row.id===child)) throw missingDirectoryItem();
      if (owner.managed) throw readOnlyGroup();
      const current = await client.query<{child_id:string}>('SELECT child_id FROM directory_sync_group_edges WHERE parent_id=$1',[parent]);
      const children = new Set(current.rows.map(row=>row.child_id));
      if (children.has(child)===add) return;
      const affected = await affectedGroupProjects(client,[parent]);
      if (add) children.add(child);
      else children.delete(child);
      await replaceChildEdges(tx,parent,[...children]);
      if (add) await constrainGroupSessions(client,[child]);
      else await this.access.assertManagers(client,affected);
      tx.publish({type:'directory-sync.nesting.changed',payload:{parentId:parent,childId:child,operation:add?'added':'removed'}});
    });
  }
}
