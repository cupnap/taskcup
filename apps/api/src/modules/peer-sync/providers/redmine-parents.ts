import {z} from 'zod';
import type {SourceProject} from '../project-source';
import {read,redmineId,type RedmineTransport} from './redmine-http';
import {issueAvailability} from './redmine-records';

const batch=100;
const maxDepth=20;
const node=z.object({id:redmineId,project:z.object({id:redmineId}).optional(),is_private:z.boolean().optional(),parent:z.object({id:redmineId}).optional()});
const list=z.object({issues:z.array(z.unknown())});
type Node=z.output<typeof node>;

async function lookup(transport:RedmineTransport,ids:string[],known:Map<string,Node|null>) {
  for (let start=0;start<ids.length;start+=batch) {
    const chunk=ids.slice(start,start+batch);
    const params=new URLSearchParams({issue_id:chunk.join(','),status_id:'*',limit:String(batch)});
    const found=read(list,await transport.json('/issues.json?'+params)).issues.flatMap(raw=>{
      const row=node.safeParse(raw);
      return row.success?[row.data]:[];
    });
    for (const id of chunk) known.set(id,null);
    for (const row of found) if (known.has(row.id)) known.set(row.id,row);
  }
}

// A destination subtask needs a top-level parent in the same project, while Redmine nests issues to any depth
// and across projects. Each parent resolves to its highest visible ancestor inside the transferred project.
export async function resolveParents(transport:RedmineTransport,project:SourceProject,issues:unknown[]) {
  const known=new Map<string,Node|null>();
  for (const raw of issues) {
    const row=node.safeParse(raw);
    if (row.success) known.set(row.data.id,row.data);
  }
  const usable=(id:string)=>{
    const row=known.get(id);
    return row?issueAvailability(row,project)==='available':false;
  };
  const wanted=new Set([...known.values()].flatMap(row=>row?.parent?[row.parent.id]:[]));
  const frontier=(ids:Iterable<string>)=>{
    const unknown=new Set<string>();
    for (const id of ids) {
      let current:string|undefined=id;
      const seen=new Set<string>();
      while (current && known.has(current) && usable(current) && !seen.has(current)) {
        seen.add(current);
        current=known.get(current)?.parent?.id;
      }
      if (current && !known.has(current)) unknown.add(current);
    }
    return [...unknown];
  };
  let pending=frontier(wanted);
  for (let depth=0;depth<maxDepth && pending.length;depth++) {
    await lookup(transport,pending,known);
    pending=frontier(pending);
  }
  const roots=new Map<string,string|null>();
  for (const id of wanted) {
    let root:string|null=null,current:string|undefined=id;
    const seen=new Set<string>();
    while (current && usable(current) && !seen.has(current)) {
      seen.add(current);
      root=current;
      current=known.get(current)?.parent?.id;
    }
    roots.set(id,root);
  }
  return roots;
}
