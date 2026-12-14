import { Inject, Injectable, type BeforeApplicationShutdown } from '@nestjs/common';
import { SpanKind, SpanStatusCode } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { TracerProvider, BatchSpanProcessor, TraceIdRatioBasedSampler, type SpanExporter } from '@opentelemetry/sdk-trace';
import type { NextFunction, Request, Response } from 'express';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { getHeapStatistics } from 'node:v8';
import type { ObservabilityProfile } from '@taskcup/shared';
import { Database } from '../database';
import { DiagnosticLogger, routeTemplate } from './logging';
import { traceExporter } from './otlp';

export const requestBuckets = [0.005,0.01,0.025,0.05,0.1,0.25,0.5,1,2.5,5,10] as const;
const methods = new Set(['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']);
const resources = new Set(['Timeout','Immediate','TCPServerWrap','TCPSocketWrap','PipeWrap','SignalWrap','MessagePort',
  'FSReqCallback','FSReqPromise','ProcessWrap','TTYWrap','UDPWrap','GetAddrInfoReqWrap','GetNameInfoReqWrap']);

type RouteCounters = ObservabilityProfile['http'][number] & { buckets: number[]; statuses: Map<number,number> };

function tracing(exporter: SpanExporter) {
  const ratio = Number(process.env.OTEL_TRACES_SAMPLER_ARG ?? 0.1);
  const provider = new TracerProvider({
    resource:resourceFromAttributes({'service.name':'taskcup-api'}),
    sampler:new TraceIdRatioBasedSampler(Number.isFinite(ratio) ? Math.min(1,Math.max(0,ratio)) : 0.1),
    spanProcessors:[new BatchSpanProcessor({exporter,
      maxQueueSize:1024,maxExportBatchSize:128,exportTimeoutMillis:3000,
    })],
  });
  return {provider,tracer:provider.getTracer('taskcup-api')};
}

@Injectable()
export class DiagnosticTelemetry extends DiagnosticLogger implements BeforeApplicationShutdown {
  private readonly eventLoop = monitorEventLoopDelay({resolution:20});
  private readonly tracing?: ReturnType<typeof tracing>;
  private readonly routes = new Map<string, RouteCounters>();
  private delaySeconds = 0;
  requests = 0;
  serverErrors = 0;
  inFlight = 0;

  constructor(@Inject(Database) db: Database) {
    super();
    this.eventLoop.enable();
    // Only operators can opt in. Instrument only the registered HTTP route and status.
    try {
      const exporter = traceExporter(db.pool);
      if (exporter) this.tracing = tracing(exporter);
    } catch {
      this.warn('Invalid OTLP configuration','Diagnostics');
    }
  }

  resetRuntimeWindow() {
    this.delaySeconds = this.eventLoop.count ? this.eventLoop.percentile(99)/1e9 : 0;
    this.eventLoop.reset();
  }

  runtime(): ObservabilityProfile['runtime'] {
    const memory = process.memoryUsage();
    const cpu = process.cpuUsage();
    return {uptimeSeconds:process.uptime(),eventLoopDelaySeconds:this.delaySeconds,rssBytes:memory.rss,
      heapUsedBytes:memory.heapUsed,heapLimitBytes:getHeapStatistics().heap_size_limit,
      cpuUserSeconds:cpu.user/1e6,cpuSystemSeconds:cpu.system/1e6};
  }

  profile(): ObservabilityProfile {
    const counts = new Map<string,number>();
    for (const name of process.getActiveResourcesInfo()) {
      const key = resources.has(name) ? name : 'Other';
      counts.set(key,(counts.get(key) ?? 0) + 1);
    }
    return {runtime:this.runtime(),resources:[...counts].map(([name,count])=>({name,count})),
      http:this.http().map(({method,route,count,errors,totalSeconds})=>({method,route,count,errors,totalSeconds}))
        .sort((a,b)=>b.totalSeconds-a.totalSeconds).slice(0,30)};
  }

  http() { return [...this.routes.values()]; }

  trackRequest(req: Request, res: Response, next: NextFunction) {
    const started = performance.now();
    const method = methods.has(req.method) ? req.method : 'OTHER';
    const span = this.tracing?.tracer.startSpan(method,{kind:SpanKind.SERVER});
    this.inFlight++;
    const finish = () => {
      res.off('finish',finish);
      res.off('close',finish);
      this.inFlight--;
      const seconds = (performance.now()-started)/1000;
      const status = res.writableFinished ? res.statusCode : 499;
      const route = routeTemplate(req.route?.path);
      this.record(method,route,status,seconds);
      const traceId = span?.isRecording() ? span.spanContext().traceId : undefined;
      if (span) {
        const attributes = {'http.request.method':method,'http.response.status_code':status};
        span.setAttributes(route==='unmatched route' ? attributes : {...attributes,'http.route':route});
        if (route !== 'unmatched route') span.updateName(`${method} ${route}`);
        if (status >= 500 || status === 499) span.setStatus({code:SpanStatusCode.ERROR});
        span.end();
      }
      this.emit({component:'http',event:'request',level:status>=500?'error':status===499?'warn':'info',
        method,route,status,durationMs:Math.round(seconds*1000)},traceId);
    };
    res.once('finish',finish);
    res.once('close',finish);
    next();
  }

  private record(method: string, route: string, status: number, seconds: number) {
    const key = method + ' ' + route;
    let counters = this.routes.get(key);
    if (!counters) {
      counters = {route,method,count:0,errors:0,totalSeconds:0,buckets:requestBuckets.map(()=>0),statuses:new Map()};
      this.routes.set(key,counters);
    }
    this.requests++;
    counters.count++;
    if (status>=500) { this.serverErrors++; counters.errors++; }
    counters.totalSeconds += seconds;
    counters.statuses.set(status,(counters.statuses.get(status) ?? 0)+1);
    for (const [i,edge] of requestBuckets.entries()) if (seconds <= edge) counters.buckets[i]!++;
  }

  async beforeApplicationShutdown() {
    this.eventLoop.disable();
    // The outbound policy still needs the database pool while pending spans are flushed.
    await this.tracing?.provider.shutdown().catch(()=>this.warn('Telemetry shutdown','Diagnostics'));
  }
}
