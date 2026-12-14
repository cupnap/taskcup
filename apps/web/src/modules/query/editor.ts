import { queryGlobalSearchTerms, issueSortSchema, matchQueryFieldPath, parseQueryFieldPath } from '@taskcup/shared';

export function quickTql(input: string) {
  const { keyPrefix, words } = queryGlobalSearchTerms(input);
  return [
    keyPrefix && 'key ~ ' + JSON.stringify(keyPrefix),
    words && 'globalText ~ ' + JSON.stringify(words),
  ].filter(Boolean).join(' OR ');
}

const sortNames = {
  number: 'issueNumber',
  rank: 'rank',
  title: 'summary',
  assignee: 'assignee',
  type: 'type',
  status: 'status',
  priority: 'priority',
  createdAt: 'created',
  updatedAt: 'updated',
  resolvedAt: 'resolved',
  dueDate: 'due',
  category: 'issueCategory',
} as const;
export function simpleTql(project: string, params: URLSearchParams, order = '') {
  const parts = project ? ['project = ' + JSON.stringify(project)] : [];
  for (const [param, field] of Object.entries({
    statusId: 'status',
    assigneeId: 'assignee',
    typeId: 'type',
    priorityId: 'priority',
    label: 'labels',
    categoryId: 'issueCategory',
    q: 'simpleText',
  })) {
    const value = params.get(param)?.trim();
    if (!value) continue;
    parts.push(
      param === 'assigneeId' && value === 'unassigned'
        ? 'assignee IS EMPTY'
        : param === 'categoryId' && value === 'uncategorized'
          ? 'issueCategory IS EMPTY'
          : field + (param === 'q' ? ' ~ ' : ' = ') + JSON.stringify(value),
    );
  }
  if (order) return withOrderClause(parts.join(' AND '), order);
  const sort = issueSortSchema.safeParse(params.get('sort'));
  const name = params.get('group') === 'category' ? 'issueCategory' : sortNames[sort.success ? sort.data : 'number'];
  const asc = params.get('direction') === 'asc';
  const direction = asc
    ? 'ASC'
    : ['due', 'resolved', 'assignee'].includes(name)
      ? 'DESC NULLS FIRST'
      : 'DESC';
  return [...(parts.length ? [parts.join(' AND ')] : []), 'ORDER BY', name, direction].join(' ');
}

export function listSearchLink(project: { key: string; id: string }, params: URLSearchParams) {
  const filters = new URLSearchParams(params);
  filters.delete('issue');
  return (
    '/search?' +
    new URLSearchParams({
      q: simpleTql(project.key, filters),
      project: project.id,
      simple: filters.toString(),
    })
  );
}

export function lex(source: string) {
  const ordinary = /"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[cC][fF]\[[a-fA-F\d-]*\]?|[\p{L}\p{N}_@.:+-]+(?:\[[\p{L}\p{N}_-]*\]?(?:\.[\p{L}\p{N}_-]*)?)?|!=|!~|>=|<=|\s+|./uy;
  const tokens: {raw: string; start: number; end: number}[] = [];
  for (let start = 0; start < source.length;) {
    ordinary.lastIndex = start;
    const raw = (matchQueryFieldPath(source, start) ?? ordinary.exec(source))?.[0] ?? source[start]!;
    const end = start + raw.length;
    tokens.push({raw, start, end});
    start = end;
  }
  return tokens;
}

function orderTokens(source: string) {
  const tokens = lex(source).filter(({raw}) => raw.trim());
  let depth = 0;
  const index = tokens.findIndex(({raw}, i) => {
    if (raw === '(') depth++;
    if (raw === ')') depth--;
    return depth === 0 && raw.toUpperCase() === 'ORDER' && tokens[i + 1]?.raw.toUpperCase() === 'BY';
  });
  return index < 0 ? [] : tokens.slice(index);
}

export type CustomSortNames = Readonly<Record<string, string>>;

function orderFields(source: string) {
  const tokens = orderTokens(source);
  return tokens.filter((_, index) => index === 2 || (index > 2 && tokens[index - 1]?.raw === ','));
}

