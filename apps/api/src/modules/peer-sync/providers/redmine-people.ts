import {z} from 'zod';
import {SourceFailure,type SourcePage,type SourcePerson,type SourceProject} from '../project-source';
import {invalid,read,redmineId,redmineMeta,redminePerson,redmineProjectId,type RedmineTransport} from './redmine-http';
import {sourcePerson} from './source-people';

const pageSize=100;
// https://www.redmine.org/projects/redmine/wiki/Rest_Memberships: the principal is either a user or a group.
const memberships=redmineMeta.extend({memberships:z.array(z.object({user:redminePerson.optional(),group:redminePerson.optional()}))});
// https://www.redmine.org/projects/redmine/wiki/Rest_Users: mail follows the user's privacy preference, status is for administrators.
const user=z.object({user:z.object({id:redmineId,mail:z.string().email().max(254).optional(),status:z.number().int().optional()})});

async function withEmail(transport:RedmineTransport,person:SourcePerson):Promise<SourcePerson> {
  const raw=await transport.optional('/users/'+person.id+'.json');
  const found=raw===undefined?undefined:user.safeParse(raw);
  if (!found?.success || found.data.user.id!==person.id) return person;
  const {mail,status}=found.data.user;
  return sourcePerson({id:person.id,names:[person.name],email:mail,active:status===undefined || status===1});
}

export async function redminePeople(transport:RedmineTransport,project:SourceProject,cursor:string|null):Promise<SourcePage<SourcePerson>> {
  if (cursor!==null && !/^\d{1,9}$/u.test(cursor)) throw new SourceFailure('invalid-cursor');
  const start=Number(cursor??0);
  const params=new URLSearchParams({offset:String(start),limit:String(pageSize)});
  const data=read(memberships,await transport.json('/projects/'+redmineProjectId(project)+'/memberships.json?'+params,cursor!==null));
  if (data.offset!==undefined && data.offset!==start) throw invalid();
  const people=new Map<string,SourcePerson>();
  for (const row of data.memberships) {
    if (row.user) people.set(row.user.id,await withEmail(transport,row.user));
    else if (row.group) people.set(row.group.id,row.group);
  }
  const received=data.memberships.length;
  if (!received && start<data.total_count) throw new SourceFailure('retry');
  return {items:[...people.values()],next:start+received<data.total_count?String(start+received):null};
}
