// @vitest-environment jsdom
import {act} from 'react';
import {createRoot} from 'react-dom/client';
import {renderToStaticMarkup} from 'react-dom/server';
import {afterEach, beforeEach, expect, it, vi} from 'vitest';
import {DateCalendar} from '../ui/DateCalendar';
import {Language, useText} from './index';

const get = vi.hoisted(() => vi.fn());
vi.mock('../client', () => ({get}));

let node: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  node = document.createElement('div');
  document.body.append(node);
  root = createRoot(node);
  get.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  node.remove();
  vi.unstubAllGlobals();
});

function Probe({count = 1}: {count?: number}) {
  const {t, date} = useText();
  return <>{[t('workspace.projects', {count}), date('2026-12-07T21:30:00Z')].join(' | ')}</>;
}

it('loads the selected bundled language without requesting a server overlay', async () => {
  await act(async () => root.render(<Language value="fr"><Probe /></Language>));
  await act(async () => vi.dynamicImportSettled());
  expect(node.textContent).toMatch(/^Projets \|/);
  expect(get).not.toHaveBeenCalled();
});

it('formats a native ICU count for each Russian plural category', async () => {
  function Count() {
    const {t} = useText();
    return <>{[1, 3, 5, 21].map(count => t('issues.attachmentArchiveCount', {count})).join(' | ')}</>;
  }
  await act(async () => root.render(<Language value="ru"><Count /></Language>));
  expect(node.textContent).toBe('1 запись в архиве | 3 записи в архиве | 5 записей в архиве | 21 запись в архиве');
});

it('formats dates with the selected regional formats and zone', async () => {
  await act(async () => root.render(
    <Language value="ru" timeZone="Europe/Athens" regionalFormats={{dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 6}}>
      <Probe />
    </Language>,
  ));
  expect(node.textContent).toBe('Проекты | 2026-12-07 23:30');
});

it('starts the calendar grid on the configured day', () => {
  const markup = renderToStaticMarkup(
    <Language value="en" regionalFormats={{dateFormat: 'locale', hourCycle: 'locale', firstDayOfWeek: 6}}>
      <DateCalendar id="test-calendar" value="2026-12-07" min="0001-01-01" max="9999-12-31"
        onSelect={() => {}} onClose={() => {}} />
    </Language>,
  );
  const calendar = new DOMParser().parseFromString(markup, 'text/html');
  expect(calendar.querySelector('thead th')?.textContent).toBe('Sat');
});

it('uses ICU plural categories from an installed translation and updates the document direction', async () => {
  const messages = {'workspace.projects': '{count, plural, one {# проект} few {# проекта} many {# проектов} other {# проекта}}'};
  get.mockResolvedValue({locale: 'ru', messages});
  await act(async () => root.render(<Language value="ru" siteVersion={2}><Probe count={22} /></Language>));
  expect(node.textContent).toMatch(/^22 проекта \|/);
  get.mockResolvedValue({locale: 'fa', messages: {'workspace.projects': 'پروژه‌های تیم'}});
  await act(async () => root.render(<Language value="fa" siteVersion={2} documentLanguage><Probe /></Language>));
  expect(node.textContent).toMatch(/^پروژه‌های تیم \|/);
  expect(document.documentElement.lang).toBe('fa');
  expect(document.documentElement.dir).toBe('rtl');
});

it('ignores a stale download after switching locales and falls back on invalid installed ICU', async () => {
  let finish: (value: unknown) => void = () => {};
  get.mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}));
  await act(async () => root.render(<Language value="ru" siteVersion={2}><Probe /></Language>));
  get.mockResolvedValueOnce({locale: 'en', messages: {'workspace.projects': '{count, plural, one {Broken}' }});
  await act(async () => root.render(<Language value="en" siteVersion={2}><Probe /></Language>));
  await act(async () => finish({locale: 'ru', messages: {'workspace.projects': 'Старый пакет'}}));
  expect(node.textContent).toMatch(/^Projects \|/);
  get.mockResolvedValueOnce({locale: 'en', messages: {'workspace.projects': 'Team projects'}});
  await act(async () => root.render(<Language value="en" siteVersion={3}><Probe /></Language>));
  expect(node.textContent).toMatch(/^Team projects \|/);
});

it('uses the installed pack before built-in copy and only requests the chosen language', async () => {
  get.mockResolvedValue({locale: 'pt-BR', messages: {'identity.signIn': 'Entrar no portal'}});
  await act(async () => root.render(<Language value="pt-BR" siteVersion={2}><Probe /></Language>));
  await act(async () => vi.dynamicImportSettled());
  expect(node.textContent).toMatch(/^Projetos \|/);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith('/site/language-packs/pt-BR', {background: true});
  get.mockResolvedValue({locale: 'en', messages: {'workspace.projects': 'Global portfolio'}});
  await act(async () => root.render(<Language value="en" siteVersion={3}><Probe /></Language>));
  expect(node.textContent).toMatch(/^Global portfolio \|/);
});
