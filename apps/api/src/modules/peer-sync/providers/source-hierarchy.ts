import type {SourceType} from '../project-environment';
import type {SourceValue} from '../project-source';

export type SourceLevel=NonNullable<SourceType['level']>;
export type HierarchyNode={type:SourceValue;level:SourceLevel;parent:string|null};
export type Placement={type:SourceValue;level:SourceLevel;parent:string|null};

const maxDepth=20;
const rank:Record<SourceLevel,number>={unknown:2,epic:1,standard:0,subtask:-1};

function variant(type:SourceValue,natural:SourceLevel,level:SourceLevel):SourceValue {
  if (level===natural) return type;
  const depth=rank[natural]-rank[level];
  return {id:type.id+':'+level,name:(depth>0?'↳'.repeat(depth):'↑')+' '+type.name};
}

// Taskcup places a child exactly one level below its parent, while these sources nest any work type under any other.
// A type therefore also appears at every lower level it can take, and a subtask type also appears as top-level work.
export function typeVariants(type:SourceValue,level:SourceLevel):SourceType[] {
  const levels:SourceLevel[]=level==='subtask'?['subtask','standard']:level==='standard'?['standard','subtask']:[level,'standard','subtask'];
  return levels.map(next=>({...variant(type,level,next),level:next}));
}

// Nodes hold the transferred project's readable issues with their natural levels. A parent outside them leaves the issue at the top.
// Under a parent of an unknown level the issue keeps its own type; under a subtask it hangs from the subtask's parent.
export function hierarchyPlacements(nodes:ReadonlyMap<string,HierarchyNode>) {
  const placed=new Map<string,Placement>();
  const place=(id:string,depth:number):Placement|undefined=>{
    const known=placed.get(id);
    if (known) return known;
    const node=nodes.get(id);
    if (!node) return;
    const parent=node.parent!==null && depth<maxDepth && node.parent!==id?place(node.parent,depth+1):undefined;
    let result:Placement;
    if (!parent) {
      const level=node.level==='subtask'?'standard':node.level;
      result={type:variant(node.type,node.level,level),level,parent:null};
    } else if (parent.level==='unknown') result={type:node.type,level:node.level,parent:node.parent};
    else {
      const level=parent.level==='epic'?'standard':'subtask';
      result={type:variant(node.type,node.level,level),level,parent:parent.level==='subtask'?parent.parent:node.parent};
    }
    placed.set(id,result);
    return result;
  };
  return (id:string)=>place(id,0);
}
