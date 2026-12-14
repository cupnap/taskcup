import type { ObservabilityHealth } from '@taskcup/shared';
import { requestBuckets, type DiagnosticTelemetry } from '../../core/diagnostics/telemetry';

type Labels = Record<string,string|number>;
export function prometheus(health: ObservabilityHealth, telemetry: DiagnosticTelemetry, node:string) {
  function sample(name:string,value:number,labels?: Labels) {
    const suffix = Object.entries({...labels,node}).map(([key,label])=>
      `${key}="${String(label).replaceAll('\\','\\\\').replaceAll('"','\\"').replaceAll('\n','\\n')}"`).join(',');
    return `taskcup_${name}{${suffix}} ${value}`;
  }
  const lines: string[] = [];
  function family(name:string,type:'gauge'|'counter'|'histogram',help:string,values: string[]) {
    lines.push(`# HELP taskcup_${name} ${help}`,`# TYPE taskcup_${name} ${type}`,...values);
  }
  const http = telemetry.http();
  family('http_requests_total','counter','Completed requests by registered route, method and HTTP status.',
    http.flatMap(({route,method,statuses})=>[...statuses].map(([status,count])=>sample('http_requests_total',count,{route,method,status}))));
  const duration = 'http_request_duration_seconds';
  family(duration,'histogram','Request duration in seconds by registered route and method.',http.flatMap(({route,method,count,totalSeconds,buckets})=>{
    const labels = {route,method};
    return [...requestBuckets.map((le,i)=>sample(duration+'_bucket',buckets[i]!,{...labels,le})),
      sample(duration+'_bucket',count,{...labels,le:'+Inf'}),sample(duration+'_sum',totalSeconds,labels),sample(duration+'_count',count,labels)];
  }));
  family('http_in_flight','gauge','Requests currently in flight.',[sample('http_in_flight',telemetry.inFlight)]);
  family('pool_connections','gauge','Database and TQL pool connections and waiters.',
    health.pools.flatMap(({name,used,idle,waiting,capacity})=>Object.entries({used,idle,waiting,capacity}).map(([state,value])=>
      sample('pool_connections',value,{pool:name,state}))));
  for (const [metric,field,help] of [
    ['queue_pending','pending','Eligible queue entries, capped at 10000. Outbox reflects its slowest durable consumer.'],
    ['queue_oldest_seconds','oldestSeconds','Age in seconds of the oldest eligible entry by queue.'],
    ['queue_failures_last_hour','failed','Terminal queue failures during the last hour, capped at 10000.'],
  ] as const) family(metric,'gauge',help,health.queues.map(queue=>sample(metric,queue[field],{queue:queue.name})));
  family('health_state','gauge','Check state. 0 operational, 1 warning, 2 critical, 3 unknown.',
    health.checks.map(({name,state})=>sample('health_state',{ok:0,warning:1,critical:2,unknown:3}[state],{check:name})));
  family('health_sample_timestamp_seconds','gauge','Unix timestamp of the latest health sample.',
    [sample('health_sample_timestamp_seconds',Date.parse(health.sampledAt)/1000)]);
  const runtime = health.runtime;
  for (const [name,value,help] of [
    ['process_uptime_seconds',runtime.uptimeSeconds,'Process uptime in seconds.'],
    ['process_event_loop_delay_seconds',runtime.eventLoopDelaySeconds,'Event loop delay p99 over the sampling window.'],
    ['process_resident_memory_bytes',runtime.rssBytes,'Process resident memory in bytes.'],
    ['process_heap_used_bytes',runtime.heapUsedBytes,'V8 heap used in bytes.'],
    ['process_heap_limit_bytes',runtime.heapLimitBytes,'V8 heap size limit in bytes.'],
  ] as const) family(name,'gauge',help,[sample(name,value)]);
  family('process_cpu_seconds_total','counter','Process CPU time in seconds.',[
    sample('process_cpu_seconds_total',runtime.cpuUserSeconds,{mode:'user'}),
    sample('process_cpu_seconds_total',runtime.cpuSystemSeconds,{mode:'system'}),
  ]);
  return lines.join('\n') + '\n';
}
