import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { markdownToDocument, type Issue, type IssueComment, type IssueActivityItem, type IssueAttachment, type Project } from '@taskcup/shared';
import { features } from '../../registry';
import { CreateIssueFields } from './Toolbar';

vi.mock('./extensions', async () => {
  const {default: receiving} = await import('./fixtures/receiving');
  return {issueDetailFields: [], issueColumns: receiving.columns, issueCreateFields: receiving.createFields, issueEditFields: []};
});
import { useResource, usePages } from '../../ui/hooks';

const renderers = vi.hoisted(() => ({description: 'rich', comment: 'rich'} as Record<'description' | 'comment', 'rich' | 'plain'>));
vi.mock('../editor/api', () => ({
  useFieldRenderer: (_project: string, field: 'description' | 'comment') => renderers[field],
  useReadyFieldRenderer: (_project: string, field: 'description' | 'comment') => renderers[field],
  useChecklistTemplates: () => [],
}));

vi.mock('../../session', () => ({
  useSession: () => ({projectVersion: 0, user: {id: 'maya'}}),
}));
vi.mock('../../ui/hooks', async (original) => ({
  ...(await original<typeof import('../../ui/hooks')>()),
  usePages: vi.fn(),
  useResource: vi.fn(),
}));

const script = '<script>window.bad = true</script>';
const filename = '<script>.txt';
const author = {id: 'maya', name: 'Упомянутый Пользователь'};
const project = {id: 'delivery', key: 'DOST', name: 'Платформа доставки', actions: ['issue.view']} as Project;
const defaultScreens = {view: null, edit: null, layout: [], pins: [], pinVersion: 0, canPin: false, canConfigure: false};
const option = {id: 'default', name: 'Задача', position: 2, isDefault: true};
const timestamp = '2026-11-28T14:00:00Z';
const issue: Issue = {
  id: 'cargo', projectId: project.id, key: 'DOST-4', number: 4, title: 'Проверить интервалы доставки',
  description: script + '\n\n**Склад** и [опасная ссылка](javascript:alert%281%29)',
  descriptionDocument: markdownToDocument(script + '\n\n**Склад** и [опасная ссылка](javascript:alert%281%29)'),
  descriptionVersion: 2, version: '1767225600.000000', type: {...option, epic: false, subtask: false},
  status: {...option, category: 'todo', name: 'К выполнению'}, priority: {...option, name: 'Средний'},
  typeId: option.id, statusId: option.id, priorityId: option.id,
  author, authorId: author.id, assignee: null, assigneeId: null, parentId: null, labels: ['интервалы'],
  dueDate: null, createdAt: timestamp, updatedAt: timestamp, resolvedAt: null, actions: ['issue.view'],
};
const comment: IssueActivityItem = {
  id: 'comment', createdAt: timestamp, kind: 'comment',
  comment: {id: 'comment', issueId: issue.id, authorId: author.id, author, body: script, bodyDocument: markdownToDocument(script), version: 1, createdAt: timestamp, editedAt: null,
    visibility:{type:'public'}, pinned:false, reactions:[]},
};
const attachment: IssueAttachment = {
  id: 'metadata', issueId: issue.id, name: filename, contentType: 'text/plain',
  size: 4, preview: false, author, createdAt: timestamp,
};

beforeEach(() => {
  vi.clearAllMocks();
  renderers.description = 'rich';
  renderers.comment = 'rich';
  vi.mocked(useResource).mockImplementation((path) => ({
    refresh: vi.fn(),
    data: path === '/issues/DOST-4' ? issue
      : path === '/issues/DOST-4/watchers' ? {watching: false, count: 1}
      : path === '/issues/DOST-4/screens' ? defaultScreens
      : path?.startsWith('/projects/delivery/screens/create?') ? null : undefined,
  }));
  vi.mocked(usePages).mockImplementation((path) => ({
    items: path?.startsWith('/issues/DOST-4/activity')
      ? [comment]
      : path?.startsWith('/issues/DOST-4/attachments')
        ? [attachment]
        : path?.startsWith('/projects/delivery/issues')
          ? [{...issue, extensions: {receiving: {reference: 'Складской реестр'}}}]
          : [],
    busy: false, hasMore: false, loaded: true, more: vi.fn(), error: undefined,
  }));
});

