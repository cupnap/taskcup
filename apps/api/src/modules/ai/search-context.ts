import {type Actor} from '@taskcup/shared';
import {AccessService,visibleIssues} from '../../core';
import {guestSearchRoster,guestSearchText} from '../query';
import type {AiConnection} from './settings';
import {aiNotFound} from './tasks';

export function sqlParameters() {
  const values:unknown[]=[];
  const bind=(value:unknown)=>'$'+values.push(value);
  function fragment(source:{sql:string;values:readonly unknown[]}) {
    const offset=values.length;
    values.push(...source.values);
    return source.sql.replace(/\$(\d+)/g,(_,index:string)=>'$'+(offset+Number(index)));
  }
  return {values,bind,fragment};
}

export const liveIssues='i.deleted_at IS NULL AND i.archived_at IS NULL';
export const issueRecency='i.created_at DESC NULLS LAST,i.id';
export const issueSearchKey="p.key||'-'||i.number";
export type SearchTarget={id:string;projectId:string;title:string};

export function withGuestRoster(actor:Actor,bind:ReturnType<typeof sqlParameters>['bind']) {
  return actor.guest ? [`query_guest_roster AS MATERIALIZED (${guestSearchRoster(bind(actor.id))})`] : [];
}

export function issueDocumentMatch(terms:string,guest?:boolean) {
  const indexed=`i.query_document @@ ${terms}`;
  if (!guest) return indexed;
  return `(${indexed} AND (to_tsvector('pg_catalog.russian',i.title)||
    to_tsvector('pg_catalog.russian',${guestSearchText('issue')})) @@ ${terms})`;
}

export async function activeSearchTarget(access:AccessService,actor:Actor,key:string,client:AiConnection) {
  const {issueId}=await access.resolveScope('issueKey',key,client);
  const params=sqlParameters();
  const scope=params.fragment(visibleIssues(access,actor));
  const {rows:[row]}=await client.query<SearchTarget>(
    `SELECT i.id,i.project_id AS "projectId",i.title FROM (${scope}) i WHERE i.id=${params.bind(issueId)}`,params.values,
  );
  if (!row) throw aiNotFound();
  return row;
}

export function relatedTerms(title:string) {
  // The user text never becomes tsquery syntax. Quote lexemes produced by
  // the configured issue search dictionary before composing the disjunction.
  return `to_tsquery('pg_catalog.russian',nullif(array_to_string(ARRAY(
    SELECT quote_literal(term) FROM unnest(tsvector_to_array(to_tsvector('pg_catalog.russian',${title}))) term
    LIMIT 8
  ),' | '),''))`;
}

// Search the recent part of the ordered index first. A full shortlist already
// precedes every row outside the window. Sparse matches use the full-text index.
export function lexicalIssueIds(visible:string,subjectFilter:string,terms:string,guest?:boolean) {
  const limit=24;
  const filter=`${subjectFilter} AND ${issueDocumentMatch(terms,guest)}`;
  return `WITH head AS MATERIALIZED (
    SELECT i.id FROM issues i WHERE ${liveIssues} ORDER BY ${issueRecency} LIMIT 256
  ), early AS MATERIALIZED (
    SELECT i.id FROM ${visible} i
    WHERE i.id=ANY(ARRAY(SELECT id FROM head)) AND ${filter}
    ORDER BY ${issueRecency} LIMIT ${limit}
  ), enough AS MATERIALIZED (SELECT count(*)=${limit} AS complete FROM early)
  SELECT id FROM early WHERE (SELECT complete FROM enough)
  UNION ALL (
    SELECT i.id FROM ${visible} i
    WHERE NOT (SELECT complete FROM enough) AND ${filter}
    ORDER BY ${issueRecency} LIMIT ${limit}
  )`;
}
