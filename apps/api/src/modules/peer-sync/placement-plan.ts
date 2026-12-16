// Orders imported hierarchy changes so that every step satisfies the destination's placement rules:
// a child sits exactly one level below its parent, a subtask always has a parent, and an issue
// changes level only when all its children fit the new level.
export type PlacementNode={level:number;parent:string|null};
export type PlacementUpdate={id:string;level:number;typeId?:string;parent?:string|null};
export type PlacementStep={id:string;typeId?:string;parent?:string|null;final:boolean};
export type PlacementPlan={steps:PlacementStep[];deferred:Set<string>;reread:Set<string>;refused:Set<string>};

// bound: a transferred record that can be read again. read: a record this batch already read, which a new read would not change.
export function planPlacements(nodes:ReadonlyMap<string,PlacementNode>,updates:PlacementUpdate[],bound:(id:string)=>boolean,
  read:(id:string)=>boolean=id=>updates.some(update=>update.id===id)):PlacementPlan {
  const state=new Map(nodes);
  const pending=new Map(updates.filter(update=>state.has(update.id)).map(update=>[update.id,update]));
  const steps:PlacementStep[]=updates.filter(update=>!state.has(update.id)).map(({id,typeId,parent})=>({id,typeId,parent,final:true}));
  const deferred=new Set<string>(),reread=new Set<string>(),refused=new Set<string>();
  const node=(id:string)=>state.get(id)!;
  const parentOf=(update:PlacementUpdate)=>update.parent===undefined?node(update.id).parent:update.parent;
  const children=(id:string)=>[...state].flatMap(([child,value])=>value.parent===id?[child]:[]);
  const parentFits=(level:number,parent:string|null)=>{
    if (parent===null) return level!==-1;
    const above=state.get(parent);
    return !above || above.level===level+1;
  };
  const blockers=(id:string,level:number)=>level===node(id).level?[]:children(id).filter(child=>node(child).level!==level-1);
  // A child the pass cannot move stays in the way, so nothing is moved for an update it refuses.
  const held=(update:PlacementUpdate)=>blockers(update.id,update.level).some(child=>!bound(child));
  const fits=(update:PlacementUpdate)=>{
    const current=node(update.id),parent=parentOf(update);
    if (current.level===update.level && current.parent===parent) return true;
    return parentFits(update.level,parent) && !blockers(update.id,update.level).length;
  };
  const move=(id:string,level:number,parent:string|null,typeId?:string)=>{
    steps.push({id,...typeId!==undefined&&{typeId},parent,final:false});
    state.set(id,{level,parent});
    if (!pending.has(id) && !read(id)) reread.add(id);
  };
  const order=()=>[...pending.values()].sort((a,b)=>b.level-a.level || node(a.id).level-node(b.id).level || (a.id<b.id?-1:1));
  const settle=()=>{
    for (let ready=order().find(fits);ready;ready=order().find(fits)) {
      steps.push({id:ready.id,typeId:ready.typeId,parent:ready.parent,final:true});
      state.set(ready.id,{level:ready.level,parent:parentOf(ready)});
      pending.delete(ready.id);
    }
  };
  // One step that removes an obstacle without breaking a placement rule, or false when none is left.
  const unblock=(update:PlacementUpdate)=>{
    const current=node(update.id),parent=parentOf(update);
    if (held(update)) return false;
    for (const child of blockers(update.id,update.level)) {
      const own=pending.get(child),level=node(child).level;
      if (own && own.level!==-1 && !blockers(child,own.level).length) {move(child,own.level,null,own.typeId);return true;}
      if (level>=0 && bound(child)) {move(child,level,null);return true;}
      if (!own && level===-1 && update.level===-1 && parent!==null && state.get(parent)?.level===0 && bound(child)) {move(child,-1,parent);return true;}
    }
    if (!parentFits(update.level,parent) && update.level>=0 && !(current.level===update.level && current.parent===null) &&
        !blockers(update.id,update.level).length) {
      move(update.id,update.level,null,update.typeId);
      return true;
    }
    return false;
  };
  settle();
  for (let guard=0;pending.size && guard<4*state.size;guard++) {
    if (!order().some(unblock)) break;
    settle();
  }
  for (const update of order()) {
    deferred.add(update.id);
    const parent=parentOf(update),obstacles=blockers(update.id,update.level);
    if (held(update)) {refused.add(update.id);continue;}
    // Only a record this batch did not read can change the outcome; reading the rest again would repeat it.
    const unread=[...obstacles,...parent!==null && !parentFits(update.level,parent)?[parent]:[]].filter(id=>bound(id) && !read(id));
    if (unread.length) for (const id of [update.id,...unread]) reread.add(id);
  }
  return {steps,deferred,reread,refused};
}
