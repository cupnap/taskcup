import {registerBackfill} from '../../core';

export const dependencyProjects = 'plans.dependency_projects';

registerBackfill({
  name:dependencyProjects,
  touches:['issue_links'],
  async fill(client,after,size) {
    // Lock links before reading their source project. A concurrent issue
    // move updates the same link rows as part of its transaction.
    const tail = after === null ? '' : 'AND id>$2';
    const {rows} = await client.query<{id:string}>(
      `SELECT id FROM issue_links
       WHERE kind='blocks' AND plan_source_project_id IS NULL ${tail}
       ORDER BY id LIMIT $1 FOR UPDATE`,after === null ? [size] : [size,after],
    );
    if (rows.length) await client.query(
      `UPDATE issue_links l SET plan_source_project_id=i.project_id
       FROM issues i WHERE i.id=l.source_id AND l.id=ANY($1::uuid[])`,[rows.map(({id}) => id)],
    );
    return {lastId:rows.at(-1)?.id ?? null,count:rows.length};
  },
});
