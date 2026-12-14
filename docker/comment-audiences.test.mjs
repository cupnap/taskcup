import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ESLint} from 'eslint';

const eslint=new ESLint();
async function count(file,sql) {
  const statements=[sql].flat().map((query,index)=>'const _sql'+index+' = `'+query+'`;');
  const [result]=await eslint.lintText(statements.join('\n'), {filePath:'apps/api/src/'+file});
  assert.equal(result.messages.some(message=>message.fatal),false);
  return result.messages.filter(message=>message.ruleId==='taskcup/comment-audiences').length;
}

test('row-level permission functions cannot reenter comment queries through SQL fragments',async()=>{
  assert.equal(await count('modules/issues/activity.ts','WHERE comment_visible(c.kind,c.target,p.id,$1)'),1);
  assert.equal(await count('modules/issues/activity.ts','WHERE "activity_visible" (c.id,$1)'),1);
  assert.equal(await count('modules/issues/activity.ts','WHERE c.restriction=ANY(comment_subjects($1,p.id))'),1);
  assert.equal(await count('modules/query/fulltext.ts','SELECT * FROM comment_restrictions($1)'),1);
  assert.equal(await count('core/comment-audience.ts','SELECT comment_subjects($1,project_id) FROM candidates'),0);
  assert.equal(await count('modules/issues/activity.ts','WHERE c.restriction=ANY(audience.keys)'),0);
});

test('comment reads require an audience even on aggregate or nested GraphQL paths',async()=>{
  const mutants=[
    ['modules/dashboard/analytical-gadgets.ts',`SELECT count(*) FROM issue_comments c JOIN open i ON i.id=c.issue_id
      WHERE c.created_at >= current_date GROUP BY c.issue_id`],
    ['modules/dashboard/analytical-gadgets.ts',`SELECT min(c.created_at) FROM (\${matched}) q
      FULL JOIN issue_comments c ON c.issue_id=q.id OFFSET 0`],
    ['modules/views/activity.ts',`SELECT c.id,c.issue_id,c.author_id,c.created_at FROM issue_comments c
      \${person ? '' : 'JOIN selected i ON i.id=c.issue_id'} WHERE true`],
    ['modules/api-graph/reads.ts',`SELECT c.id,c.body FROM issue_comments c JOIN requested r ON r.id=c.issue_id`],
    ['modules/api-graph/reads.ts',`SELECT c.body FROM requested r
      JOIN "public"."issue_comments" AS c ON c.id=r.id AND c.issue_id=r."issueId"`],
    ['modules/dashboard/widgets.ts',`SELECT count(*) FILTER (WHERE c.visibility_kind='public') FROM issue_comments c`],
  ];
  for (const [file,sql] of mutants) assert.equal(await count(file,sql),1,sql);
  assert.equal(await count('modules/dashboard/analytical-gadgets.ts',
    "SELECT c.id FROM issue_comments c WHERE c.issue_id=$1 AND ${commentAudienceSql('c','ca.keys')}"),0);
  assert.equal(await count('modules/dashboard/analytical-gadgets.ts',
    "SELECT c.id FROM issue_comments c WHERE c.issue_id=$1 AND c.visibility_kind='public'"),0);
});

const queryFile='modules/dashboard/analytical-gadgets.ts';
for (const [name,mutants] of [
  ['comma-separated FROM',[
    'SELECT c.body FROM issues i, issue_comments c WHERE c.issue_id=i.id',
    'SELECT c.body FROM issues i JOIN projects p USING (project_id), issue_comments c',
    'SELECT c.body FROM issues i, ("public"."issue_comments" AS c JOIN users u ON u.id=c.author_id)',
    'SELECT c.body FROM (issue_comments c JOIN users u ON u.id=c.author_id)',
  ]],
  ['write RETURNING and TABLE',[
    'UPDATE issue_comments SET edited_at=now() WHERE id=$1 RETURNING body',
    'DELETE FROM issue_comments WHERE id=$1 RETURNING author_id',
    'INSERT INTO issue_comments(id,body) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET body=$2 RETURNING author_id',
    'WITH deleted AS (DELETE FROM issue_comments WHERE id=$1 RETURNING *) SELECT * FROM deleted',
    'TABLE issue_comments',
    'WITH visible AS (SELECT id FROM issues) TABLE issue_comments',
  ]],
  ['comment-derived relations',[
    'SELECT actor_id FROM query_comment_activity WHERE issue_id=$1',
    'SELECT document FROM query_documents WHERE is_comment',
    'SELECT reaction FROM issue_comment_reactions WHERE comment_id=$1',
    "SELECT h.old_value FROM issue_history h WHERE h.field LIKE 'commentBody.%'",
    "SELECT h.old_value FROM issue_history h WHERE h.field IN ('summary','commentBody.'||$1)",
  ]],
]) test('comment audience lint detects '+name,async()=>{
  for (const sql of mutants) assert.equal(await count(queryFile,sql),1,sql);
});

test('comment audience lint allows authorized reads and writes that return no comment data',async()=>{
  for (const sql of [
    "SELECT c.body FROM issues i, issue_comments c WHERE c.issue_id=i.id AND c.visibility_kind='public'",
    'SELECT c.body FROM ONLY (issue_comments) c WHERE c.visibility_kind=\'public\'',
    'SELECT "c".body FROM issues i, issue_comments "c" WHERE "c".visibility_kind=\'public\'',
    'UPDATE issue_comments SET edited_at=now() WHERE id=$1',
    'DELETE FROM issue_comments WHERE id=$1',
    'WITH deleted AS (DELETE FROM issue_comments WHERE id=$1), pending AS (UPDATE issues SET updated_at=now() RETURNING id) SELECT * FROM pending',
    'UPDATE issues SET updated_at=now() FROM issues i RETURNING i.id',
    'SELECT issues.id FROM issues JOIN projects USING (issue_comments)',
    'ALTER TABLE issue_comment_reactions ADD COLUMN token text',
    "SELECT h.actor_id FROM issue_history h WHERE h.field NOT LIKE 'commentBody.%'",
    'SELECT name FROM issues WHERE id IN (SELECT id FROM issues)',
  ]) assert.equal(await count(queryFile,sql),0,sql);
});

test('a documented indirect audience covers one read',async()=>{
  const file='modules/issues/comment-reactions.ts';
  const authorized='SELECT count(*) FROM issue_comment_reactions WHERE comment_id=$1';
  const added='SELECT user_id FROM issue_comment_reactions WHERE comment_id=$1';
  assert.equal(await count(file,authorized),0);
  assert.equal(await count(file,[authorized,added]),1);
});
