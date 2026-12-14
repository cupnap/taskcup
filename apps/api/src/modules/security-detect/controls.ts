import type {DetectionFactor,DetectionSettings} from '@taskcup/shared';
import type {Transaction} from '../../core';
import {appendAudit,auditContext} from '../../core/audit';
import {recordAlertChange} from './alerts';

type Weakening = {factors:DetectionFactor[];summary:string};
const thresholds = ['loginThreshold','deleteThreshold','exportThreshold','permissionThreshold'] as const;

export function detectionWeakening(before:DetectionSettings,after:DetectionSettings):Weakening {
  const factors = new Set<DetectionFactor>();
  const changes:string[] = [];
  const toggle = (key:'enabled'|'dlpEnabled',factor:DetectionFactor) => {
    if (before[key] && !after[key]) { factors.add(factor); changes.push(key+': on → off'); }
  };
  toggle('enabled','detectionDisabled');
  toggle('dlpEnabled','dlpDisabled');
  for (const key of thresholds) if (after[key]>before[key]) {
    factors.add('thresholdRaised');
    changes.push(key+': '+before[key]+' → '+after[key]);
  }
  if (after.windowMinutes<before.windowMinutes) {
    factors.add('windowShortened');
    changes.push('windowMinutes: '+before.windowMinutes+' → '+after.windowMinutes);
  }
  return {factors:[...factors],summary:changes.join('; ').slice(0,120)};
}

// Weakening detection is itself an incident: it is audited at every coverage level and
// opens an alert even when the same change switches detection off.
export async function recordDetectionWeakened(tx:Transaction,actorId:string,weakening:Weakening) {
  if (!weakening.factors.length) return;
  const context = auditContext.getStore();
  if (context) await appendAudit(tx.client,null,{...context,level:'base',subject:{event:'detectionWeakened',name:weakening.summary}});
  const {rows:[alert]} = await tx.client.query<{id:string;kind:'controlsWeakened';severity:'high';status:'open';version:number}>(`
    INSERT INTO security_detect_alerts(kind,severity,actor_id,correlation_key,evidence)
    VALUES('controlsWeakened','high',$1,$2,jsonb_build_object('count',1,'classifications','[]'::jsonb,'factors',$3::jsonb))
    RETURNING id,kind,severity,status,version`,[actorId,'controls:'+actorId,JSON.stringify(weakening.factors)]);
  await recordAlertChange(tx,alert!,actorId);
}
