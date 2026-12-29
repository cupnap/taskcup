// @vitest-environment jsdom
import {act, useRef} from 'react';
import {createRoot, type Root} from 'react-dom/client';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import type {Page} from '@taskcup/shared';
import {page, RequestError} from '../client';
import {useCalmValue} from './calm-value';
import {useSteadyPages} from './steady-reads';

vi.mock('../client', async load => ({...await load<typeof import('../client')>(), page: vi.fn()}));
Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);

type Answer = {resolve: (value: Page<number>) => void; reject: (error: unknown) => void; cursor?: string; limit?: number};
let answers: Answer[];
let root: Root;
let host: HTMLDivElement;
let list: ReturnType<typeof useSteadyPages<number>>;

function List({path = '/issues', revision = 0}: {path?: string; revision?: number}) {
  list = useSteadyPages<number>(path, revision);
  return null;
}
const render = (path: string, revision: number) => act(async () => root.render(<List path={path} revision={revision} />));
const rows = (from: number, size: number) => Array.from({length: size}, (_, index) => from + index);
const reply = (items: number[], nextCursor: string | null) => act(async () => answers.shift()!.resolve({items, nextCursor}));

beforeEach(() => {
  answers = [];
  vi.mocked(page).mockImplementation((_path, cursor, options) => new Promise((resolve, reject) => {
    answers.push({resolve: resolve as Answer['resolve'], reject, cursor, limit: options?.pageSize});
  }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

it('a reread keeps the rows on screen and every page that was opened', async () => {
  await render('/issues', 0);
  expect(list).toMatchObject({loaded: false, busy: true});
  await reply(rows(0, 50), 'second');
  await act(async () => list.more());
  expect(list.busy).toBe(true);
  await reply(rows(50, 50), 'third');
  expect(list.items).toHaveLength(100);

  await render('/issues', 1);
  expect(list).toMatchObject({loaded: true, busy: false});
  expect(list.items).toHaveLength(100);
  expect(answers[0]?.limit).toBe(100);
  await reply(rows(1, 100), 'third');
  expect(list.items).toEqual(rows(1, 100));
  expect(answers).toHaveLength(0);
});

it('a page requested during a reread is not lost', async () => {
  await render('/issues', 0);
  await reply(rows(0, 50), 'second');
  await render('/issues', 1);
  await act(async () => list.more());
  expect(list.busy).toBe(true);
  await reply(rows(0, 50), 'second');
  expect(answers[0]?.cursor).toBe('second');
  await reply(rows(50, 50), null);
  expect(list.items).toEqual(rows(0, 100));
  expect(list).toMatchObject({busy: false, hasMore: false});
});

it('a reread that starts while the next page is loading brings that page too', async () => {
  await render('/issues', 0);
  await reply(rows(0, 50), 'second');
  await act(async () => list.more());
  await render('/issues', 1);
  await reply(rows(50, 50), 'third');
  expect(list.items).toHaveLength(50);
  await reply(rows(0, 100), 'third');
  expect(list.items).toEqual(rows(0, 100));
});

it('rows disappear when access is withdrawn or another list is opened', async () => {
  await render('/issues', 0);
  await reply(rows(0, 3), null);
  await render('/issues', 1);
  await act(async () => answers.shift()!.reject(new RequestError('FORBIDDEN', 403)));
  expect(list).toMatchObject({items: [], loaded: false, error: 'FORBIDDEN'});
  await render('/issues', 2);
  await reply(rows(0, 3), null);
  await render('/boards', 2);
  expect(list).toMatchObject({items: [], loaded: false, busy: true});
});

it('a failed next page keeps the list and can be requested again', async () => {
  await render('/issues', 0);
  await reply(rows(0, 50), 'second');
  await act(async () => list.more());
  await act(async () => answers.shift()!.reject(new RequestError('INTERNAL', 500)));
  expect(list.items).toHaveLength(50);
  expect(list).toMatchObject({busy: false, hasMore: true, error: 'INTERNAL'});
  await act(async () => list.more());
  await reply(rows(50, 10), null);
  expect(list.items).toHaveLength(60);
  expect(list.error).toBeUndefined();
});

it('rows of a hovered panel wait until the pointer leaves', async () => {
  function Panel({value}: {value?: string}) {
    const anchor = useRef<HTMLElement>(null);
    return <div className="panel"><b ref={anchor}>{useCalmValue(value, anchor, '.panel')}</b></div>;
  }
  await act(async () => root.render(<Panel value="first" />));
  const panel = host.querySelector('.panel')!;
  const hovered = vi.spyOn(panel, 'matches').mockReturnValue(true);
  await act(async () => root.render(<Panel value="second" />));
  expect(panel.textContent).toBe('first');
  await act(async () => panel.dispatchEvent(new Event('pointerleave')));
  expect(panel.textContent).toBe('second');
  hovered.mockReturnValue(false);
  await act(async () => root.render(<Panel value="third" />));
  expect(panel.textContent).toBe('third');
  hovered.mockReturnValue(true);
  await act(async () => root.render(<Panel />));
  expect(panel.textContent).toBe('');
});
