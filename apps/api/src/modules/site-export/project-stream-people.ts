import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { Actor, SiteProjectUserMapping } from '@taskcup/shared';
import { AccessService, ApiError } from '../../core';
import { registeredPerson } from '../../core/selectable-people';

type SourcePerson = {source:string;id:string;name:string;email:string|null;suggested:string|null};

export function mayManageArchivePeople(client:PoolClient,access:AccessService,actor:Actor) {
  return access.can(actor,'admin.users.manage',{},client,'write');
}

export async function projectArchivePeople(client:PoolClient,uploadId:string,actorId:string,mayManagePeople:boolean) {
  const {rows} = await client.query<SourcePerson>(`
    WITH members AS MATERIALIZED (
      SELECT record->'data' AS payload FROM site_export_project_upload_records
      WHERE upload_id=$1 AND record->>'kind'='user'
    ), authors AS (
      SELECT DISTINCT lower(a.ref) AS ref
      FROM site_export_project_upload_records r
      CROSS JOIN LATERAL (VALUES(r.record->'data'->>'author'),(r.record->'data'->>'assignee'),
        (r.record->'data'->>'lead'),(r.record->'data'->>'user_email')) a(ref)
      WHERE r.upload_id=$1 AND r.record->>'kind' IN ('issue','comment','worklog','attachment','history','component','fieldValue')
        AND strpos(a.ref,'@')>0
      UNION
      SELECT DISTINCT lower(record->'data'->>'name') FROM site_export_project_upload_records
      WHERE upload_id=$1 AND record->>'kind'='principal' AND record->'data'->>'token' LIKE 'user:%'
        AND strpos(record->'data'->>'name','@')>0
    ), source AS (
      SELECT payload->>'id' AS source,(payload->>'id')::uuid AS id,payload->>'name' AS name,payload->>'email' AS email FROM members
      UNION ALL SELECT ref,md5(ref)::uuid,'Former user',ref FROM authors
    )
    SELECT DISTINCT ON (s.source) s.*,coalesce(by_id.id,by_email.id) AS suggested FROM source s
    CROSS JOIN directory_policy policy
    LEFT JOIN users by_id ON $3::boolean AND by_id.id=s.id AND NOT by_id.service_account AND ${registeredPerson('by_id')}
    LEFT JOIN users by_email ON by_email.email=lower(s.email) AND NOT by_email.service_account
      AND ($3 OR by_email.id=$2)
      AND ${registeredPerson('by_email')} AND directory_visible_email(by_email,policy,$2)=by_email.email
    ORDER BY s.source,s.name`,[uploadId,actorId,mayManagePeople]);
  return rows;
}

export async function installProjectArchivePeople(client:PoolClient,uploadId:string,jobId:string,actorId:string,
  mappings:SiteProjectUserMapping[],mayManagePeople:boolean) {
  const people = await projectArchivePeople(client,uploadId,actorId,mayManagePeople);
  await checkProjectArchiveMappings(client,people,mappings,actorId,mayManagePeople);
  const choices = new Map(mappings.map(choice=>[choice.sourceId,choice]));
  const joins = new Map<string,string>();
  const newPeople = new Map<string,{name:string;email:string|null}>();
  for (const person of people) {
    const choice = choices.get(person.id);
    if (choice?.choice==='existing') joins.set(person.source,choice.userId);
    else if (!choice && person.suggested) joins.set(person.source,person.suggested);
    else {
      const email = mayManagePeople ? inactiveArchiveEmail(person,choice) : null;
      newPeople.set(person.source,{name:person.name,email});
    }
  }
  const {rows:accounts} = await client.query<{id:string;email:string}>(`
    INSERT INTO users(email,name,active,email_visibility,profile_visibility)
    SELECT DISTINCT ON (lower(email)) lower(email),name,false,'hidden','private'
    FROM jsonb_to_recordset($1::jsonb) AS a(email text,name text) WHERE email IS NOT NULL ORDER BY lower(email),name
    ON CONFLICT(email) DO NOTHING
    RETURNING id,email`,[JSON.stringify([...newPeople.values()])]);
  const byEmail = new Map(accounts.map(account=>[account.email,account.id]));
  const placeholders:{source:string;id:string;name:string}[] = [];
  for (const [source,account] of newPeople) {
    const id = account.email && byEmail.get(account.email.toLowerCase());
    if (id) joins.set(source,id);
    else placeholders.push({source,id:randomUUID(),name:account.name});
  }
  await client.query(`INSERT INTO users(id,email,name,active,email_visibility,profile_visibility)
    SELECT id,'project-import-'||id::text||'@taskcup.invalid',name,false,'hidden','private'
    FROM jsonb_to_recordset($1::jsonb) AS p(id uuid,name text)`,[JSON.stringify(placeholders)]);
  for (const {source,id} of placeholders) joins.set(source,id);
  await client.query(`INSERT INTO site_export_project_import_people(job_id,source,destination)
    SELECT $1,key,value::uuid FROM jsonb_each_text($2::jsonb)`,[jobId,JSON.stringify(Object.fromEntries(joins))]);
}

export async function checkProjectArchiveMappings(client:PoolClient,people:SourcePerson[],mappings:SiteProjectUserMapping[],
  actorId:string,mayManagePeople:boolean) {
  const choices = new Map(mappings.map(choice=>[choice.sourceId,choice]));
  if (choices.size!==mappings.length) throw invalidMapping();
  if (choices.size) {
    const available = new Set(people.map(person=>person.id));
    if (mappings.some(mapping=>!available.has(mapping.sourceId))) throw invalidMapping();
  }
  const targets = [...new Set(mappings.flatMap(mapping=>mapping.choice==='existing' ? [mapping.userId] : []))];
  const mapsAnother = targets.some(id=>id!==actorId);
  if (mapsAnother && !mayManagePeople) throw invalidMapping();
  if (targets.length) {
    const result = await client.query(
      `SELECT id FROM users WHERE id=ANY($1::uuid[]) AND NOT service_account AND ${registeredPerson('users')}`,[targets],
    );
    if (result.rowCount!==targets.length) throw invalidMapping();
  }
  return mapsAnother || people.some(person=>{
    const choice = choices.get(person.id);
    if (choice) return mayManagePeople && !!inactiveArchiveEmail(person,choice);
    return !!person.suggested && person.suggested!==actorId;
  });
}

function inactiveArchiveEmail(person:SourcePerson,choice:SiteProjectUserMapping|undefined) {
  return choice?.choice==='inactive' && !person.suggested ? person.email : null;
}

const invalidMapping = () => new ApiError(400,'INVALID_INPUT','Invalid archived user mapping');
