import assert from 'node:assert/strict';
import {test} from 'node:test';
import {roadmap} from './fixtures/project-source-github';
import {changeIssue,iterationField,iterationValue,next,projectValues,sprintRows,transfer,type Context} from './fixtures/project-sync-github';

const week={id:'a1b2c3d4',title:'Iteration 1',startDate:'2024-12-01',duration:14};
// The earlier project leads, so the iteration of Roadmap is an ordinary field until that project is closed.
function followed({remote:{state}}:Context) {
  state.boards=[{...roadmap(),number:1,id:'PVT_1',title:'Earlier plan',fields:[iterationField('PVTIF_earlier',[])]},
    {...roadmap(),fields:[iterationField('PVTIF_sprint',[],[week])]}];
  state.items={2:[{id:'PVTI_2',values:[iterationValue('PVTIF_sprint',week)]}]};
}

test('an iteration field that becomes the sprint timeline leaves no second copy of the sprint in a field',async t=>{
  const result=await transfer(t,followed);
  assert.deepEqual(await projectValues(result),[['Sprint','Iteration 1']]);
  result.remote.state.boards[0]!.closed=true;
  await next(result);
  assert.deepEqual(await sprintRows(result),[{name:'Iteration 1',members:[2]}],'the issue did not change on GitHub');
  assert.deepEqual(await projectValues(result),[]);
});

test('an iteration field the user left out does not come back as sprints',async t=>{
  const result=await transfer(t,followed,{PVTIF_sprint:'skip'});
  result.remote.state.boards[0]!.closed=true;
  await changeIssue(result);
  assert.deepEqual(await sprintRows(result),[]);
  assert.deepEqual(await projectValues(result),[]);
});

test('an iteration field the user put into a field of the project stays there',async t=>{
  const result=await transfer(t,followed),{f,projectId}=result;
  const {rows:[field]}=await f.db.pool.query<{id:string}>("SELECT id FROM customfield_definitions WHERE owner_project_id=$1 AND name='Roadmap: Sprint'",[projectId]);
  await f.db.pool.query(`UPDATE peer_project_passes SET mapping=jsonb_set(mapping,'{fields}',$2) WHERE source_site_id=$1`,[result.site.id,{PVTIF_sprint:field!.id}]);
  result.remote.state.boards[0]!.closed=true;
  await changeIssue(result);
  assert.deepEqual(await sprintRows(result),[]);
  assert.deepEqual(await projectValues(result),[['Sprint','Iteration 1']]);
});

test('an issue planned in Taskcup keeps its sprint there and still counts in the finished iterations it had',async t=>{
  const result=await transfer(t),{f,projectId,remote:{state}}=result;
  const {rows:[local]}=await f.db.pool.query<{id:string}>(`INSERT INTO board_sprints(project_id,board_id,name,status)
    SELECT $1,id,'Local planning','planned' FROM boards WHERE project_id=$1 AND kind='scrum' RETURNING id`,[projectId]);
  await f.db.pool.query('UPDATE issues SET board_sprint_id=$2 WHERE project_id=$1 AND number=2',[projectId,local!.id]);
  state.boards[0]!.fields.push(iterationField('PVTIF_sprint',[{id:'b2c3d4e5',title:'Iteration 2',startDate:'2099-01-01',duration:14}],[week]));
  state.items[2]![0]!.values.push(iterationValue('PVTIF_sprint',week));
  await changeIssue(result);
  assert.deepEqual(await sprintRows(result),[{name:'Iteration 1',members:[2]},{name:'Iteration 2',members:[]}]);
  const {rows}=await f.db.pool.query('SELECT board_sprint_id AS sprint FROM issues WHERE project_id=$1 AND number=2',[projectId]);
  assert.deepEqual(rows,[{sprint:local!.id}]);
});

test('an iteration starts and ends with its days where Taskcup shows them',async t=>{
  const result=await transfer(t,({remote:{state}})=>{
    state.boards[0]!.fields.push(iterationField('PVTIF_sprint',[],[week]));
  });
  const days=async()=>(await result.f.db.pool.query(`SELECT (started_at AT TIME ZONE admin_site_setting_text('timeZone'))::text AS started,
    (completed_at AT TIME ZONE admin_site_setting_text('timeZone'))::text AS completed,start_date::text AS first,end_date::text AS last
    FROM board_sprints WHERE project_id=$1`,[result.projectId])).rows;
  const shown=[{started:'2024-12-01 00:00:00',completed:'2024-12-14 23:59:59.999',first:'2024-12-01',last:'2024-12-14'}];
  assert.deepEqual(await days(),shown);
  for (const zone of ['Europe/Helsinki','America/Los_Angeles']) {
    await result.f.db.pool.query("UPDATE admin_site_settings SET settings=jsonb_set(settings,'{timeZone}',to_jsonb($1::text))",[zone]);
    await next(result);
    assert.deepEqual(await days(),shown,zone);
  }
});
