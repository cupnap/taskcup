import assert from 'node:assert/strict';
import {test} from 'node:test';
import {planPlacements,type PlacementNode} from '../src/modules/peer-sync/placement-plan';

// Event 1: the source retypes an epic to standard work (YouTrack/Azure deliver only the retyped issue).
// Event 2: in Taskcup the epic also holds a local child the source does not know, so the retype is refused.
// The transferred child must keep its parent: nothing was placed, so nothing should have been moved out of the way.
test('a refused retype does not detach the transferred children of the refused issue',()=>{
  const tree=new Map<string,PlacementNode>([['epic',{level:1,parent:null}],['child',{level:0,parent:'epic'}],['local',{level:0,parent:'epic'}]]);
  const plan=planPlacements(tree,[{id:'epic',level:0,typeId:'standard'}],id=>id!=='local');
  const moved=plan.steps.filter(step=>step.id!=='epic');
  assert.deepEqual([...plan.refused],['epic'],'the retype is refused for the local child');
  assert.deepEqual(moved,[],'steps taken for a refused retype: '+JSON.stringify(plan.steps)+' reread='+JSON.stringify([...plan.reread]));
});
