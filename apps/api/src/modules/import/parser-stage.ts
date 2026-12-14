import {issueKeySchema,type ImportPreview,type ImportProblem} from '@taskcup/shared';
import type {Client} from 'pg';
import {ApiError} from '../../core/errors';
import type {ImportItem,ImportPreparation} from './preview';

const interruption = () => new ApiError(409,'IMPORT_CANCELLED','Import validation was interrupted');
const problemOrder = {issues:0,projects:1,users:2,links:3};
export const sortProblems = (a:ImportProblem,b:ImportProblem) =>
  problemOrder[a.section ?? 'issues']-problemOrder[b.section ?? 'issues'] || a.row-b.row;

export class ImportStage {
  private hasIssueReferences = false;
  private hasLinks = false;
  private hasNamedParents = false;

  constructor(private readonly client:Client,private readonly id:string,private readonly lease:string) {}

  async start() {
    await this.client.query(`CREATE TEMP TABLE import_prepared_items (
      sequence int GENERATED ALWAYS AS IDENTITY,phase int NOT NULL,priority int NOT NULL DEFAULT 0,
      line int NOT NULL,display_line int NOT NULL,value jsonb NOT NULL
    ); CREATE TEMP TABLE import_input_refs (line int PRIMARY KEY,display_line int NOT NULL,source text,parent text,external_parent boolean NOT NULL);
    CREATE TEMP TABLE import_input_names (kind text NOT NULL,name text NOT NULL,PRIMARY KEY(kind,name));
    CREATE TEMP TABLE import_reference_problems (line int,display_line int NOT NULL,field text NOT NULL,code text NOT NULL,section text)`);
  }

  async rows(items:ImportItem[]) {
    this.hasLinks ||= items.some(item => item.kind==='link');
    for (let start=0;start<items.length;start+=256) await this.client.query(
      `INSERT INTO import_prepared_items(phase,line,display_line,value)
       SELECT CASE item->>'kind' WHEN 'user' THEN 0 WHEN 'project' THEN 1 WHEN 'role' THEN 2
         WHEN 'issue' THEN 3 WHEN 'attachment' THEN 5 ELSE 4 END,
         (item->>'row')::int,coalesce(item->>'displayRow',item->>'row')::int,item
       FROM jsonb_array_elements($1::jsonb) AS entries(item)`,[JSON.stringify(items.slice(start,start+256))],
    );
  }

  async references(preparation:ImportPreparation,display:(line:number)=>number = line => line) {
    const {ids,parents} = preparation;
    if (!ids.size && !parents.size) return;
    this.hasIssueReferences = true;
    const rows = new Map<number,[number,number,string|null,string|null,boolean]>();
    for (const [source,lines] of ids) for (const line of typeof lines === 'number' ? [lines] : lines)
      rows.set(line,[line,display(line),source,null,false]);
    for (const [line,parent] of parents) {
      const entry = rows.get(line);
      const external = issueKeySchema.safeParse(parent).success;
      if (entry) { entry[3] = parent; entry[4] = external; }
      else rows.set(line,[line,display(line),null,parent,external]);
    }
    await this.client.query(
      `INSERT INTO import_input_refs(line,display_line,source,parent,external_parent)
       SELECT (v->>0)::int,(v->>1)::int,v->>2,v->>3,(v->>4)::boolean FROM jsonb_array_elements($1::jsonb) AS r(v)`,
      [JSON.stringify([...rows.values()])],
    );
    ids.clear();
    parents.clear();
  }

  async names(kind:string,names:Set<string>) {
    if (!names.size) return;
    await this.client.query(`INSERT INTO import_input_names(kind,name) SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`,[kind,[...names]]);
    names.clear();
  }

  async recognized(kind:string,values:Set<string>) {
    if (!values.size) return new Set<string>();
    const {rows} = await this.client.query<{name:string}>(
      'SELECT name FROM import_input_names WHERE kind=$1 AND name=ANY($2::text[])',[kind,[...values]],
    );
    return new Set(rows.map(({name}) => name));
  }

  async namedParents(rows:{source:string;title:string}[]) {
    if (!rows.length) return;
    if (!this.hasNamedParents) {
      await this.client.query('CREATE TEMP TABLE import_named_source_rows (source text NOT NULL,title text NOT NULL)');
      this.hasNamedParents = true;
    }
    await this.client.query(`INSERT INTO import_named_source_rows(source,title)
      SELECT source,title FROM jsonb_to_recordset($1::jsonb) AS a(source text,title text)`,[JSON.stringify(rows)]);
  }

