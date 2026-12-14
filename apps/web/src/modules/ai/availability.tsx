import {useEffect,useSyncExternalStore} from 'react';
import type {AiAvailability} from '@taskcup/shared';
import {useSession} from '../../session';
import {useResource} from '../../ui/hooks';

const disabled:AiAvailability={enabled:false,features:[]};
type Snapshot={actor:string;availability:AiAvailability};
const poll={interval:60_000};
const listeners=new Set<()=>void>();
let current:Snapshot|undefined;

function subscribe(listener:()=>void) {
  listeners.add(listener);
  return ()=>{listeners.delete(listener);};
}
function snapshot() {return current;}
function publish(next:Snapshot|undefined) {
  current=next;
  for (const listener of listeners) listener();
}

export function refreshAiFeatures() {
  window.dispatchEvent(new Event('taskcup:ai-settings'));
}

export function AiAvailabilityProbe() {
  const {user}=useSession();
  const actor=user?.actions?.includes('ai.use') && !user.anonymous ? user.id : undefined;
  return actor ? <Probe key={actor} actor={actor}/> : null;
}

function Probe({actor}:{actor:string}) {
  const {data,error,refresh}=useResource<AiAvailability>('/ai/features',poll);
  useEffect(()=>{
    window.addEventListener('taskcup:ai-settings',refresh);
    return ()=>window.removeEventListener('taskcup:ai-settings',refresh);
  },[refresh]);
  useEffect(()=>{
    if (data || error) publish({actor,availability:data??disabled});
  },[actor,data,error]);
  useEffect(()=>()=>{ if (current?.actor===actor) publish(undefined); },[actor]);
  return null;
}

export function useAiAvailability() {
  const {user}=useSession();
  const state=useSyncExternalStore(subscribe,snapshot,snapshot);
  const settings=state?.actor===user?.id ? state?.availability : undefined;
  return {...(settings??disabled),ready:!!settings || !user?.actions?.includes('ai.use')};
}