describe('issue feature integration', () => {
  it('shows the archived banner and removes the watch action from a full issue card', () => {
    vi.mocked(useResource).mockImplementation((path) => ({
      refresh: vi.fn(), data: path === '/issues/DOST-4/screens' ? defaultScreens
        : path === '/issues/DOST-4' ? {...issue, archived: true}
        : path === '/projects/delivery' ? {...project, archived: true}
        : path === '/issues/DOST-4/watchers' ? {watching: false, count: 1}
      : path === '/issues/DOST-4/screens' ? defaultScreens
      : path?.startsWith('/projects/delivery/screens/create?') ? null : undefined,
    }));
    const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/browse/DOST-4']}>
        <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
      </MemoryRouter>,
    );
    expect(markup).toContain('Проект в архиве');
    expect(markup).toContain(issue.title);
    expect(markup).not.toContain('aria-label="Наблюдатели"');
  });

  it('renders a custom field change with its own name and both historical values', () => {
    const display = {labelKey: 'customfields.fields', fieldName: 'Акт приёмки', beforeText: 'Черновик № 17', afterText: 'Подписан комиссией'};
    vi.mocked(usePages).mockImplementation((path) => ({
      items: path?.startsWith('/issues/DOST-4/activity') ? [{
        id: 'history', kind: 'history', createdAt: timestamp,
        history: {id: 'history', issueId: issue.id, actor: author, actorId: author.id,
          field: 'customFields.receiving', before: null, after: null, createdAt: timestamp, display},
      }] : [],
      busy: false, hasMore: false, loaded: true, more: vi.fn(), error: undefined,
    }));
    const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/browse/DOST-4']}>
        <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
      </MemoryRouter>,
    );
    expect(markup).toContain('Изменено поле «Акт приёмки»');
    expect(markup).toContain('Черновик № 17');
    expect(markup).toContain('Подписан комиссией');
  });

  it('registers list, full card, search and create slots with project permission', () => {
    const feature = features.find((candidate) => candidate.projectPages?.some(({path}) => path === 'issues'));
    expect(feature?.projectPages?.find(({path}) => path === 'issues')?.permission).toBe('issue.view');
    expect(feature?.pages?.some(({path}) => path === 'browse/:issueKey')).toBe(true);
    expect(feature?.createSlot).toBeDefined();
    expect(feature?.searchSlot).toBeDefined();
  });

  it('uses search params for issue filters and opens a side panel from its issue key', () => {
    const entry = features.flatMap((feature) => feature.projectPages ?? []).find(({path}) => path === 'issues');
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/projects/delivery/issues?q=склад&label=интервалы&sort=title&direction=asc&issue=DOST-4']}>
        <Routes>
          <Route path="projects/:id" element={<Outlet context={{project, base: '/projects/delivery'}} />}>
            <Route path="issues" element={entry?.element ?? null} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const path = vi.mocked(usePages).mock.calls.find(([request]) => request?.startsWith('/projects/delivery/issues?'))?.[0];
    expect(path).toBeTruthy();
    const params = new URL(path!, 'http://taskcup.test').searchParams;
    expect(Object.fromEntries(params)).toMatchObject({q: 'склад', label: 'интервалы', sort: 'title', direction: 'asc'});
    expect(params.has('issue')).toBe(false);
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain('/browse/DOST-4');
  });

  it('suggests creating the first issue in an empty project only to people who may create one', () => {
    vi.mocked(usePages).mockImplementation(() => ({
      items: [], busy: false, hasMore: false, loaded: true, more: vi.fn(), error: undefined,
    }));
    const entry = features.flatMap((feature) => feature.projectPages ?? []).find(({path}) => path === 'issues');
    const render = (actions: string[]) => renderToStaticMarkup(
      <MemoryRouter initialEntries={['/projects/delivery/issues']}>
        <Routes>
          <Route path="projects/:id" element={<Outlet context={{project: {...project, actions}, base: '/projects/delivery'}} />}>
            <Route path="issues" element={entry?.element ?? null} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const author = render(['issue.view', 'issue.create']);
    expect(author).toContain('Задач пока нет');
    expect(author).toContain('Создайте первую задачу');
    expect(author).toMatch(/<button[^>]*>.*Создать первую задачу<\/button>/);
    expect(author).not.toMatch(/<button[^>]*>(?:(?!<\/button>).)*Создать задачу<\/button>/);
    const viewer = render(['issue.view']);
    expect(viewer).toContain('Задач пока нет');
    expect(viewer).not.toContain('Создайте первую задачу');
    expect(viewer).not.toMatch(/<button[^>]*>.*Создать (первую )?задачу<\/button>/);
  });

  it('lets a viewer watch an issue and displays empty history labels as a dash', () => {
    const changes: IssueActivityItem = {
      id: 'labels-change', kind: 'history', createdAt: timestamp,
      history: {id: 'labels-change', issueId: issue.id, createdAt: timestamp, actorId: author.id, actor: author,
        field: 'labels', before: ['интервалы'], after: []},
    };
    vi.mocked(usePages).mockImplementation((path) => ({
      items: path?.includes('/activity?') ? [changes] : [], hasMore: false, busy: false, loaded: true, more: vi.fn(), error: undefined,
    }));
    const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/browse/DOST-4']}>
        <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
      </MemoryRouter>,
    );
    expect(markup).toContain('aria-pressed="false">Наблюдать');
    expect(markup).toContain('<dt>Стало</dt><dd>—</dd>');
  });

  it('renders script-shaped issue descriptions, comments and filenames as literal text', () => {
    const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/browse/DOST-4']}>
        <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
      </MemoryRouter>,
    );
    expect(markup).toContain('&lt;script&gt;.txt');
    expect(markup.match(/&lt;script&gt;window.bad = true&lt;\/script&gt;/g)).toHaveLength(2);
    expect(markup).toContain('<strong>Склад</strong>');
    expect(markup).not.toContain('<script');
    expect(markup).not.toContain('href="javascript:');
  });

  it('shows small attachments in bytes and preserves kilobytes from 1024 bytes', () => {
    vi.mocked(usePages).mockImplementation((path) => ({
      items: path?.startsWith('/issues/DOST-4/attachments?') ? [0, 1023, 1024].map((size) =>
        ({...attachment, id: String(size), size})) : [],
      hasMore: false, busy: false, loaded: true, more: vi.fn(), error: undefined,
    }));
    const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={['/browse/DOST-4']}>
        <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
      </MemoryRouter>,
    );
    expect(markup).toContain('0 Б');
    expect(markup).toMatch(/1[\s\u00a0]023 Б/);
    expect(markup).toContain('1 КБ');
  });
});

