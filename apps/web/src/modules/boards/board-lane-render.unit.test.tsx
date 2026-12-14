import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { BoardRow, ColumnHeading } from './BoardView';

it('exposes a keyboard-operable expansion control for a named swimlane', () => {
  const card = 'Карточка';
  const html = renderToStaticMarkup(<BoardRow name="Диспетчер склада" count={2} collapsed={false} toggle={() => undefined}><div>{card}</div></BoardRow>);
  expect(html).toContain('aria-expanded="true"');
  expect(html).toContain('<button');
  expect(html).toContain('Карточка');
});


it('warns when the number of issues in a column falls below its minimum WIP', () => {
  const html = renderToStaticMarkup(<ColumnHeading
    column={{id: 'work', name: 'В работе', statusIds: [], wipLimit: 5, wipMinimum: 2, backlog: false}}
    count={{columnId: 'work', count: 1, points: 0, wipCount: 1, overLimit: false}} />);
  expect(html).toContain('data-wip="true"');
  expect(html).toContain('Ниже минимума WIP');
});
