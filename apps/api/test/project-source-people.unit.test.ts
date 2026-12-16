import {test} from 'node:test';
import assert from 'node:assert/strict';
import {personShape} from '../src/modules/peer-sync/providers/jira-project-http';
import {read} from '../src/modules/peer-sync/providers/source-http';

test('https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-users/ preserves former authors with blank or hidden email addresses',()=>{
  const deleted={accountId:'712020:archived',displayName:'Former warehouse planner',active:false};
  for (const profile of [deleted,{...deleted,emailAddress:null},{...deleted,emailAddress:''}]) {
    assert.deepEqual(read(personShape,profile),{id:deleted.accountId,name:deleted.displayName,active:false});
  }
});
