import {Controller,Get,Inject,Req} from '@nestjs/common';
import {taskcupPipeline, idSchema,pageResultSchema,searchPageSchema} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,Database,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {byName,queryPage} from '../../core/pagination';

const kindSchema=z.enum(['projects','groups']);
const search=searchPageSchema.extend({ids:taskcupPipeline(taskcupPipeline(z.string().max(3699).transform(text=>text.split(','))).pipe(z.array(idSchema).max(100))).optional()});
const option=z.object({id:idSchema,name:z.string(),key:z.string().optional()});

@Controller('admin/policies/directory')
@Require('policies.manage')
export class PolicyDirectory {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService){}
  @Get(':kind') @UnscopedParams('kind') @ApiResponse(pageResultSchema(option))
  entries(@Req() req:ActorRequest,@ApiParam('kind',kindSchema) kind:unknown,@ApiQuery(search) query:unknown) {
    const category=parse(kindSchema,kind);
    const page=parse(search,query);
    const visible=this.access.accessibleProjects(req.actor,'project.settings.view','read');
    const source=category==='projects'
      ? {sql:`SELECT p.id,p.name,p.key FROM projects p JOIN (${visible.sql}) allowed ON allowed.id=p.id`,
        values:[...visible.values] as unknown[],search:"lower(p.name || ' ' || p.key)"}
      : {sql:'SELECT p.id,p.name FROM permission_groups p',values:[] as unknown[],search:'lower(p.name)'};
    const term='$'+source.values.push(page.q??null);
    const ids='$'+source.values.push(page.ids??null);
    return queryPage<z.infer<typeof option>>(this.db,{
      sql:source.sql+` WHERE (${term}::text IS NULL OR strpos(${source.search},lower(${term}))>0)
        AND (${ids}::uuid[] IS NULL OR p.id=ANY(${ids}))`,values:source.values,
    },page,byName);
  }
}
