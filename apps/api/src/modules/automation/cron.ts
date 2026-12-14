import {ApiError} from '../../core';

const invalid = (): never => {throw new ApiError(400,'INVALID_INPUT','Invalid UTC cron expression');};
const months = ['JAN','FEB','MAR','APR','MAY','JUN','JUL','AUG','SEP','OCT','NOV','DEC'];
const weekdays = ['SUN','MON','TUE','WED','THU','FRI','SAT'];

function numbers(field:string, min:number, max:number, names?:string[]) {
  const result = new Set<number>();
  function parse(raw:string) {
    const named=names?.indexOf(raw) ?? -1;
    const value=named>=0 ? min+named : /^\d{1,4}$/.test(raw) ? Number(raw) : NaN;
    return Number.isInteger(value) && value>=min && value<=max ? value : invalid();
  }
  for (const item of field.split(',')) {
    const parts=item.split('/');
    if (parts.length>2 || (parts[1]!==undefined && !/^[1-9]\d{0,3}$/.test(parts[1]))) invalid();
    const interval=Number(parts[1]??1);
    const range=parts[0]!.split('-');
    if (range.length>2 || interval>max-min+1) invalid();
    const all=parts[0]==='*';
    const first=all?min:parse(range[0]!);
    const last=all?max:range[1]===undefined?(parts[1]?max:first):parse(range[1]);
    if (last<first) invalid();
    for (let n=first;n<=last;n+=interval) result.add(n);
  }
  return [...result].sort((a,b)=>a-b);
}

function dayOfMonth(raw:string) {
  if (raw==='L') return (_year:number,_month:number,day:number,last:number)=>day===last;
  if (raw==='LW' || /^(?:[1-9]|[12]\d|3[01])W$/.test(raw)) {
    return (year:number,month:number,day:number,last:number)=>{
      const target=raw==='LW'?last:Number(raw.slice(0,-1));
      if (target>last) return false;
      const weekday=new Date(Date.UTC(year,month-1,target)).getUTCDay();
      const adjusted=weekday===6?target+(target===1?2:-1):weekday===0?target+(target===last?-2:1):target;
      return day===adjusted;
    };
  }
  const allowed=numbers(raw==='?'?'*':raw,1,31);
  return (_year:number,_month:number,day:number)=>allowed.includes(day);
}

function dayOfWeek(raw:string) {
  const special=/^([A-Z]{3}|[0-7])(?:(L)|#([1-5]))$/.exec(raw);
  const allowed=numbers(special?.[1]??(raw==='?'?'*':raw),0,7,weekdays)
    .map(value=>value%7);
  return (day:number,last:number,weekday:number)=>allowed.includes(weekday) &&
    (!special || (special[2]?day+7>last:Math.ceil(day/7)===Number(special[3])));
}

const dayMs=86_400_000;
const minuteMs=60_000;
const calendarCycle=146097; // The Gregorian calendar repeats every 400 years.

export function parseAutomationCron(expression:string) {
  const parts=expression.trim().toUpperCase().split(/\s+/);
  if (parts.length!==5) invalid();
  const [minute,hour,dom,month,dow]=parts;
  const minutes=numbers(minute!,0,59),hours=numbers(hour!,0,23);
  const allowedMonths=new Set(numbers(month!,1,12,months));
  const domMatches=dayOfMonth(dom!),dowMatches=dayOfWeek(dow!);
  const either=!['*','?'].includes(dom!) && !['*','?'].includes(dow!);
  const times=hours.flatMap(h=>minutes.map(m=>h*60+m));
  if (times.some((time,i)=>i>0 && time-times[i-1]!<5)) invalid();

  function matchesDay(midnight:number) {
    const date=new Date(midnight);
    const month=date.getUTCMonth()+1;
    if (!allowedMonths.has(month)) return false;
    const year=date.getUTCFullYear(),day=date.getUTCDate();
    const last=new Date(Date.UTC(year,month,0)).getUTCDate();
    const a=domMatches(year,month,day,last),b=dowMatches(day,last,date.getUTCDay());
    return either ? a || b : a && b;
  }
  // A short gap across midnight only matters if both dates can actually match.
  if (1440+times[0]!-times.at(-1)!<5) {
    const start=Date.UTC(2000,0,1);
    let previous=matchesDay(start-dayMs);
    for (let i=0;i<calendarCycle;i++) {
      const current=matchesDay(start+i*dayMs);
      if (previous && current) invalid();
      previous=current;
    }
  }
  const reverse=[...times].reverse();
  function occurrence(at:Date,direction:1|-1) {
    const boundary=at.getTime();
    let midnight=Math.floor(boundary/dayMs)*dayMs;
    for (let i=0;i<=calendarCycle;i++,midnight+=direction*dayMs) {
      if (!matchesDay(midnight)) continue;
      const sequence=direction===1?times:reverse;
      const minute=sequence.find(m=>direction===1 ? midnight+m*minuteMs>boundary : midnight+m*minuteMs<=boundary);
      if (minute!==undefined) return new Date(midnight+minute*minuteMs);
    }
    return null;
  }
  return Object.assign((after:Date)=>occurrence(after,1),{latest:(at:Date)=>occurrence(at,-1)});
}
