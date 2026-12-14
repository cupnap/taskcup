import type { Pool } from 'pg';

export const growingBuilds = 600_000;

// A busy project retains twelve builds per linked issue, one passing and eleven failing.
export async function seedGrowingBuilds(pool:Pool, projectId:string, publisherId:string, linked:number) {
  for (let start=0;start<growingBuilds;start+=200_000) await pool.query(`
    WITH records AS (
      INSERT INTO devops_records(project_id,publisher_id,provider,pipeline_id,external_id,kind,
        revision,last_updated,status,item)
      SELECT $1,$2,'github','shipping-ci',n::text,'build',1,now()-n*interval '45 seconds',status,
        jsonb_build_object('kind','build','provider','github','pipelineId','shipping-ci','externalId',n::text,
          'displayName','Сборка конвейера отгрузок №'||n,'lastUpdated',now()-n*interval '45 seconds','status',status,'url',null)
      FROM generate_series($3::int,$3+199999) n
      CROSS JOIN LATERAL (SELECT CASE WHEN n<$4 THEN 'successful' ELSE 'failed' END AS status) state
      RETURNING id,external_id
    )
    INSERT INTO devops_issue_links(record_id,issue_id)
    SELECT r.id,i.id FROM records r JOIN issues i ON i.project_id=$1 AND i.number=(r.external_id::int%$4)*4+1
  `,[projectId,publisherId,start,linked]);
}
