import { expect, it } from 'vitest';
import { orderOf, reformatOrder, reorderTql, simpleTql } from './editor';

const acceptance = 'cf[2bd0fa27-ae43-4bf7-a937-3c8b18adc997]';
const otherAcceptance = 'cf[8e3a8745-ab93-4a8d-804b-50c0bf944050]';

it('quotes a unique custom sort name and toggles it across name and ID spellings', () => {
  const names = {[acceptance]: 'Акт приёмки "Север" \\ склад'};
  const source = 'project = SHIP AND labels = "Срочно"';
  const quoted = '"Акт приёмки \\"Север\\" \\\\ склад"';
  expect(reorderTql(source, acceptance, names)).toBe(source + ' ORDER BY ' + quoted + ' ASC');
  expect(reorderTql(source + ' ORDER BY ' + acceptance + ' ASC', acceptance, names))
    .toBe(source + ' ORDER BY ' + quoted + ' DESC');
  expect(reorderTql(source + " ORDER BY 'акт приёмки \"север\" \\\\ склад' ASC", acceptance, names))
    .toBe(source + ' ORDER BY ' + quoted + ' DESC');
  expect(reorderTql(source, otherAcceptance, names)).toBe(source + ' ORDER BY ' + otherAcceptance + ' ASC');
});

it('uses contextual custom field names when converting a simple filter to TQL', () => {
  const params = new URLSearchParams({assigneeId: 'unassigned', label: 'Накладная'});
  const order = 'ORDER BY ' + acceptance + ' DESC NULLS FIRST, updated ASC';
  const filters = 'project = "SHIP" AND assignee IS EMPTY AND labels = "Накладная" ';
  const simple = simpleTql('SHIP', params, order);
  expect(reformatOrder(simple, {[acceptance]: 'Акт приёмки'}))
    .toBe(filters + 'ORDER BY "Акт приёмки" DESC NULLS FIRST, updated ASC');
  expect(reformatOrder(simple, {})).toBe(filters + order);
});

it('sorts search results by the clicked column while preserving quoted ORDER BY text and the filters', () => {
  const query = 'summary ~ "накладная ORDER BY дата" AND (project = SHIP OR labels = "Срочно") ORDER BY due DESC NULLS FIRST, rank';
  expect(orderOf(query)).toEqual({field: 'due', direction: 'desc'});
  const first = reorderTql(query, 'cf[2bd0fa27-ae43-4bf7-a937-3c8b18adc997]');
  expect(first).toBe('summary ~ "накладная ORDER BY дата" AND (project = SHIP OR labels = "Срочно") ORDER BY cf[2bd0fa27-ae43-4bf7-a937-3c8b18adc997] ASC');
  expect(orderOf(first)).toEqual({field: 'cf[2bd0fa27-ae43-4bf7-a937-3c8b18adc997]', direction: 'asc'});
  expect(reorderTql(first,'cf[2bd0fa27-ae43-4bf7-a937-3c8b18adc997]')).toMatch(/ DESC$/);
  expect(reorderTql('summary ~ "Сверка ORDER BY склад"', 'summary')).toBe('summary ~ "Сверка ORDER BY склад" ORDER BY summary ASC');
  expect(reorderTql('', 'key')).toBe('ORDER BY key ASC');
});
