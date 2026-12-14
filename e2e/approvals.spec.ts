import {randomUUID} from 'node:crypto';
import type {Page} from '@playwright/test';
import type {WorkflowApprovalParticipant, WorkflowApprovalRound, WorkflowState} from '../packages/shared/src';
import {expect, projectEvents, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test.use({locale: 'ru-RU'});

type IssueReference = {key: string; statusId: string};
type StatusOption = {id: string; name: string; category: 'todo' | 'in_progress' | 'done'};

async function capture(page: Page, screen: string) {
  const results = await captureScreen(page, 'approvals', screen);
  for (const result of Object.values(results)) expect(result.truncated).toEqual([]);
}

test('configure and approve work with the keyboard, then see the decision in activity', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('REV'), name: 'Согласование закупок'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  const {statuses} = await (await page.request.get('/api' + project + '/issue-options', {headers})).json() as {statuses: StatusOption[]};
  const review = statuses.find(item => item.category === 'in_progress')!;
  const done = statuses.find(item => item.category === 'done')!;
  const open = statuses.find(item => item.category === 'todo')!;
  await page.goto(project + '/settings/workflow');
  await page.getByRole('button', {name: 'Создать черновик', exact: true}).press('Enter');
  await page.getByRole('button', {name: 'Настроить согласование ' + review.name, exact: true}).press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Настроить согласование'});
  await dialog.getByLabel('Название согласования').fill('Согласование доставки оборудования');
  await dialog.getByRole('checkbox', {name: administrator.name, exact: true}).check();
  await dialog.getByLabel('Статус после одобрения').selectOption(done.id);
  await dialog.getByLabel('Статус после отказа').selectOption(open.id);
  await capture(page, 'workflow-approval-form');
  await dialog.getByRole('button', {name: 'Применить', exact: true}).click();
  await expect(dialog).toHaveCount(0);
  const draftReady = page.waitForResponse(reply => reply.request().method() === 'PUT' && new URL(reply.url()).pathname.endsWith('/workflow/draft'));
  await page.getByRole('button', {name: 'Сохранить черновик', exact: true}).click();
  const drafted = await draftReady;
  expect(drafted.status(), await drafted.text()).toBe(200);
  const {version} = await drafted.json() as {version: number};
  const published = await page.request.post('/api' + project + '/workflow/publish', {headers, data: {version}});
  expect(published.status(), await published.text()).toBe(200);
  const issueResponse = await page.request.post('/api' + project + '/issues', {
    headers, data: {title: 'Заменить оборудование на складе', statusId: review.id},
  });
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as IssueReference;
  await page.goto(project + '/approvals');
  await expect(page.getByRole('heading', {name: 'Согласования', exact: true})).toBeVisible();
  await page.getByLabel('Показать').selectOption('mine');
  await expect(page.getByRole('link', {name: /Заменить оборудование/})).toBeVisible();
  await capture(page, 'project-approval-list');
  await page.getByRole('link', {name: /Заменить оборудование/}).click();
  await page.waitForURL('**/browse/' + issue.key);
  await expect(page.getByRole('button', {name: 'Одобрить', exact: true})).toBeVisible();
  await capture(page, 'issue-pending-approval');
  const manage = page.getByRole('button', {name: 'Изменить согласующих', exact: true});
  await manage.press('Enter');
  const approvers = page.getByRole('dialog', {name: 'Изменить согласующих', exact: true});
  await expect(approvers.getByRole('checkbox', {name: administrator.name, exact: true})).toBeChecked();
  await capture(page, 'issue-approvers-dialog');
  await page.keyboard.press('Escape');
  await expect(approvers).toHaveCount(0);
  await expect(manage).toBeFocused();
  const action = page.getByRole('button', {name: 'Одобрить', exact: true});
  await action.press('Enter');
  await expect(action).toHaveCount(0);
  await page.getByRole('group', {name: 'Активность'}).getByRole('button', {name: 'Согласования'}).press('Enter');
  await expect(page.getByText('Одобрено', {exact: true}).first()).toBeVisible();
  await capture(page, 'issue-approval-history');
  const saved = await (await page.request.get('/api/issues/' + issue.key, {headers})).json() as IssueReference;
  expect(saved.statusId).toBe(done.id);
});

