import assert from 'node:assert/strict';
import {test} from 'node:test';
import {planPlacements,type PlacementNode,type PlacementStep,type PlacementUpdate} from '../src/modules/peer-sync/placement-plan';

type Tree=Map<string,PlacementNode>;

// The destination's rules, written independently of the planner.
function violation(tree:Tree,id:string,next:PlacementNode) {
  const current=tree.get(id)!;
  if (next.parent===null && next.level===-1) return 'a subtask needs a parent';
  if (next.parent!==null && (next.level!==current.level || next.parent!==current.parent) && tree.get(next.parent) &&
      tree.get(next.parent)!.level!==next.level+1) return 'the parent is not one level above';
  if (next.level!==current.level && [...tree].some(([,child])=>child.parent===id && child.level!==next.level-1))
    return 'a child does not fit the new level';
  return null;
}

function replay(tree:Tree,steps:PlacementStep[],levels:Map<string,number>) {
  const state=new Map(tree);
  for (const step of steps) {
    const current=state.get(step.id)!;
    const next={level:step.typeId===undefined?current.level:levels.get(step.typeId)!,parent:step.parent===undefined?current.parent:step.parent};
    const problem=violation(state,step.id,next);
    assert.equal(problem,null,'step '+JSON.stringify(step)+' breaks a rule: '+String(problem)+' in '+JSON.stringify([...state]));
    state.set(step.id,next);
  }
  return state;
}

function random(seed:number) {
  let value=seed;
  return (n:number)=>{
    value=(value*1103515245+12345)%2147483648;
    return value%n;
  };
}

// A forest where every node obeys the rules: a parent one level up, subtasks never at the top.
function forest(next:(n:number)=>number,ids:string[]) {
  const tree:Tree=new Map();
  for (const id of ids) {
    const parents=[...tree].filter(([,node])=>node.level>=0);
    const top=next(3);
    if (parents.length && next(3)>0) {
      const [parent,above]=parents[next(parents.length)]!;
      tree.set(id,{level:above.level-1,parent});
    } else tree.set(id,{level:top===0?1:top===1?0:2,parent:null});
  }
  return tree;
}

const typeOf=(level:number)=>'type:'+String(level);
const levels=new Map([-1,0,1,2].map(level=>[typeOf(level),level]));

function updatesFor(target:Tree,ids:Iterable<string>):PlacementUpdate[] {
  return [...ids].map(id=>({id,level:target.get(id)!.level,typeId:typeOf(target.get(id)!.level),parent:target.get(id)!.parent}));
}

test('a retyped epic, its standard child and the subtask below reach the source hierarchy in valid steps',()=>{
  const tree:Tree=new Map([['101',{level:1,parent:null}],['102',{level:0,parent:'101'}],['103',{level:-1,parent:'102'}]]);
  const target:Tree=new Map([['101',{level:0,parent:null}],['102',{level:-1,parent:'101'}],['103',{level:-1,parent:'101'}]]);
  const plan=planPlacements(tree,updatesFor(target,target.keys()),()=>true);
  assert.deepEqual([...replay(tree,plan.steps,levels)],[...target]);
  assert.deepEqual([plan.deferred,plan.reread,plan.refused].map(set=>[...set]),[[],[],[]]);
});

test('a retyped parent alone moves its transferred children out of the way and asks to read them again',()=>{
  const tree:Tree=new Map([['101',{level:1,parent:null}],['102',{level:0,parent:'101'}],['103',{level:-1,parent:'102'}]]);
  const plan=planPlacements(tree,[{id:'101',level:0,typeId:typeOf(0)}],()=>true);
  const state=replay(tree,plan.steps,levels);
  assert.deepEqual(state.get('101'),{level:0,parent:null});
  assert.deepEqual([...plan.reread],['102']);
  const second=planPlacements(state,[{id:'102',level:-1,typeId:typeOf(-1),parent:'101'}],()=>true);
  const after=replay(state,second.steps,levels);
  assert.deepEqual([...after],[['101',{level:0,parent:null}],['102',{level:-1,parent:'101'}],['103',{level:-1,parent:'101'}]]);
  assert.deepEqual([...second.reread],['103']);
});

