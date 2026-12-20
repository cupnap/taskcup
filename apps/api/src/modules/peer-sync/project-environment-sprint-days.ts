import type {Transaction} from '../../core';
import type {SourceSprint} from './project-environment';

const dayMs=86_400_000;
const formats=new Map<string,Intl.DateTimeFormat>();

function dayIn(zone:string,moment:number) {
  let format=formats.get(zone);
  if (!format) {
    format=new Intl.DateTimeFormat('en',{timeZone:zone,calendar:'iso8601',numberingSystem:'latn',year:'numeric',month:'2-digit',day:'2-digit'});
    formats.set(zone,format);
  }
  const parts=new Map(format.formatToParts(moment).map(part=>[part.type,part.value]));
  return [parts.get('year')?.padStart(4,'0'),parts.get('month'),parts.get('day')].join('-');
}

// The first moment of a day: some days have no midnight, and not every day has 24 hours.
function dayStart(zone:string,day:string) {
  let before=Date.parse(day)-dayMs,start=Date.parse(day)+dayMs;
  while (start-before>1) {
    const middle=Math.floor((before+start)/2);
    if (dayIn(zone,middle)<day) before=middle; else start=middle;
  }
  return start;
}
const moment=(value:number)=>new Date(value).toISOString();
const dayAfter=(day:string)=>moment(Date.parse(day)+dayMs).slice(0,10);

// Sources write a day as a date or as its midnight in UTC. Another moment belongs to the day it has where it is shown.
function dayOf(value:string|null|undefined,zone:string) {
  if (!value) return null;
  return /^\d{4}-\d{2}-\d{2}(?:T00:00(?::00(?:\.0+)?)?Z)?$/u.test(value)?value.slice(0,10):dayIn(zone,Date.parse(value));
}

// A sprint planned by calendar days starts with its first day and lasts through the last one, both where Taskcup shows them.
export function sprintsInZone(sprints:readonly SourceSprint[],zone:string,now=Date.now()):SourceSprint[] {
  const today=dayIn(zone,now);
  return sprints.map(sprint=>{
    if (!sprint.calendar) return sprint;
    const start=dayOf(sprint.startDate,zone),end=dayOf(sprint.endDate,zone);
    const planned=end!==null && end<today?'closed':start!==null && start<=today?'active':'future';
    const state=sprint.calendar==='state' || start===null && end===null?sprint.state:planned;
    const {completeDate:_completeDate,...rest}=sprint;
    return {...rest,state,startDate:start,endDate:end,...start!==null&&{openDate:moment(dayStart(zone,start))},
      ...state==='closed'&&{completeDate:end===null?null:moment(dayStart(zone,dayAfter(end))-1)}};
  });
}

// Everyone without a choice of their own sees the time zone of the site.
export async function siteZone(client:Pick<Transaction['client'],'query'>) {
  const {rows:[row]}=await client.query<{zone:string}>("SELECT admin_site_setting_text('timeZone') AS zone");
  return row!.zone;
}
