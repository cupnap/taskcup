import { describe, expect, it } from 'vitest';
import { features } from '../../registry';
import { simpleTql, quickTql, completion, lex, orderOf, reorderTql } from './editor';

describe('query editor and entry points', () => {
  it('exposes a routable advanced issue search and a saved filter permalink', () => {
    const routes = features.flatMap((f) => f.pages ?? []).map((p) => p.path);
    expect(routes).toContain('search');
    expect(routes).toContain('search/filters/:filterId');
  });
  it('translates the project list URL, retaining unassigned, text, quoting and sort', () => {
    const params = new URLSearchParams({
      q: 'Ячейка "A-2"',
      label: 'база\\учёт',
      assigneeId: 'unassigned',
      sort: 'dueDate',
      direction: 'asc',
    });
    expect(simpleTql('SHIP', params)).toBe(
      'project = "SHIP" AND assignee IS EMPTY AND labels = "база\\\\учёт" AND simpleText ~ "Ячейка \\"A-2\\"" ORDER BY due ASC',
    );
  });
  it('preserves t1 descending order of nullable dates and assignees', () => {
    for (const [field, name] of [
      ['dueDate', 'due'],
      ['resolvedAt', 'resolved'],
      ['assignee', 'assignee'],
    ]) {
      expect(simpleTql('OPS', new URLSearchParams({ sort: field!, direction: 'desc' }))).toContain(
        'ORDER BY ' + name + ' DESC NULLS FIRST',
      );
    }
  });
  it('matches key prefixes and sends other input to global text search', () => {
    expect(quickTql(' ship-147 ')).toBe('key ~ "SHIP-147"');
    expect(quickTql('SHIP')).toBe('key ~ "SHIP" OR globalText ~ "SHIP"');
    expect(quickTql('Сверка "акт"')).toBe('globalText ~ "Сверка \\"акт\\""');
    expect(quickTql('  ')).toBe('');
  });
  it('completes the operand at the caret without consuming the rest of the query', () => {
    const q = 'project = SHIP AND (status IN ("В работе", "На проверке") OR priority IS EMPTY)';
    const pos = q.indexOf('проверке') + 3;
    const slot = completion(q, pos);
    expect(slot).toMatchObject({ kind: 'value', prefix: 'На про', field: 'status' });
    expect(q.slice(slot.start, slot.end)).toBe('"На проверке"');
    expect(completion('assignee CHAN', 13)).toMatchObject({
      kind: 'operator',
      prefix: 'CHAN',
      field: 'assignee',
    });
    expect(completion('status = "AND" AND rep', 22)).toMatchObject({ kind: 'field', prefix: 'rep' });
    expect(completion('project = SHIP ORDER BY ', 24)).toMatchObject({ kind: 'sort', prefix: '' });
  });
});

it('completes values for quoted field names', () => {
  const q = '"Название рейса" = "Север';
  expect(completion(q,q.length)).toMatchObject({kind:'value',field:'Название рейса',prefix:'Север'});
});

it('keeps a case-sensitive entity property path together when editing or toggling its order', () => {
  const field = 'issue.property["Контур.Юг"].entry.Gates';
  const query = field + ' >= 4 ORDER BY ' + field + ' ASC';
  expect(lex(query)[0]?.raw).toBe(field);
  expect(completion(query, query.indexOf('4') + 1)).toMatchObject({kind: 'value', field, prefix: '4'});
  expect(orderOf(query)).toEqual({field, direction: 'asc'});
  expect(reorderTql(query, field)).toBe(field + ' >= 4 ORDER BY ' + field + ' DESC');
});
