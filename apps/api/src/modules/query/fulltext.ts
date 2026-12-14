import {backfillReady} from '../../core/backfill-readiness';
import {commentAudienceCte,commentAudienceSql,commentProjectKeys,commentRestrictionSet,commentSearchBackfill} from '../../core/comment-audience';
import {searchableComment} from './comment-search';
import {guestSearchRoster, guestSearchText} from './guest-search';
import type { PoolClient } from 'pg';
import { queryGlobalSearchTerms, type QueryIssue } from '@taskcup/shared';
import {legacySafeSearchText, legacySearchPending} from './document-backfill';
import {issueSubstringsBackfill} from './history-backfill';
import {queryIndexingLanguage} from './errors';
import {indexingDictionary} from './index-language';

export type TextHit = { field: string; value: string };
const dictionary = () => indexingDictionary(queryIndexingLanguage());
const options = "'StartSel=⟦, StopSel=⟧, MaxFragments=2, MinWords=6, MaxWords=22'";
const titleDocument = 'i.query_title_document';

const searchSources = new Map<string, {column: string; document: string}>();

export function registerQuerySearchSource(name: string, column: string) {
  if (!/^[a-z][a-z0-9_]*$/.test(column) || !/^[a-z][a-zA-Z0-9_]*$/.test(name) ||
      searchSources.has(name) || ['summary', 'description', 'globalText', 'text', 'comment'].includes(name))
    throw Error('Invalid or duplicate query search source: ' + name);
  searchSources.set(name, {column: 'i.' + column, get document() {return `to_tsvector(${dictionary()},i.${column})`;}});
}

function additionalDocuments(query: string, sources = [...searchSources.values()], issueIds?: string) {
  return sources.map(({column, document}) =>
    `SELECT i.id AS issue_id FROM issues i WHERE ${column} IS NOT NULL AND ${document} @@ ${query}
      ${issueIds ? 'AND i.id=ANY(' + issueIds + ')' : ''}`);
}

function issueDocument(field: string, guest = false) {
  const config = dictionary();
  const source = searchSources.get(field);
  if (source) return source.document;
  if (queryIndexingLanguage() !== 'russian') {
    const description = guest ? guestSearchText('issue') : legacySafeSearchText('issue');
    if (field === 'summary') return `to_tsvector(${config},i.title)`;
    if (field === 'description') return `to_tsvector(${config},${description})`;
    return `setweight(to_tsvector(${config},i.title),'A') || setweight(to_tsvector(${config},${description}),'B')`;
  }
  if (field === 'summary') return `ts_filter(i.query_document,ARRAY['A']::"char"[])`;
  if (guest) {
    const description = guestSearchText('issue');
    return field === 'description' ? `to_tsvector(${config},${description})`
      : `(to_tsvector(${config},i.title)||to_tsvector(${config},${description}))`;
  }
  if (legacySearchPending('issue')) {
    const description = `setweight(to_tsvector(${config},${legacySafeSearchText('issue')}),'B')`;
    return field === 'description' ? description
      : `(ts_filter(i.query_document,ARRAY['A']::"char"[])||${description})`;
  }
  if (field === 'description') return `ts_filter(i.query_document,ARRAY['B']::"char"[])`;
  return 'i.query_document';
}

export const regionalTextIndex = () => queryIndexingLanguage() !== 'russian';

function titleCandidates(param: string, issueIds?: string) {
  return `SELECT id AS issue_id FROM (
    SELECT id,deleted_at,archived_at FROM issues WHERE query_title_document @@ (SELECT query_title_prefix(${param}))
      ${issueIds ? 'AND id=ANY(' + issueIds + ')' : ''} OFFSET 0
  ) title_hits WHERE deleted_at IS NULL AND archived_at IS NULL`;
}

function regionalDocumentHits(query: string, issueIds?: string) {
  // Resolve the terms first. Combining the configuration predicate with the
  // GIN lookup can otherwise read most of the primary index with stale stats.
  const configuration = dictionary().replace('pg_catalog.', '');
  return `SELECT source_id,issue_id,source,terms FROM (
    SELECT configuration,source_id,issue_id,source,terms FROM query_regional_documents
    WHERE terms @@ ${query} ${issueIds ? 'AND issue_id=ANY(' + issueIds + ')' : ''} OFFSET 0
  ) term_hits WHERE configuration=${configuration}`;
}