it('an independent web feature contributes a column and a field in the create form', () => {
  const entry = features.flatMap((feature) => feature.projectPages ?? []).find(({path}) => path === 'issues');
  const markup = renderToStaticMarkup(
    <MemoryRouter initialEntries={['/projects/delivery/issues']}>
      <Routes>
        <Route path="projects/:id" element={<Outlet context={{project, base: '/projects/delivery'}} />}>
          <Route path="issues" element={<>{entry?.element}
            <CreateIssueFields project={project} options={{types: [issue.type], priorities: [issue.priority], statuses: [issue.status]}}
              request={{}} draft={{title: ''}} setDraft={() => {}} close={() => {}} createdHidden={() => {}} />
          </>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  expect.soft(markup).toContain('Складской реестр');
  expect(markup).toContain('Номер реестра');
});

it('renders a module history label and formatted values in the issue card', () => {
  const history = {
    id: 'points-change', issueId: issue.id, createdAt: timestamp, actorId: author.id, actor: author,
    field: 'points', before: 3, after: null,
    display: {labelKey: 'projects.projectName', beforeText: '3 балла', afterText: null},
  };
  const changes: IssueActivityItem[] = [
    {id: history.id, kind: 'history', createdAt: timestamp, history},
    {id: 'legacy', kind: 'history', createdAt: timestamp,
      history: {...history, id: 'legacy', before: 0, after: 3, display: {labelKey: 'removed.field.points'}}},
  ];
  vi.mocked(usePages).mockImplementation((path) => ({
    items: path?.includes('/activity?') ? changes : [], hasMore: false, busy: false, loaded: true, more: vi.fn(), error: undefined,
  }));
  const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
  const markup = renderToStaticMarkup(
    <MemoryRouter initialEntries={['/browse/DOST-4']}>
      <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
    </MemoryRouter>,
  );
  expect(markup).toContain('Изменено поле «Название»');
  expect(markup).toContain('<dt>Было</dt><dd>3 балла</dd>');
  expect(markup).toContain('<dt>Стало</dt><dd>—</dd>');
  expect(markup).toContain('Изменено поле «points»');
  expect(markup).toContain('<dt>Было</dt><dd>0</dd>');
});

it('displays saved mention names in rich text and opens a linked comment outside the first activity page', () => {
  const person = {id: '44b0faaf-3550-4f23-8665-efa3f2361871', name: 'Читатель <Пример>'};
  const commentId = '4af1b26b-a185-4f54-b26a-9983db80be73';
  const mention = {type: 'mention' as const, attrs: {id: person.id}};
  const task = {...issue, actions: [...issue.actions, 'issue.comment' as const], description: 'Согласовать с @[' + person.id + ']', mentions: [person],
    descriptionDocument: {type: 'doc' as const, version: 1 as const, content: [{type: 'paragraph' as const, content: [
      {type: 'text' as const, text: 'Согласовать с '}, mention, {type: 'text' as const, text: ' и пример '},
      {type: 'text' as const, text: '@[' + person.id + ']', marks: [{type: 'code' as const}]},
    ]}]}};
  const focused:IssueComment = {id: commentId, issueId: task.id, authorId: author.id, author, body: 'Отметили @[' + person.id + ']',
    bodyDocument: {type: 'doc' as const, version: 1 as const, content: [{type: 'paragraph' as const, content: [{type: 'text' as const, text: 'Отметили '}, mention]}]},
    version: 1, createdAt: timestamp, editedAt: null, mentions: [person],visibility:{type:'public'},pinned:false,reactions:[]};
  vi.mocked(useResource).mockImplementation((path) => ({
    refresh: vi.fn(),
    data: path === '/issues/DOST-4/screens' ? defaultScreens
      : path === '/issues/DOST-4' ? task : path === '/issues/DOST-4/comments/' + commentId ? focused : undefined,
  }));
  vi.mocked(usePages).mockImplementation(() => ({
    items: [], hasMore: true, busy: false, loaded: true, more: vi.fn(), error: undefined,
  }));
  const entry = features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey');
  const markup = renderToStaticMarkup(
    <MemoryRouter initialEntries={['/browse/DOST-4#comment-' + commentId]}>
      <Routes><Route path="browse/:issueKey" element={entry?.element ?? null} /></Routes>
    </MemoryRouter>,
  );
  expect.soft(markup).toContain('Согласовать с <span class="issue-mention rt-mention">@Читатель &lt;Пример&gt;</span>');
  expect.soft(markup).toContain('<code class="rt-inline-code">@[' + person.id + ']</code>');
  expect.soft(markup).toContain('id="comment-' + commentId + '"');
  expect.soft(markup).toContain('Отметили <span class="issue-mention rt-mention">@Читатель &lt;Пример&gt;</span>');
  expect(markup).toContain('class="issue-comment-placeholder"');
});

describe('field renderer from project editor settings', () => {
  const card = () => renderToStaticMarkup(
    <MemoryRouter initialEntries={['/browse/DOST-4']}>
      <Routes><Route path="browse/:issueKey" element={features.flatMap((feature) => feature.pages ?? []).find(({path}) => path === 'browse/:issueKey')?.element ?? null} /></Routes>
    </MemoryRouter>,
  );
  const create = () => renderToStaticMarkup(
    <MemoryRouter>
      <CreateIssueFields project={project} options={{types: [issue.type], priorities: [issue.priority], statuses: [issue.status]}}
        request={{}} draft={{title: ''}} setDraft={() => {}} close={() => {}} createdHidden={vi.fn()} />
    </MemoryRouter>,
  );

  it('shows a plain-renderer description as unformatted text with its line breaks', () => {
    renderers.description = 'plain';
    const markup = card();
    expect(markup).toContain('<div class="issue-markdown rt-plain">&lt;script&gt;window.bad = true&lt;/script&gt;\n\n**Склад** и [опасная ссылка](javascript:alert%281%29)</div>');
    expect(markup).not.toContain('<strong>Склад</strong>');
    expect(markup).not.toContain('href="javascript:');
  });

  it('renders a rich description and comments from the stored documents', () => {
    const markup = card();
    expect(markup).toContain('class="issue-markdown rt-view"');
    expect(markup).toContain('<strong>Склад</strong>');
  });

  it('creates issues with a literal textarea for the plain renderer and the visual editor otherwise', () => {
    renderers.description = 'plain';
    expect(create()).toMatch(/<textarea[^>]*>/);
    expect(create()).not.toContain('class="rt-editor"');
    renderers.description = 'rich';
    const rich = create();
    expect(rich).toContain('class="rt-editor"');
    expect(rich).toContain('role="textbox" aria-multiline="true" aria-label="Описание"');
  });
});