export function hasCustomOrder(source: string) {
  return orderFields(source).some(({raw}) => /^(?:cf\[|["'])/i.test(raw) || !!parseQueryFieldPath(raw));
}

function orderFieldId(field: string, names?: CustomSortNames) {
  if (parseQueryFieldPath(field)) return field;
  if (!/^["']/.test(field)) return field.toLowerCase();
  const escapes: Record<string, string> = {n: '\n', r: '\r', t: '\t'};
  const name = field.slice(1, -1).replace(/\\(["'\\nrt])/g, (_, ch: string) => escapes[ch] ?? ch).toLowerCase();
  return Object.entries(names ?? {}).find(([, value]) => value.toLowerCase() === name)?.[0];
}

function orderFieldName(field: string, names?: CustomSortNames) {
  const name = names?.[field];
  if (name === undefined) return field;
  const escapes: Record<string, string> = {'\n': 'n', '\r': 'r', '\t': 't'};
  return '"' + name.replace(/["\\\n\r\t]/g, (ch) => '\\' + (escapes[ch] ?? ch)) + '"';
}

export function orderOf(source: string, names?: CustomSortNames) {
  const [, , field, direction] = orderTokens(source);
  return field && {
    field: orderFieldId(field.raw, names) ?? field.raw.toLowerCase(),
    direction: direction?.raw.toUpperCase() === 'DESC' ? 'desc' : 'asc',
  };
}

export function orderClause(source: string) {
  const first = orderTokens(source)[0];
  return first ? source.slice(first.start).trim() : '';
}

export function withOrderClause(source: string, clause: string) {
  const start = orderTokens(source)[0]?.start ?? source.length;
  const conditions = source.slice(0, start).trimEnd();
  return [conditions, clause].filter(Boolean).join(' ');
}

export function reformatOrder(source: string, names?: CustomSortNames, previousNames = names) {
  let formatted = source;
  for (const {raw, start, end} of orderFields(source).reverse()) {
    const id = orderFieldId(raw, previousNames);
    if (id?.startsWith('cf[')) {
      formatted = formatted.slice(0, start) + orderFieldName(id, names) + formatted.slice(end);
    }
  }
  return formatted;
}

export function reorderTql(source: string, field: string, names?: CustomSortNames) {
  const current = orderOf(source, names);
  const direction = current?.field === orderFieldId(field) && current?.direction === 'asc' ? 'DESC' : 'ASC';
  return withOrderClause(source, 'ORDER BY ' + orderFieldName(field, names) + ' ' + direction);
}

export type CompletionKind = 'field' | 'operator' | 'value' | 'join' | 'sort' | 'direction' | 'time';
const qualifiers = ['AFTER', 'BEFORE', 'ON', 'DURING', 'BY', 'FROM', 'TO'] as const;
type Qualifier = (typeof qualifiers)[number];
export function completion(source: string, cursor: number) {
  const tokens = lex(source);
  const active = tokens.find(
    (t) => t.start < cursor && cursor <= t.end && /^[\p{L}\p{N}_@.:'"-]/u.test(t.raw),
  );
  const start = active?.start ?? cursor;
  const end = active?.end ?? cursor;
  const prefix = source
    .slice(start, cursor)
    .replace(/^["']/, '')
    .replace(/["']$/, '')
    .replace(/\\(["'\\])/g, '$1');
  const before = tokens.filter((t) => t.end <= start && t.raw.trim()).map((t) => t.raw);
  const upper = before.map((s) => s.toUpperCase());
  const last = upper.at(-1);
  const op = Math.max(upper.lastIndexOf('AND'), upper.lastIndexOf('OR'));
  const words = before.slice(op + 1);
  while (words[0] === '(' || words[0]?.toUpperCase() === 'NOT') words.shift();
  const comparison = words[1]?.toUpperCase();
  const history = comparison === 'WAS' || comparison === 'CHANGED';
  const qualifier = history ? words.slice(2).reverse().map(word => word.toUpperCase()).find(
    (word): word is Qualifier => qualifiers.some(option => option === word),
  ) : undefined;
  let field = words[0];
  let kind: CompletionKind;
  if (upper.includes('ORDER') && upper.includes('BY')) {
    kind = last === 'BY' || last === ',' ? 'sort' : 'direction';
  } else if (!field) kind = 'field';
  else if (words.length === 1 || ['IS', 'NOT'].includes(last!) && !history) kind = 'operator';
  else if (
    ['>', '<', '>=', '<=', '!=', '=', '~', '!~', 'WAS', 'IN', '(', ','].includes(last!) ||
    history && (last === 'NOT' || qualifier !== undefined && last === qualifier)
  )
    kind = 'value';
  else kind = history ? 'time' : 'join';
  const operator = comparison === 'NOT' && words[2]?.toUpperCase() === 'IN' ? 'NOT IN' : comparison;
  const quoted = !!field && /^["']/.test(field);
  if (field && quoted)
    field = field.slice(1, -1).replace(/\\(["'\\])/g, '$1');
  return { kind, field, operator, quoted, start, end, prefix, qualifier };
}