function regionalTextCandidates(field: string, param: string, query: string, guest: boolean, person?: string, issueIds?: string) {
  const candidates: string[] = [];
  const inHits = (kind: number, extra = '') => `SELECT issue_id FROM regional_hits WHERE source=${kind}${extra}`;
  if (field === 'summary') candidates.push(inHits(0, ` AND ts_filter(terms,ARRAY['A']::"char"[]) @@ ${query}`));
  if (field === 'description' || field === 'text' || field === 'globalText') {
    const weight = field === 'description' ? ` AND ts_filter(d.terms,ARRAY['B']::"char"[]) @@ ${query}` : '';
    candidates.push(guest || legacySearchPending('issue')
      ? `SELECT d.issue_id FROM regional_hits d JOIN issues i ON i.id=d.source_id
         WHERE d.source=0${weight} AND (${issueDocument(field, guest)}) @@ ${query}`
      : inHits(0, weight.replace('d.terms', 'terms')));
  }
  const withComments = ['comment', 'text', 'globalText'].includes(field);
  const ctes = ['regional_hits AS MATERIALIZED (' + regionalDocumentHits(query, issueIds) + ')'];
  if (withComments) {
    const body = guest ? guestSearchText('comment') : legacySafeSearchText('comment');
    const verify = guest || legacySearchPending('comment') ? `AND to_tsvector(${dictionary()},${body}) @@ ${query}` : '';
    ctes.push(`regional_comments AS MATERIALIZED (
      SELECT c.issue_id,c.visibility_kind,c.visibility_target,i.project_id
      FROM regional_hits d
      CROSS JOIN LATERAL (SELECT * FROM issue_comments WHERE id=d.source_id OFFSET 0) c
      CROSS JOIN LATERAL (SELECT project_id FROM issues WHERE id=c.issue_id OFFSET 0) i
      WHERE d.source=1 ${verify}
    )`);
    const projects = "SELECT DISTINCT project_id FROM regional_comments WHERE visibility_kind<>'public'";
    ctes.push(`query_comment_audience AS MATERIALIZED (SELECT * FROM ${commentRestrictionSet(person!, projects)})`);
    candidates.push(`SELECT c.issue_id FROM regional_comments c WHERE ${searchableComment('c', 'c.project_id')}`);
  }
  if (field === 'environment' || field === 'text' || field === 'globalText') candidates.push(inHits(2));
  if (field === 'globalText') candidates.push(titleCandidates(param, issueIds));
  if (searchSources.has(field) && field !== 'environment')
    candidates.push(...additionalDocuments(query, [searchSources.get(field)!], issueIds));
  if (candidates.length)
    return `WITH ${ctes.join(',')} ${candidates.join(' UNION ALL ')}`;
}

