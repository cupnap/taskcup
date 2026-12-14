import {test, expect, projectKey, signIn} from './fixtures';
import {captureScreen} from './screen-audit';

test('настроить назначение задачи агенту в редакторе правила', async ({administrator, page, baseURL}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.request.patch('/api/profile', {headers, data: {name: administrator.name, language: 'ru', theme: 'system'}});
  const project = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('AUTO'), name: 'Диспетчерская выпуска'},
  });
  expect(project.status(), await project.text()).toBe(201);
  const {id: projectId} = await project.json() as {id: string};
  const created = await page.request.post('/api/projects/' + projectId + '/agents', {headers, data: {
    name: 'Агент готовности выпуска',
    description: 'Проверяет критерии приёмки',
    instructions: 'Найди пропущенные риски выпуска.',
    enabled: true,
  }});
  expect(created.status(), await created.text()).toBe(201);
  const {id: agentId} = await created.json() as {id: string};

  await page.goto('/projects/' + projectId + '/settings/automation');
  await page.getByRole('button', {name: 'Создать правило'}).press('Enter');
  const name = page.getByLabel('Название правила');
  await expect(name).toBeFocused();
  await name.fill('Собрать риски перед выкладкой');
  await page.getByLabel('Способ запуска').selectOption('manual');
  await page.getByLabel('Тип шага').selectOption({label: 'Назначить агенту'});
  const agent = page.getByLabel('Агент', {exact: true});
  await agent.selectOption({label: 'Агент готовности выпуска'});
  await expect(agent).toHaveValue(agentId);
  const instructions = page.getByLabel('Задание для агента');
  await instructions.fill('{{issue.description}}');
  await expect(instructions).toHaveJSProperty('validationMessage', 'Введите обычный текст. В задании для агента нельзя использовать выражения.');
  const prompt = 'Сверьте критерии приёмки для первого региона выкладки.';
  await instructions.fill(prompt);
  const variants = await captureScreen(page, 'agent-automation', 'editor');
  for (const [variant, findings] of Object.entries(variants))
    expect(findings.truncated, variant).toEqual([]);
  const saved = page.waitForResponse(res => res.url().endsWith('/automation/rules') && res.request().method() === 'POST');
  await page.getByRole('button', {name: 'Сохранить правило'}).click();
  const reply = await saved;
  expect(reply.status(), await reply.text()).toBe(201);
  const rule = await reply.json() as {steps: unknown[]};
  expect(rule.steps).toEqual([{kind: 'extension', name: 'ai-agents.assign', config: {agentId, prompt}}]);
});
