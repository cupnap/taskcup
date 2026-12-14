import {Get,Header,Inject,Req} from '@nestjs/common';
import {taskcupPipeline, taskcupNumber,entityPropertyKeySchema,entityPropertyValueSchema,pageSchema,type Actor} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,Database,parse,Require,type ActorRequest} from '../../core';
import {activityVisible} from '../../core/activity-audience';
import {ApiQuery,ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {RestV3} from '../../core/rest-api';
import {restExternalIds} from '../../core/rest-ids';
import {siteBaseUrl} from '../../core/site-settings';

const limit = 1000;
const syncQuery = z.object({
  since:taskcupPipeline(z.string().regex(/^\d{1,15}$/).transform(Number)).prefault('0'),
  nextPageToken:pageSchema.shape.cursor,
  expand:z.enum(['properties']).optional(),
}).strict();
const properties = z.object({key:entityPropertyKeySchema,value:entityPropertyValueSchema}).array();
const item = z.object({
  worklogId:taskcupNumber().int().positive(),updatedTime:taskcupNumber().int().nonnegative(),properties,
});
const syncResponse = z.object({
  values:item.array(),since:taskcupNumber().int(),until:taskcupNumber().int(),lastPage:z.boolean(),
  self:z.string(),nextPage:z.string().optional(),
});
type Feed = 'updated'|'deleted';


@RestV3('worklog')
@Require('project.list')
export class RestWorklogSync {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  @Get('updated')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(syncResponse)
  updated(@Req() req:ActorRequest,@ApiQuery(syncQuery) raw:unknown) {
    return this.read(req.actor,'updated',parse(syncQuery,raw));
  }

  @Get('deleted')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(syncResponse)
  deleted(@Req() req:ActorRequest,@ApiQuery(syncQuery) raw:unknown) {
    return this.read(req.actor,'deleted',parse(syncQuery,raw));
  }

  private async read(actor:Actor,kind:Feed,{since,nextPageToken,expand}:z.output<typeof syncQuery>) {
    const visible = this.access.visibleIssueReferences(actor,false,'w.issue_id');
    const projects = this.access.possibleIssueProjects(actor);
    const values:unknown[] = [...visible.values];
    const offset = values.length;
    const projectSql = projects.sql.replace(/\$(\d+)/g,(_,n:string)=>'$' + (offset+Number(n)));
    values.push(...projects.values);
    const bind = (value:unknown) => '$' + values.push(value);
    const actorParam = bind(actor.id), start = bind(since + 1);
    const updated = kind==='updated';
    const table = updated ? 'worklog_entries' : 'worklog_tombstones';
    const timestamp = updated ? 'updated_at' : 'deleted_at';
    const identity = updated ? 'id' : 'rest_id';
    const includeProperties = updated && expand==='properties';
    const {items,nextCursor,watermark,base} = await this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[time]} = await client.query<{watermark:string}>(
        "SELECT floor(extract(epoch FROM statement_timestamp()-interval '1 minute')*1000)::bigint AS watermark",
      );
      const watermark = Number(time!.watermark);
      const end = bind(watermark + 1);
      type Entry = {id:string;external:string|null;stamp:Date;properties?:Record<string,z.output<typeof entityPropertyValueSchema>>};
      const {items,nextCursor} = await queryPage<Entry>(this.db,{
        with:`WITH audience AS MATERIALIZED (
          SELECT id,permission_subjects(${actorParam},id,false) AS subjects FROM (${projectSql}) projects
        ) `,
        // Anchor at the feed index so LIMIT can stop after enough visible
        // entries. A flattened join can scan both tables and sort the result.
        sql:`SELECT w.${identity} AS id,w.rest_id AS external,w.${timestamp} AS stamp${includeProperties ? ',w.properties' : ''} FROM ${table} w
          JOIN LATERAL (
            SELECT a.subjects FROM (${visible.sql}) i JOIN audience a ON a.id=i.project_id OFFSET 0
          ) allowed ON true
          WHERE w.${timestamp}>=to_timestamp(${start}::double precision/1000)
            AND w.${timestamp}<to_timestamp(${end}::double precision/1000)
            AND ${activityVisible('w.restriction','allowed.subjects')}`,
        values,cursorContext:JSON.stringify(['worklog.sync',kind,since,actor.id,actor.token?.id]),
        tupleSeek:updated,
      },{limit,cursor:nextPageToken},updated
        ? {keys:[{column:'stamp',nulls:'first'}],id:{column:'id',nulls:'first'}}
        : {keys:[{column:'stamp'}],id:{column:'id'}},client);
      return {items,nextCursor,watermark,base:await siteBaseUrl(client)};
    });
    // The cursor uses the immutable UUID so assigning an ID between pages
    // never changes a worklog's position in the updated feed.
    const assigned = await restExternalIds(this.db.pool,'worklog_entries',items.flatMap(({external,id})=>external===null ? [id] : []));
    const results = items.flatMap(({id,external,stamp,properties})=>{
      const numeric = external ?? assigned.get(id);
      return numeric ? [{worklogId:Number(numeric),updatedTime:stamp.getTime(),
        properties:Object.entries(properties ?? {}).map(([key,value])=>({key,value}))}] : [];
    });
    const self = base + '/rest/api/3/worklog/' + kind + '?since=' + since + (expand ? '&expand='+expand : '');
    return {values:results,since,until:nextCursor ? items.at(-1)!.stamp.getTime() : Math.max(since,watermark),
      lastPage:!nextCursor,self,...(nextCursor && {nextPage:self+'&nextPageToken='+encodeURIComponent(nextCursor)})};
  }
}