function textCandidates(field: string, param: string, guest: boolean, person: string | undefined, issueIds?: string) {
  const query = `(SELECT plainto_tsquery(${dictionary()},${param}))`;
  if (regionalTextIndex()) return regionalTextCandidates(field, param, query, guest, person, issueIds) ?? 'SELECT NULL::uuid AS issue_id WHERE false';
  const restrict = (column:string) => issueIds ? ' AND '+column+'=ANY('+issueIds+')' : '';
  const extra = additionalDocuments(query, undefined, issueIds);
  // Hash the indexed matches independently of the visible issues.
  const comments = field === 'comment' ? 'd.is_comment AND ' : '';
  const pending = !backfillReady(commentSearchBackfill);
  const legacy = legacySearchPending('issue') || legacySearchPending('comment');
  const safeComment = guest ? guestSearchText('comment') : legacySafeSearchText('comment');
  // Terms have always been maintained by the projection. Only the audience can
  // be stale, so probe the compact term index and read each hit's actual grant.
  const thread = issueIds ? `unnest(${issueIds}) candidate(id) CROSS JOIN LATERAL (
    SELECT * FROM issue_comments WHERE issue_id=candidate.id OFFSET 0
  ) c` : 'issue_comments c';
  const liveSource = pending && !issueIds ? `query_documents d CROSS JOIN LATERAL (
    SELECT * FROM issue_comments WHERE id=d.source_id OFFSET 0
  ) c` : thread;
  const liveMatch = pending && !issueIds ? `d.is_comment AND d.terms @@ ${query}` : `c.query_document @@ ${query}`;
  const liveHits = `SELECT c.issue_id,c.visibility_kind,c.visibility_target,ci.project_id
    FROM ${liveSource} JOIN issues ci ON ci.id=c.issue_id WHERE ${liveMatch}
    ${guest || legacy ? `AND to_tsvector(${dictionary()},${safeComment}) @@ ${query}` : ''}`;
  const liveComments = `SELECT c.issue_id FROM ${pending || issueIds ? 'query_comment_hits' : '('+liveHits+')'} c
    WHERE ${searchableComment('c','c.project_id')}`;
  const candidates = [
    ...(guest || legacy ? [
      liveComments,
      ...(field === 'comment' ? [] : [`SELECT i.id AS issue_id FROM issues i WHERE i.query_document @@ ${query}
        AND ${issueDocument(field, guest)} @@ ${query} ${restrict('i.id')}`]),
    ] : pending || issueIds
      ? [liveComments, ...(field === 'comment' ? [] : [`SELECT d.issue_id FROM query_documents d WHERE NOT d.is_comment AND d.terms @@ ${query} ${restrict('d.source_id')}`])]
      : [`SELECT d.issue_id FROM query_documents d WHERE ${comments}d.terms @@ ${query} AND ${searchableComment('d')}`]),
    ...(field === 'comment' ? [] : extra),
    ...(field === 'globalText' ? [titleCandidates(param, issueIds)] : []),
  ].join(' UNION ALL ');
  // During the fill, derive permissions from the indexed hits. Scanning every
  // restricted thread to find projects costs more than the search itself.
  const liveAudience = pending || !!issueIds;
  const hits = liveAudience ? `query_comment_hits AS MATERIALIZED (${liveHits}),` : '';
  const projects = liveAudience ? "SELECT DISTINCT project_id FROM query_comment_hits WHERE visibility_kind<>'public'" : undefined;
  const audience = commentRestrictionSet(person!,projects);
  return `WITH ${hits}query_comment_audience AS MATERIALIZED (SELECT * FROM ${audience}) ${candidates}`;
}

export function textPredicate(field: string, param: string, guest = false, requiredMatch = false, person?: string, issueIds?: string) {
  if (regionalTextIndex()) {
    const select = textCandidates(field, param, guest, person, issueIds);
    return requiredMatch ? `i.id=ANY(ARRAY(${select}))` : `(i.id IN (${select})) IS TRUE`;
  }
  const query = `plainto_tsquery(${dictionary()},${param})`;
  const source = searchSources.get(field);
  if (source) {
    if (requiredMatch) return `(${source.column} IS NOT NULL AND ${source.document} @@ ${query})`;
    return 'i.id IN (' + additionalDocuments(query, [source], issueIds)[0] + ')';
  }
  if (field === 'summary' || field === 'description')
    return `(i.query_document @@ ${query} AND ${issueDocument(field, guest)} @@ ${query})`;
  const documents = `i.id IN (${textCandidates(field,param,guest,person!,issueIds)})`;
  return requiredMatch && field === 'comment' ? documents : `(${documents}) IS TRUE`;
}

export function distinctTextCandidates(field: string, param: string, guest: boolean, person?: string) {
  return 'SELECT DISTINCT issue_id FROM (' + textCandidates(field, param, guest, person) + ') document_hits';
}

export function issueDocumentHits(param: string) {
  const query = `plainto_tsquery(${dictionary()},${param})`;
  if (regionalTextIndex())
    return `SELECT source_id AS id FROM (${regionalDocumentHits(query)}) hits WHERE source=0`;
  return `SELECT source_id AS id FROM (
    SELECT source_id,is_comment FROM query_documents WHERE terms @@ ${query} OFFSET 0
  ) hits WHERE NOT is_comment`;
}

// A caller that has already anchored an indexed document hit can recheck just
// the corresponding issue field, including legacy content and guest rules.
export function issueDocumentMatch(field: string, param: string, guest: boolean) {
  return regionalTextIndex()
    ? `(${issueDocument(field, guest)}) @@ plainto_tsquery(${dictionary()},${param})`
    : textPredicate(field, param, guest);
}

export const hasSearchTrigram = (value: string) => /[\p{L}\p{N}]{3}/u.test(value);

