import {Readable} from 'node:stream';
import type {SourceEnvironment,SourceHistory,EnvironmentCapability} from '../../src/modules/peer-sync/project-environment';
import {SourceFailure,type ProjectSource,type SourceIssue,type SourceItem,type SourcePage,type SourcePerson,type SourceProject} from '../../src/modules/peer-sync/project-source';

type RecordSet={project:SourceProject;issues:SourceIssue[];people:SourcePerson[];details:Map<string,SourceItem[]>;files:Map<string,Buffer>;
  environment?:SourceEnvironment;history?:SourceHistory[]};

// A source with stable record IDs, no update timestamps suitable for ordering and no notifications.
export class RescanSource implements ProjectSource {
  readonly capabilities:ProjectSource['capabilities'];
  readonly environment?:ProjectSource['environment'];
  readonly history?:ProjectSource['history'];
  constructor(readonly data:RecordSet) {
    const capabilities:EnvironmentCapability[]=[];
    if (data.environment) {
      capabilities.push(...Object.keys(data.environment) as (keyof SourceEnvironment)[]);
      this.environment=async()=>data.environment!;
    }
    if (data.issues.some(i=>i.availability==='available' && i.environment?.rank!=null)) capabilities.push('rank');
    if (data.history) {
      capabilities.push('history');
      this.history=async(project,issues,cursor)=>{
        if (project.id!==data.project.id) throw new SourceFailure('unavailable');
        const requested=new Set(issues.map(i=>i.id));
        const allowed=new Set(data.issues.filter(i=>i.availability==='available' && requested.has(i.id)).map(i=>i.id));
        const history=data.history!.filter(h=>allowed.has(h.issueId));
        const index=Number(cursor??0);
        return {items:history.slice(index,index+1),next:index+1<history.length?String(index+1):null};
      };
    }
    this.capabilities={changes:'rescan',webhooks:false,writeBack:false,...capabilities.length&&{environment:capabilities}};
  }

  private page<T extends {id:string}>(values:T[],after:string|null):SourcePage<T> {
    const rest=values.filter(v=>after===null || v.id>after).sort((a,b)=>a.id.localeCompare(b.id));
    return {items:rest.slice(0,1),next:rest.length>1?rest[0]!.id:null};
  }
  async projects(page:string|null) {return this.page([this.data.project],page);}
  async issues(project:SourceProject,cursor:{page:string|null}) {
    if (project.id!==this.data.project.id) throw new SourceFailure('unavailable');
    return {...this.page(this.data.issues,cursor.page),watermark:null};
  }
  async readIssue(project:SourceProject,requested:{id:string}) {
    const row=project.id===this.data.project.id && this.data.issues.find(i=>i.id===requested.id);
    if (!row) throw new SourceFailure('unavailable');
    return row;
  }
  changes(project:SourceProject,cursor:{page:string|null}) {return this.issues(project,cursor);}
  async details(_project:SourceProject,issue:{id:string},kind:SourceItem['kind']):Promise<SourcePage<SourceItem>> {
    return {items:this.data.details.get(issue.id)?.filter(item=>item.kind===kind)??[],next:null};
  }
  async people(_project:SourceProject,page:string|null) {return this.page(this.data.people,page);}
  async attachment(_project:SourceProject,issue:{id:string},id:string,maxBytes:number) {
    const file=this.data.files.get(issue.id+':'+id);
    if (!file || file.length>maxBytes) throw new SourceFailure('unavailable');
    return Readable.from([file]);
  }
}
