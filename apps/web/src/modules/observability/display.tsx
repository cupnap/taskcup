import type { ReactNode } from 'react';
import type { ObservabilityHealth } from '@taskcup/shared';
import { useText, type MessageKey } from '../../i18n';
import { Badge, Loading, Notice } from '../../ui/components';
import { Icon } from '../../ui/icon';

export const adminPath = '/admin/observability';
export const pollHealth = {interval:15_000};

const good = new Set(['ok','operational','completed','resolved']);
const warning = new Set(['warning','degraded']);
const danger = new Set(['critical','outage','failed']);

export function StatusBadge({state}: {state: Extract<MessageKey,`observability.state.${string}`> extends `observability.state.${infer S}` ? S : never}) {
  const {t} = useText();
  const variant = good.has(state) ? 'live' : warning.has(state) ? 'obs-warning' : danger.has(state) ? 'obs-danger' : '';
  return <Badge variant={variant} text={t(`observability.state.${state}`)}/>;
}

export function DateValue({value}: {value?: string | null}) {
  const {t,date} = useText();
  return value ? <time dateTime={value}>{date(value)}</time> : <span className="muted">{t('observability.noValue')}</span>;
}

export function Refreshed({value,onRefresh}: {value?:string;onRefresh:()=>void}) {
  const {t,date} = useText();
  return <div className="obs-refresh">
    {value && <time className="muted" dateTime={value}>{t('observability.refreshed',{at:date(value)})}</time>}
    <button className="btn" type="button" onClick={onRefresh}>{t('observability.refresh')}</button>
  </div>;
}

export function ReadContent({ready,error,children}: {ready:boolean;error?:string;children:ReactNode}) {
  return <>
    <Notice error={error}/>
    {ready ? children : !error && <Loading/>}
  </>;
}

export function Facts({facts}: {facts:readonly (readonly [MessageKey,string])[]}) {
  const {t} = useText();
  return <dl className="obs-facts">{facts.map(([label,value]) => <div key={label}>
    <dt>{t(label)}</dt><dd>{value}</dd>
  </div>)}</dl>;
}

export function useMeasures() {
  const {number,t} = useText();
  const rounded = (value:number, precision=0) => number(Math.round(value * 10 ** precision) / 10 ** precision);
  const seconds = (value:number) => t('observability.seconds',{value:rounded(value,2)});
  return {
    delay: (value:number) => value < 1 ? t('observability.millis',{value:rounded(value*1000,1)}) : seconds(value),
    elapsed: (value:number) => {
      if (value < 60) return seconds(value);
      if (value < 3600) return t('observability.minutes',{value:rounded(value/60,1)});
      if (value < 86400) return t('observability.hours',{value:rounded(value/3600,1)});
      return t('observability.days',{value:rounded(value/86400,1)});
    },
    bytes: (value:number) => t('observability.megabytes',{value:rounded(value/1048576,1)}),
  };
}

export function RuntimeFacts({runtime}: {runtime:ObservabilityHealth['runtime']}) {
  const {elapsed,delay,bytes} = useMeasures();
  const {t} = useText();
  return <Facts facts={[
    ['observability.uptime',elapsed(runtime.uptimeSeconds)],
    ['observability.loopDelay',delay(runtime.eventLoopDelaySeconds)],
    ['observability.memory',bytes(runtime.rssBytes)],
    ['observability.jsHeap',t('observability.poolUse',{used:bytes(runtime.heapUsedBytes),capacity:bytes(runtime.heapLimitBytes)})],
    ['observability.cpuUser',elapsed(runtime.cpuUserSeconds)],
    ['observability.cpuSystem',elapsed(runtime.cpuSystemSeconds)],
  ]}/>;
}

export function HealthBanner({tone,label,children}: {tone:'good'|'warning'|'danger'|'neutral';label:MessageKey;children?:ReactNode}) {
  const {t} = useText();
  return <div className={'obs-banner ' + tone}>
    <span className="obs-banner-icon"><Icon name={tone === 'good' ? 'checkSquare' : tone === 'neutral' ? 'info' : 'warning'}/></span>
    <div><p>{t(label)}</p>{children}</div>
  </div>;
}