  async countCatalogue(summary:ImportPreview) {
    const {rows} = await this.client.query<{kind:'projects'|'versions'|'components';count:number}>(
      `SELECT kind,count(*)::int FROM import_input_names WHERE kind IN ('projects','components','versions') GROUP BY kind`,
    );
    for (const {kind,count} of rows) summary.entities[kind] = count;
  }

  async problems(problems:ImportProblem[],offset=0) {
    for (let start=0;start<problems.length;start+=256) {
      const result = await this.client.query(
        `WITH job AS MATERIALIZED (
           SELECT id FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR UPDATE
         ) INSERT INTO import_job_problems(job_id,ordinal,problem)
         SELECT job.id,$3+(position-1)::integer,item FROM job
           CROSS JOIN jsonb_array_elements($4::jsonb) WITH ORDINALITY source(item,position)
         ON CONFLICT (job_id,ordinal) DO UPDATE SET problem=EXCLUDED.problem`,
        [this.id,this.lease,offset+start,JSON.stringify(problems.slice(start,start+256))],
      );
      if (!result.rowCount) throw interruption();
    }
  }

  async graph(summary:ImportPreview) {
    if (!this.hasIssueReferences && !this.hasLinks) return;
    await this.client.query(`CREATE TEMP TABLE import_unique_refs AS
      SELECT source,min(line) AS line,count(*)>1 AS ambiguous FROM import_input_refs WHERE source IS NOT NULL GROUP BY source;
      CREATE UNIQUE INDEX ON import_unique_refs(source); ANALYZE import_unique_refs; ANALYZE import_input_refs`);
    await this.client.query(`INSERT INTO import_reference_problems(line,display_line,field,code)
      SELECT r.line,r.display_line,'sourceId','DUPLICATE_REFERENCE' FROM import_input_refs r
        JOIN import_unique_refs s ON s.source=r.source WHERE s.ambiguous;
      INSERT INTO import_reference_problems(line,display_line,field,code)
      SELECT r.line,r.display_line,'parent',CASE WHEN s.ambiguous THEN 'AMBIGUOUS_REFERENCE' ELSE 'UNKNOWN_REFERENCE' END
      FROM import_input_refs r LEFT JOIN import_unique_refs s ON s.source=r.parent
      WHERE r.parent IS NOT NULL AND (s.ambiguous OR s.line IS NULL AND NOT r.external_parent)`);
    const {rowCount:edges} = await this.client.query(`CREATE TEMP TABLE import_parent_edges AS
      SELECT r.line,s.line AS parent FROM import_input_refs r JOIN import_unique_refs s ON s.source=r.parent WHERE NOT s.ambiguous`);
    if (edges) await this.orderParents(summary);
    if (this.hasLinks) await this.checkLinks();
    const {rows:[bad]} = await this.client.query<{count:number}>('SELECT count(*)::int FROM import_reference_problems');
    if (!bad?.count) return;
    const {rows:[invalid]} = await this.client.query<{count:number}>(`WITH removed AS (
        DELETE FROM import_prepared_items i USING import_reference_problems b WHERE i.line=b.line
        AND (i.phase IN (3,5) OR i.phase=4 AND i.value->>'kind'='issueLink') RETURNING i.phase
      ) SELECT count(*) FILTER(WHERE phase=3)::int AS count FROM removed`);
    if (summary.valid !== null) summary.valid -= invalid!.count;
    const problemSql = `jsonb_strip_nulls(jsonb_build_object('row',display_line,'section',section,
      'field',CASE WHEN section IS NULL THEN field END,'code',code))`;
    const {rows:samples} = await this.client.query<{problem:ImportProblem}>(`SELECT ${problemSql} AS problem
      FROM import_reference_problems ORDER BY section NULLS FIRST,display_line,field LIMIT 100`);
    const saved = await this.client.query(`WITH job AS MATERIALIZED (
        SELECT id FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR UPDATE
      ) INSERT INTO import_job_problems(job_id,ordinal,problem)
      SELECT job.id,$3+(row_number() OVER(ORDER BY section NULLS FIRST,display_line,field)-1)::int,${problemSql}
      FROM job CROSS JOIN import_reference_problems
      ON CONFLICT (job_id,ordinal) DO UPDATE SET problem=EXCLUDED.problem`,[this.id,this.lease,summary.problemCount]);
    if (!saved.rowCount) throw interruption();
    summary.problemCount += bad.count;
    summary.problems = [...summary.problems,...samples.map(({problem}) => problem)].sort(sortProblems).slice(0,100);
  }