test('configure an approval source and recover a work item that needs approvers', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('QRM'), name: 'Экспертиза договоров'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  const name = 'Эксперты по договору';
  const field = await page.request.post('/api' + project + '/custom-fields', {headers, data: {name, kind: 'users'}});
  expect(field.status(), await field.text()).toBe(201);
  const groupName = 'Комиссия по договору ' + projectKey('QRG');
  const group = await page.request.post('/api/permissions/directory/groups', {headers, data: {name: groupName}});
  expect(group.status(), await group.text()).toBe(201);
  const {statuses} = await (await page.request.get('/api' + project + '/issue-options', {headers})).json() as {statuses: StatusOption[]};
  const review = statuses.find(item => item.category === 'in_progress')!;
  const done = statuses.find(item => item.category === 'done')!;
  const open = statuses.find(item => item.category === 'todo')!;
  const workflowEvents = await projectEvents(page, project + '/settings/workflow');
  await page.getByRole('button', {name: 'Создать черновик', exact: true}).press('Enter');
  await page.getByRole('button', {name: 'Настроить согласование ' + review.name, exact: true}).press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Настроить согласование'});
  await dialog.getByLabel('Название согласования').fill('Согласование условий договора');
  await dialog.getByLabel('Источник согласующих').selectOption('groups');
  await dialog.getByRole('checkbox', {name: groupName, exact: true}).check();
  await dialog.getByLabel('Кто должен одобрить').selectOption('count');
  await expect(dialog.getByLabel('Число одобрений от каждой группы')).toHaveValue('1');
  await capture(page, 'workflow-approval-group-source');
  await dialog.getByLabel('Источник согласующих').selectOption('field');
  await dialog.getByLabel('Поле согласующих').selectOption({label: name});
  await dialog.getByLabel('Кто должен одобрить').selectOption('count');
  await dialog.getByLabel('Число одобрений').fill('1');
  await dialog.getByRole('checkbox', {name: 'Автор задачи', exact: true}).check();
  await dialog.getByLabel('Статус после одобрения').selectOption(done.id);
  const declined = dialog.getByLabel('Статус после отказа');
  await declined.selectOption(open.id);
  const apply = dialog.getByRole('button', {name: 'Применить', exact: true});
  await page.setViewportSize({width: 390, height: 844});
  await declined.focus();
  await expect(declined).toBeInViewport({ratio: 1});
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', {name: 'Отмена', exact: true})).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(apply).toBeFocused();
  await expect(apply).toBeInViewport({ratio: 1});
  await dialog.getByLabel('Название согласования').focus();
  await capture(page, 'workflow-approval-source');
  await dialog.getByRole('checkbox', {name: 'Автор задачи', exact: true}).uncheck();
  await apply.press('Enter');
  await expect(dialog).toHaveCount(0);
  const draftReady = page.waitForResponse(reply => reply.request().method() === 'PUT' && new URL(reply.url()).pathname.endsWith('/workflow/draft'));
  await page.getByRole('button', {name: 'Сохранить черновик', exact: true}).press('Enter');
  const drafted = await draftReady;
  expect(drafted.status(), await drafted.text()).toBe(200);
  const {version} = await drafted.json() as {version: number};
  const workflow = '/api' + project + '/workflow';
  const published = await page.request.post(workflow + '/publish', {headers, data: {version}});
  expect(published.status(), await published.text()).toBe(200);
  const state = await published.json() as WorkflowState;
  await workflowEvents.delivered('workflow.published', [id]);
  const issueResponse = await page.request.post('/api' + project + '/issues', {
    headers, data: {title: 'Уточнить сроки поставки и условия оплаты', statusId: review.id},
  });
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as IssueReference;
  const issueEvents = await projectEvents(page, '/browse/' + issue.key);
  await expect(page.getByText('Нужны согласующие', {exact: true})).toBeVisible();
  await capture(page, 'issue-needs-approvers');
  const unchangedDraft = await page.request.put(workflow + '/draft', {headers, data: {version: state.version, scheme: state.live}});
  expect(unchangedDraft.status(), await unchangedDraft.text()).toBe(200);
  const unchanged = await unchangedDraft.json() as WorkflowState;
  await page.getByRole('button', {name: 'Назначить согласующих', exact: true}).press('Enter');
  const manage = page.getByRole('dialog', {name: 'Изменить согласующих', exact: true});
  const approver = manage.getByRole('checkbox', {name: administrator.name, exact: true});
  await approver.check();
  const reload = page.waitForResponse(reply => reply.request().method() === 'GET' &&
    new URL(reply.url()).pathname === '/api/issues/' + issue.key + '/approvals');
  const republished = await page.request.post(workflow + '/publish', {headers, data: {version: unchanged.version}});
  expect(republished.status(), await republished.text()).toBe(200);
  await issueEvents.delivered('workflow.published', [id]);
  const reloaded = await reload;
  expect(reloaded.status(), await reloaded.text()).toBe(200);
  await expect(approver).toBeChecked();
  await manage.getByRole('button', {name: 'Применить', exact: true}).press('Enter');
  await expect(manage).toHaveCount(0);
  const decided = page.waitForResponse(reply => reply.request().method()==='POST' &&
    new URL(reply.url()).pathname.endsWith('/decision'));
  const approve = page.getByRole('button', {name:'Одобрить',exact:true});
  await expect(approve).toBeEnabled();
  await approve.press('Enter');
  const vote = await decided;
  expect(vote.status(),await vote.text()).toBe(201);
  await expect(page.getByRole('button', {name: 'Одобрить', exact: true})).toHaveCount(0);
  const saved = await (await page.request.get('/api/issues/' + issue.key, {headers})).json() as IssueReference;
  expect(saved.statusId).toBe(done.id);
});

