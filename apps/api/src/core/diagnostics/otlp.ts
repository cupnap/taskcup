import { ExportResultCode, parseKeyPairsIntoRecord, type ExportResult } from '@opentelemetry/core';
import { JsonTraceSerializer } from '@opentelemetry/otlp-transformer';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace';
import { setTimeout as delay } from 'node:timers/promises';
import { siteOutbound } from '../outbound';
import { outboundUrl, type OutboundPolicyStore } from '../outbound-policy';

const exportTimeoutMs = 2000;
const retryable = new Set([429,502,503,504]);

function retryDelay(header: string | undefined) {
  if (!header) return 1000;
  if (/^\d+$/.test(header)) return Number(header) * 1000;
  const time = Date.parse(header);
  return Number.isFinite(time) ? Math.max(0,time-Date.now()) : 1000;
}

export function traceExporter(db: OutboundPolicyStore): SpanExporter | undefined {
  const specific = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  const configured = specific || process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (process.env.OTEL_SDK_DISABLED === 'true' || !configured) return;
  // Validate the original authority before URL normalization can rewrite it.
  const endpoint = outboundUrl(configured);
  if (!specific) endpoint.pathname = endpoint.pathname.replace(/\/$/,'') + '/v1/traces';
  const url = endpoint.href;
  const headers = Object.fromEntries([
    ...Object.entries(parseKeyPairsIntoRecord(process.env.OTEL_EXPORTER_OTLP_HEADERS)),
    ...Object.entries(parseKeyPairsIntoRecord(process.env.OTEL_EXPORTER_OTLP_TRACES_HEADERS)),
  ].map(([key,value]) => [key.toLowerCase(),value]));
  headers['content-type'] = 'application/json';
  const client = siteOutbound(db);

  async function send(spans: ReadableSpan[]) {
    const serialized = JsonTraceSerializer.serializeRequest(spans);
    if (!serialized) throw Error('OTLP trace serialization failed');
    const body = Buffer.from(serialized);
    const signal = AbortSignal.timeout(exportTimeoutMs);
    const request = () => client.request(url,{method:'POST',headers,body,signal});
    const deadline = performance.now() + exportTimeoutMs;
    let reply = await request();
    if (retryable.has(reply.status)) {
      const ms = retryDelay(reply.headers['retry-after']);
      if (ms < deadline-performance.now()) {
        await delay(ms,undefined,{signal});
        reply = await request();
      }
    }
    if (reply.status < 200 || reply.status >= 300) throw Error('OTLP collector rejected traces');
  }

  return {
    export(spans: ReadableSpan[], callback: (result: ExportResult) => void) {
      void send(spans).then(() => callback({code:ExportResultCode.SUCCESS}),
        () => callback({code:ExportResultCode.FAILED,error:Error('OTLP trace export failed')}));
    },
    // The batch processor drains in-flight exports. The common client owns no persistent socket.
    shutdown: () => Promise.resolve(),
  };
}