  private async checkLinks() {
    await this.client.query(`INSERT INTO import_reference_problems(line,display_line,field,code,section)
      SELECT NULL,r.display_line,'target','UNKNOWN_REFERENCE','links' FROM import_prepared_items r
      LEFT JOIN import_unique_refs x ON x.source=r.value->'link'->>'from'
      LEFT JOIN import_unique_refs y ON y.source=r.value->'link'->>'to'
      WHERE r.phase=4 AND r.value->>'kind'='link' AND (x.line IS NULL OR x.ambiguous OR y.line IS NULL OR y.ambiguous);
      DELETE FROM import_prepared_items i USING import_reference_problems p
      WHERE p.section='links' AND i.phase=4 AND i.value->>'kind'='link' AND i.line=p.display_line`);
  }

  async resolveNamedParents() {
    if (!this.hasNamedParents) return;
    await this.client.query(`CREATE TEMP TABLE import_named_parents AS
      SELECT title,min(source) AS source FROM import_named_source_rows GROUP BY title HAVING count(*)=1;
      CREATE UNIQUE INDEX ON import_named_parents(title);
      CREATE INDEX ON import_input_refs(source);
      WITH resolved AS (
        UPDATE import_input_refs target SET parent=names.source FROM import_named_parents names
        WHERE target.parent=names.title AND NOT EXISTS(SELECT FROM import_input_refs r WHERE r.source=target.parent)
        RETURNING target.line,target.parent
      ) UPDATE import_prepared_items i SET value=jsonb_set(i.value,'{issue,parent}',to_jsonb(r.parent))
        FROM resolved r WHERE i.phase=3 AND i.line=r.line`);
  }

  private async orderParents(summary:ImportPreview) {
    await this.client.query(`CREATE UNIQUE INDEX ON import_parent_edges(line);
      CREATE INDEX ON import_parent_edges(parent); ANALYZE import_parent_edges`);
    // Walk outward from roots. Every row has at most one parent, so chains
    // that enter a cycle are unreachable and the recursion needs no path arrays.
    await this.client.query(`CREATE TEMP TABLE import_ordered_refs AS
      WITH RECURSIVE tree(line,depth) AS (
        SELECT parent,0 FROM import_parent_edges e WHERE NOT EXISTS(SELECT FROM import_parent_edges p WHERE p.line=e.parent)
        GROUP BY parent
        UNION ALL SELECT e.line,t.depth+1 FROM tree t JOIN import_parent_edges e ON e.parent=t.line
      ) SELECT line,depth FROM tree; CREATE UNIQUE INDEX ON import_ordered_refs(line); ANALYZE import_ordered_refs`);
    await this.client.query(`INSERT INTO import_reference_problems(line,display_line,field,code)
      SELECT e.line,r.display_line,'parent','CIRCULAR_REFERENCE' FROM import_parent_edges e
      JOIN import_input_refs r USING(line) LEFT JOIN import_ordered_refs s USING(line) WHERE s.line IS NULL`);
    await this.client.query(`UPDATE import_prepared_items target SET priority=source.depth-$1-1
      FROM import_ordered_refs source WHERE target.line=source.line AND target.phase=3`,[summary.total]);
  }

  async publish() {
    await this.client.query('CREATE INDEX ON import_prepared_items(phase,priority,sequence)');
    let after = [-1,0,0];
    let count = 0;
    for (;;) {
      const {rows:[result]} = await this.client.query<{phase:number;priority:number;sequence:number;count:number}>(
        `WITH job AS MATERIALIZED (
           SELECT id FROM import_jobs WHERE id=$1 AND lease=$2 AND state='running' FOR UPDATE
         ), page AS MATERIALIZED (
           SELECT phase,priority,sequence,display_line,value FROM import_prepared_items
           WHERE (phase,priority,sequence)>($3::int,$4::int,$5::int) AND EXISTS(SELECT FROM job)
           ORDER BY phase,priority,sequence LIMIT 1000
         ), saved AS (
           INSERT INTO import_job_rows(job_id,ordinal,line,value)
           SELECT job.id,$6+(row_number() OVER(ORDER BY phase,priority,sequence)-1)::int,display_line,value FROM page CROSS JOIN job
           ON CONFLICT (job_id,ordinal) DO UPDATE SET line=EXCLUDED.line,value=EXCLUDED.value
           RETURNING 1
         ) SELECT phase,priority,sequence,(SELECT count(*)::int FROM saved) AS count
         FROM page ORDER BY phase DESC,priority DESC,sequence DESC LIMIT 1`,[this.id,this.lease,...after,count],
      );
      if (!result) return count;
      after = [result.phase,result.priority,result.sequence];
      count += result.count;
    }
  }
}