test('keep loaded approval pages and send a compact roster change with the keyboard', async ({page, baseURL, administrator}) => {
  test.setTimeout(150_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
  })).status()).toBe(200);
  const profile = await page.request.get('/api/profile', {headers});
  expect(profile.status()).toBe(200);
  const {id: userId} = await profile.json() as {id: string};
  const created = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('PGD'), name: 'Приёмка'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {id} = await created.json() as {id: string};
  const project = '/projects/' + id;
  const workflow = '/api' + project + '/workflow';
  const settings = await page.request.get(workflow, {headers});
  expect(settings.status()).toBe(200);
  const {live, version} = await settings.json() as WorkflowState;
  const review = live.statuses.find(status => status.category === 'in_progress')!;
  const done = live.statuses.find(status => status.category === 'done')!;
  const open = live.statuses.find(status => status.category === 'todo')!;
  const name = 'Проверка комплектации и гарантийных документов';
  live.workflows[0]!.approvals = [{
    statusId: review.id, name, approverIds: [userId], approvedStatusId: done.id, declinedStatusId: open.id,
  }];
  const saved = await page.request.put(workflow + '/draft', {headers, data: {version, scheme: live}});
  expect(saved.status(), await saved.text()).toBe(200);
  const draft = await saved.json() as WorkflowState;
  const published = await page.request.post(workflow + '/publish', {headers, data: {version: draft.version}});
  expect(published.status(), await published.text()).toBe(200);

  const createdIssue = await page.request.post('/api' + project + '/issues', {
    headers, data: {title: 'Принять оборудование по спецификации', statusId: review.id},
  });
  expect(createdIssue.status(), await createdIssue.text()).toBe(201);
  const issue = await createdIssue.json() as IssueReference;
  const roundPath = '/api/issues/' + issue.key + '/approvals';
  const roundResponse = await page.request.get(roundPath, {headers});
  expect(roundResponse.status(), await roundResponse.text()).toBe(200);
  const {items: [round]} = await roundResponse.json() as {items: WorkflowApprovalRound[]};
  const first = Array.from({length: 99}, (_, n): WorkflowApprovalParticipant => ({
    id: randomUUID(), name: 'Специалист по приёмке № ' + (n + 1), decision: null, decidedAt: null,
  }));
  const people = [...round!.approvals, ...first];
  const later = {id: randomUUID(), name: 'Первый Согласующий', decision: null, decidedAt: null};
  let latestPerson = later;
  const fakeCursor = 'participant-continuation';
  let savedEdit = false;
  let limitExceeded = false;
  await page.route(url => url.pathname === roundPath, route => {
    const refreshed = savedEdit ? people.filter(person => person.id !== userId) : people;
    return route.fulfill({
      json: {items: [limitExceeded
        ? {...round!, approverLimitExceeded: true, approvals: [], approvalsCursor: null, canVote: false, canManage: false}
        : {...round!, name: savedEdit ? 'Проверка комплектации' : name, approvals: refreshed, approvalsCursor: fakeCursor}],
      nextCursor: null},
    });
  });
  let allowEditorPage: () => void = () => undefined;
  const releaseEditorPage = new Promise<void>(resolve => {allowEditorPage = resolve;});
  const participantsPath = roundPath + '/' + round!.id + '/participants';
  await page.route(url => url.pathname === participantsPath, async route => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (!cursor) await releaseEditorPage;
    await route.fulfill({json: cursor === fakeCursor
      ? {items: [latestPerson], nextCursor: null}
      : {items: people, nextCursor: fakeCursor}});
  });

  await page.goto('/browse/' + issue.key);
  const card = page.getByRole('article').filter({has: page.getByRole('heading', {name: /^Проверка комплектации/})});
  const more = card.getByRole('button', {name: 'Ещё согласующие', exact: true});
  await expect(more).toBeVisible();
  await capture(page, 'issue-paged-approval');
  await more.press('Enter');
  await expect(card.getByText(later.name, {exact: true})).toBeAttached();
  const list = card.getByRole('list', {name: 'Согласующие', exact: true});
  await expect(list).toBeFocused();
  const displayedNames = await list.getByRole('listitem').locator('span:first-child').allTextContents();
  expect(displayedNames.indexOf(later.name)).toBeLessThan(displayedNames.indexOf(first[0]!.name));
  await expect(more).toHaveCount(0);

  const manage = card.getByRole('button', {name: 'Изменить согласующих', exact: true});
  await manage.press('Enter');
  const dialog = page.getByRole('dialog', {name: 'Изменить согласующих', exact: true});
  const apply = dialog.getByRole('button', {name: 'Применить', exact: true});
  await expect(dialog.getByRole('status')).toContainText('Загрузка согласующих');
  await expect(apply).toHaveCount(0);
  allowEditorPage();
  const keep = dialog.getByLabel('Поиск согласующих', {exact: true});
  await keep.fill(later.name);
  await expect(dialog.getByRole('checkbox', {name: later.name, exact: true})).toBeChecked();
  await capture(page, 'issue-paged-approval-editor');
  await keep.fill(administrator.name);
  const selected = dialog.getByRole('checkbox', {name: administrator.name, exact: true});
  await selected.uncheck();
  await expect(selected).toBeEnabled();
  await selected.press('Space');
  await expect(selected).toBeChecked();
  await selected.uncheck();

  const peoplePath = roundPath + '/' + round!.id + '/people';
  await page.route(url => url.pathname === peoplePath, route => {
    savedEdit = true;
    return route.fulfill({json: round});
  });
  const update = page.waitForRequest(request => new URL(request.url()).pathname === peoplePath);
  await apply.press('Enter');
  const request = await update;
  expect(request.method()).toBe('PATCH');
  expect(request.postDataJSON()).toEqual({
    remove: [userId], version: round!.version,
  });
  await expect(dialog).toHaveCount(0);
  await expect(manage).toBeFocused();
  await expect(card.getByRole('heading', {name: 'Проверка комплектации', exact: true})).toBeVisible();
  await expect(card.getByText(later.name, {exact: true})).toBeAttached();
  await expect(list.getByText(administrator.name, {exact: true})).toHaveCount(0);

  // The actual project event triggers another GET and revalidation of the loaded participant page.
  latestPerson = {...later, name: 'Следующий Согласующий'};
  const republishedSettings = await page.request.get(workflow, {headers});
  expect(republishedSettings.status()).toBe(200);
  const refreshedWorkflow = await republishedSettings.json() as WorkflowState;
  refreshedWorkflow.live.workflows[0]!.approvals![0]!.name = 'Повторная проверка комплектации';
  const newDraft = await page.request.put(workflow + '/draft', {
    headers, data: {version: refreshedWorkflow.version, scheme: refreshedWorkflow.live},
  });
  expect(newDraft.status(), await newDraft.text()).toBe(200);
  const newVersion = (await newDraft.json() as WorkflowState).version;
  const republish = await page.request.post(workflow + '/publish', {headers, data: {version: newVersion}});
  expect(republish.status(), await republish.text()).toBe(200);
  await expect(card.getByText(latestPerson.name, {exact: true})).toBeAttached();
  await expect(card.getByText(later.name, {exact: true})).toHaveCount(0);

  limitExceeded = true;
  await page.reload();
  await expect(card.getByText('Слишком много согласующих', {exact: true})).toBeVisible();
  await expect(card.getByText(/Раунд продолжится, когда/)).toBeVisible();
  await expect(card.getByRole('button', {name: 'Одобрить', exact: true})).toHaveCount(0);
  await capture(page, 'issue-approval-limit');
});
