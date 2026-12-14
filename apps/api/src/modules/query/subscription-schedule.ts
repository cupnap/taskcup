import {Cron, CronDate} from 'croner';
import type {FilterSubscriptionSchedule} from '@taskcup/shared';
import {ApiError} from '../../core';
import {positiveSetting} from '../../core/token-admission';

const invalidSchedule = () => new ApiError(400,'INVALID_INPUT','Invalid filter subscription schedule');
const minuteMs = 60_000;
const options = (timezone:string) => ({timezone,alternativeWeekdays:true,domAndDow:true} as const);

function nextInterval(minutes:number,zone:string,boundary:Date) {
  const local = new CronDate(boundary,zone);
  const midnight = Date.UTC(local.year,local.month,local.day);
  const wallMinute = local.hour*60+local.minute;
  let slot = Math.min(1440,(Math.floor(wallMinute/minutes)+1)*minutes);
  // The first occurrence of a repeated wall time can precede the boundary.
  // Step through wall-clock slots until one maps to an instant in the future.
  for (;;) {
    const stamp = new Date(midnight+slot*minuteMs).toISOString().slice(0,19);
    const instant = new CronDate(stamp,zone).getDate();
    if (instant>boundary) return instant;
    slot = Math.min((Math.floor(slot/1440)+1)*1440,slot+minutes);
  }
}

const maximum = [59,59,23,31,12,7,2099];
function quartzParts(expression:string) {
  const parts = expression.toUpperCase().trim().split(/\s+/);
  if (![6,7].includes(parts.length) || Number(parts[3] === '?')+Number(parts[5] === '?') !== 1)
    throw invalidSchedule();
  // A step starting at one value continues through the end of that field.
  const normalized = parts.map((part,index)=>part.replace(/(^|,)(\d+)\/(?=\d)/g,
    (_match,separator:string,start:string)=>separator+start+'-'+maximum[index]+'/'));
  normalized[5] = normalized[5] === 'L' ? 'SAT' : normalized[5]!.replace(/\bTUES\b/g,'TUE');
  return normalized;
}

function lastDayOffset(parts:string[],offset:number,zone:string,boundary:Date) {
  if (offset>30) throw invalidSchedule();
  const local = new CronDate(boundary,zone);
  local.day = 1;
  local.hour = local.minute = local.second = local.ms = 0;
  const opts = options(zone);
  const months = new Cron(`0 0 0 1 ${parts[4]} * ${parts[6]??'*'}`,opts);
  // Validate the time fields even when the selected months have no valid day.
  const time = parts.slice(0,3).join(' ');
  new Cron(time+' 1 * *',opts);
  const finalYear = parts[6] && parts[6] !== '*' ? 2099 : local.year+400;
  for (let month = months.nextRun(new Date(local.getTime()-1000)); month;) {
    const date = new CronDate(month,zone);
    if (date.year>finalYear) break;
    const day = new Date(Date.UTC(date.year,date.month+1,0)).getUTCDate()-offset;
    if (day>0) {
      const next = new Cron(`${time} ${day} ${date.month+1} * ${date.year}`,opts).nextRun(boundary);
      if (next) return next;
    }
    month = months.nextRun(month);
  }
  return null;
}

export function minSubscriptionIntervalMs(adminMinutes = 0) {
  return Math.max(positiveSetting('FILTER_SUBSCRIPTION_MIN_INTERVAL_SECONDS',60)*1000,adminMinutes*minuteMs);
}

export function nextSubscriptionRun(schedule:FilterSubscriptionSchedule, after:Date, last?:Date|null, minIntervalMinutes=0) {
  const gap = minSubscriptionIntervalMs(minIntervalMinutes);
  const boundary = new Date(last ? Math.max(+after,+last+gap-1) : +after);
  const zone = schedule.timeZone ?? 'UTC';
  try {
    if (schedule.kind === 'interval') return nextInterval(schedule.minutes,zone,boundary);
    if (schedule.kind === 'cron') {
      const parts = quartzParts(schedule.expression);
      const offset = /^L-(\d+)$/.exec(parts[3]!);
      if (offset) return lastDayOffset(parts,Number(offset[1]),zone,boundary);
      return new Cron(parts.join(' '),options(zone)).nextRun(boundary);
    }
    const [hour,minute] = schedule.time.split(':').map(Number);
    const day = schedule.kind === 'monthly' ? (schedule.day === 'last' ? 'L' : schedule.day) : '*';
    const weekdays = schedule.kind === 'weekly' ? schedule.days.join(',') : '*';
    return new Cron(`0 ${minute} ${hour} ${day} * ${weekdays}`,options(zone)).nextRun(boundary);
  } catch {
    throw invalidSchedule();
  }
}