export function simpleTextPredicate(pattern: string, guest = false, exclusion = false, issueIds?: string) {
  const folded = `lower(${pattern})`;
  const separator = `strpos(${pattern},'-')`;
  const projects = (keyPattern: string) => `i.project_id IN (SELECT project_id FROM project_keys WHERE key ILIKE ${keyPattern})`;
  // Keys consist of a project key, one hyphen and a positive issue number.
  // Resolve their project portion once, independent of the visible issue count.
  const key = `CASE WHEN ${separator}>0
    THEN ${projects(`left(${pattern},${separator}-1)`)} AND i.number::text LIKE substring(${pattern},${separator}+1)
    ELSE ${projects(pattern)} OR (${pattern} ~ '^%[0-9]*%$' AND i.number::text LIKE ${pattern})
    END`;
  const indexed = backfillReady(issueSubstringsBackfill);
  // Keep the text filter outside the bounded ID read. A common substring
  // can otherwise drive a trigram scan across the instance for a few keys.
  const rows = issueIds
    ? `(SELECT issue_id,title,description FROM query_issue_substrings WHERE issue_id=ANY(${issueIds}) OFFSET 0) substrings`
    : 'query_issue_substrings';
  const inline = (column: 'title' | 'description') => 'lower(i.' + column + ') COLLATE "C" LIKE ' + folded;
  const matches = (column: 'title' | 'description') => indexed && !(column === 'title' && exclusion)
    ? 'i.id IN (SELECT issue_id FROM ' + rows + ' WHERE ' + column + ' LIKE ' + folded + ')'
    : inline(column);
  if (legacySearchPending('issue')) {
    const safeText = guest ? guestSearchText('issue') : legacySafeSearchText('issue');
    return `(${matches('title')} OR lower(${safeText}) COLLATE "C" LIKE ${folded} OR ${key})`;
  }
  if (guest)
    return `(${matches('title')} OR (${matches('description')} AND lower(${guestSearchText('issue')}) LIKE ${folded}) OR ${key})`;
  if (!indexed || exclusion) return `(${matches('title')} OR ${matches('description')} OR ${key})`;
  if (issueIds) return `(i.id IN (SELECT issue_id FROM ${rows} WHERE title LIKE ${folded} OR description LIKE ${folded}) OR ${key})`;
  return `(i.id IN (
      SELECT issue_id FROM query_issue_substrings WHERE title LIKE ${folded}
      UNION ALL SELECT issue_id FROM query_issue_substrings WHERE description LIKE ${folded}
    ) OR ${key})`;
}

// Select all candidates through the issue visibility policy before ranking.
// Headline generation and best-comment lookups run only for the final 20 IDs.
export async function globalSearch(
  client: PoolClient,
  scope: { sql: string; values: readonly unknown[] },
  text: string,
  readerId: string,
  guest = false,
) {
  const { keyPrefix, words } = queryGlobalSearchTerms(text);
  const values = [...scope.values];
  const person = guest || words ? '$' + values.push(readerId) : undefined;
  const roster = guest ? ',query_guest_roster AS MATERIALIZED (' + guestSearchRoster(person!) + ')' : '';
  const predicates: string[] = [];
  const order: string[] = [];
  const key = "(p.key || '-' || i.number)";
  if (keyPrefix) {
    const param = '$' + values.push(keyPrefix);
    predicates.push(`starts_with(${key},${param})`);
    order.push(`(${key}=${param}) DESC`);
  }
  const textHits: TextHit[] = [];
  if (words) {
    const param = '$' + values.push(words);
    predicates.push(keyPrefix ? textPredicate('globalText',param,guest,false,person)
      : 'i.id=ANY(ARRAY(' + distinctTextCandidates('globalText',param,guest,person!) + '))');
    const query = `plainto_tsquery(${dictionary()},${param})`;
    const rankSources = [...searchSources.values()].map(({document}) => `ts_rank(${document},${query})`);
    order.push(`greatest(ts_rank(${issueDocument('globalText',guest)},${query}),
      ts_rank(${titleDocument},query_title_prefix(${param}))${rankSources.map((rank) => ', ' + rank).join('')}) DESC`);
    textHits.push({ field: 'globalText', value: words });
  }
  order.push('i.created_at DESC', 'i.id DESC');
  const { rows } = await client.query<QueryIssue>(`
    WITH visible AS NOT MATERIALIZED (${scope.sql})${roster}
    SELECT i.id, ${key} AS key, i.title, i.project_id AS "projectId", NULL::text AS highlight
    FROM visible i JOIN projects p ON p.id=i.project_id
    WHERE ${predicates.join(' OR ')} ORDER BY ${order.join(',')} LIMIT 20`, values);
  return { items: await hydrateSearchPage(client, textHits, rows, readerId, false, guest) };
}

