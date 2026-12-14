import type {PoolClient} from 'pg';

type Interest = {names:string[]; extension?:string};

// Match a batch against the enabled trigger names before opening event transactions.
// A rule enabled or edited after this check has a new activation time. The event
// transaction still checks that version, its activation time and all access rules.
export async function activeTriggerInterest(client:Pick<PoolClient,'query'>,sources:readonly Interest[]) {
  const names=new Set<string>(),extensions=new Set<string>();
  for (const source of sources) {
    if (source.extension) extensions.add(source.extension);
    else for (const name of source.names) names.add(name);
  }
  if (!names.size && !extensions.size) return () => false;
  const {rows}=await client.query<{kind:'events'|'extension';name:string}>(`
    SELECT DISTINCT 'events' AS kind,entry.name FROM automation_rules r
    CROSS JOIN LATERAL jsonb_array_elements_text(r.trigger->'events') entry(name)
    WHERE r.enabled AND NOT r.deleted AND r.trigger->>'kind'='events'
      AND (r.trigger->'events') ?| $1::text[] AND entry.name=ANY($1::text[])
    UNION ALL
    SELECT DISTINCT 'extension',r.trigger->>'name' FROM automation_rules r
    WHERE r.enabled AND NOT r.deleted AND r.trigger->>'kind'='extension' AND r.trigger->>'name'=ANY($2::text[])`,
  [[...names],[...extensions]]);
  const configured=new Set(rows.map(({kind,name})=>kind+'/'+name));
  return ({names,extension}:Interest) => extension ? configured.has('extension/'+extension)
    : names.some(name=>configured.has('events/'+name));
}