test('a standard issue promoted to an epic waits for its subtasks to arrive with it',()=>{
  const tree:Tree=new Map([['1',{level:0,parent:null}],['2',{level:-1,parent:'1'}]]);
  const alone=planPlacements(tree,[{id:'1',level:1,typeId:typeOf(1)}],()=>true);
  assert.deepEqual(alone.steps,[]);
  assert.deepEqual([...alone.deferred],['1']);
  assert.deepEqual([...alone.reread].sort(),['1','2']);
  const together=planPlacements(tree,[{id:'1',level:1,typeId:typeOf(1)},{id:'2',level:0,typeId:typeOf(0),parent:'1'}],()=>true);
  assert.deepEqual([...replay(tree,together.steps,levels)],[['1',{level:1,parent:null}],['2',{level:0,parent:'1'}]]);
});

test('a local child that the source does not know keeps its place and refuses the retype',()=>{
  const tree:Tree=new Map([['1',{level:1,parent:null}],['local',{level:0,parent:'1'}]]);
  const plan=planPlacements(tree,[{id:'1',level:0,typeId:typeOf(0)}],id=>id!=='local');
  assert.deepEqual(plan.steps,[]);
  assert.deepEqual([[...plan.deferred],[...plan.refused],[...plan.reread]],[['1'],['1'],[]]);
});

test('any hierarchy change delivered together is applied in steps that each satisfy the placement rules',()=>{
  for (let seed=1;seed<=400;seed++) {
    const next=random(seed);
    const ids=Array.from({length:3+next(9)},(_,index)=>String(index+1));
    const tree=forest(next,ids),target=forest(next,[...ids].sort(()=>next(3)-1));
    const plan=planPlacements(tree,updatesFor(target,ids),()=>true);
    const state=replay(tree,plan.steps,levels);
    assert.deepEqual([...plan.deferred],[],'seed '+String(seed)+' deferred a complete delivery');
    for (const id of ids) assert.deepEqual(state.get(id),target.get(id),'seed '+String(seed)+' left '+id+' off its source place');
  }
});

test('a partial delivery never breaks a placement rule and re-reads what it could not place',()=>{
  for (let seed=1;seed<=400;seed++) {
    const next=random(seed*7919);
    const ids=Array.from({length:3+next(9)},(_,index)=>String(index+1));
    const tree=forest(next,ids),target=forest(next,[...ids].sort(()=>next(3)-1));
    const delivered=ids.filter(()=>next(2)===0);
    const plan=planPlacements(tree,updatesFor(target,delivered),()=>true);
    replay(tree,plan.steps,levels);
    let state=tree,round=0,queue=new Set(delivered);
    // Re-reading what the plan asks for, together with what is still off its place, converges.
    for (;round<10;round++) {
      const result=planPlacements(state,updatesFor(target,queue),()=>true);
      state=replay(state,result.steps,levels);
      queue=new Set([...result.reread,...result.deferred]);
      if (!queue.size) break;
    }
    const off=ids.filter(id=>queue.has(id));
    assert.ok(round<10,'seed '+String(seed)+' never settled: '+JSON.stringify(off));
  }
});

test('a record whose obstacle was read in the same batch is not read again, so a stuck placement does not loop',()=>{
  const tree:Tree=new Map([['1',{level:0,parent:null}],['2',{level:-1,parent:'1'}]]);
  const plan=planPlacements(tree,[{id:'1',level:1,typeId:typeOf(1)}],()=>true,id=>id==='1' || id==='2');
  assert.deepEqual([[...plan.deferred],[...plan.reread]],[['1'],[]]);
});