export async function hydrateSearchPage<T extends QueryIssue>(
  client: PoolClient,
  textHits: TextHit[],
  items: T[],
  readerId: string,
  idsOnly = false,
  guest = false,
): Promise<T[]> {
  if ((!idsOnly && !textHits.length) || !items.length) return items;
  const joins: string[] = [];
  const headlines: string[] = [];
  const values: unknown[] = [items.map(item => item.id)];
  const hasCommentHits = textHits.some(({field}) => field === 'comment' || field === 'text' || field === 'globalText');
  const person = guest || hasCommentHits ? '$' + values.push(readerId) : undefined;
  const relations = [
    ...(guest ? ['query_guest_roster AS MATERIALIZED (' + guestSearchRoster(person!) + ')'] : []),
    ...(hasCommentHits ? [commentAudienceCte(person!,'SELECT DISTINCT project_id FROM issues WHERE id=ANY($1::uuid[])')] : []),
  ];
  const ctes = relations.length ? 'WITH ' + relations.join(',') + ' ' : '';
  const description = guest ? guestSearchText('issue') : legacySafeSearchText('issue');
  const body = guest ? guestSearchText('comment') : legacySafeSearchText('comment');
  const config = dictionary();
  const regional = regionalTextIndex();
  for (const [index, hit] of textHits.entries()) {
    const param = '$' + values.push(hit.value);
    const query = `plainto_tsquery(${config},${param})`;
    const doc = issueDocument(hit.field, guest);
    const match = `${doc} @@ ${query}`;
    const snippets: string[] = [];
    if (hit.field !== 'comment') {
      const column = searchSources.get(hit.field)?.column ??
        (hit.field === 'summary' ? 'i.title' : hit.field === 'description'
          ? description : "i.title || ' · ' || " + description);
      snippets.push(`WHEN ${match} THEN ts_headline(${config},${column},${query},${options})`);
    }
    if (hit.field === 'globalText' || hit.field === 'text') {
      for (const {column, document} of searchSources.values()) {
        snippets.push(`WHEN ${document} @@ ${query} THEN ts_headline(${config},${column},${query},${options})`);
      }
    }
    if (hit.field === 'globalText') {
      const prefix = `query_title_prefix(${param})`;
      snippets.push(`WHEN ${titleDocument} @@ ${prefix} THEN ts_headline('pg_catalog.simple',i.title,${prefix},${options})`);
    }
    if (hit.field === 'text' || hit.field === 'comment' || hit.field === 'globalText') {
      const alias = 'best' + index;
      // Restrict the small page's threads before applying the text predicate.
      // Stale statistics can otherwise repeat a broad GIN lookup for each result.
      const commentDocument = regional ? `to_tsvector(${config},${body})` : 'c.query_document';
      joins.push(`LEFT JOIN LATERAL (
        WITH thread AS MATERIALIZED (SELECT c.* FROM issue_comments c WHERE c.issue_id=i.id)
        SELECT ${body} AS body, ts_rank(${commentDocument},${query}) AS rank FROM thread c
        WHERE ${commentDocument} @@ ${query} AND ${commentAudienceSql('c',commentProjectKeys('i.project_id'))}
          ${!regional && (guest || legacySearchPending('comment')) ? `AND to_tsvector(${config},${body}) @@ ${query}` : ''}
        ORDER BY rank DESC,c.id LIMIT 1
      ) ${alias} ON true`);
      const comment = `WHEN ${alias}.body IS NOT NULL THEN ts_headline(${config},${alias}.body,${query},${options})`;
      if (hit.field === 'globalText') snippets.unshift(comment);
      else snippets.push(comment);
    }
    headlines.push('CASE ' + snippets.join(' ') + ' END');
  }
  const highlight = headlines.length ? 'coalesce(' + headlines.join(',') + ',NULL)' : 'NULL::text';
  const { rows } = await client.query<QueryIssue>(
    `${ctes}SELECT i.id, i.title, i.project_id AS "projectId", p.key || '-' || i.number AS key, ${highlight} AS highlight
     FROM issues i JOIN projects p ON p.id=i.project_id ${joins.join(' ')} WHERE i.id=ANY($1::uuid[])`,
    values,
  );
  const details = new Map(rows.map(row => [row.id, row]));
  for (const item of items) {
    const { title, key, projectId, highlight } = details.get(item.id)!;
    Object.assign(item, { title, key, projectId, highlight });
  }
  return items;
}
