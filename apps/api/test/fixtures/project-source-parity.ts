import assert from 'node:assert/strict';
import type {SourceEnvironment} from '../../src/modules/peer-sync/project-environment';
import type {ProjectSource,SourceIssue,SourceProject} from '../../src/modules/peer-sync/project-source';

type Available=Extract<SourceIssue,{availability:'available'}>;

export async function scannedRecords(source:ProjectSource,project:SourceProject):Promise<{environment:SourceEnvironment;issues:Available[]}> {
  const environment=await source.environment!(project);
  const context={projectKey:project.key,environment},issues:Available[]=[];
  let cursor={page:null as string|null,watermark:null as string|null};
  do {
    const page=await source.issues(project,cursor,context);
    issues.push(...page.items.filter((issue):issue is Available=>issue.availability==='available'));
    cursor={page:page.next,watermark:page.watermark};
  } while (cursor.page!==null);
  return {environment,issues};
}

// Markdown gives a checklist item no id, so each reading names its items anew.
const comparable=(issue:SourceIssue)=>JSON.parse(JSON.stringify(issue,(key,value:unknown)=>key==='localId'?undefined:value)) as unknown;

// A queued issue is read on its own, and the next scan compares it with the page: any difference rewrites the issue back and forth.
export async function assertSameRecords(source:ProjectSource,project:SourceProject) {
  const {environment,issues}=await scannedRecords(source,project);
  assert.ok(issues.length>0,'the fixture has no issues');
  for (const issue of issues)
    assert.deepEqual(comparable(await source.readIssue!(project,{id:issue.id,key:issue.key},{projectKey:project.key,environment})),comparable(issue),issue.key);
  return {environment,issues};
}
