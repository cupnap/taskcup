import {expect, projectEvents, projectKey, signIn, test, uniqueEmail} from './fixtures';
import {captureScreen} from './screen-audit';

test('a component saves with an assignment warning and the catalogue updates when the lead loses assignment access',
  async ({page, browser, baseURL, administrator}) => {
    const headers = await signIn(page.request, administrator, baseURL!);
    expect((await page.request.patch('/api/profile', {
      headers, data: {name: administrator.name, language: 'ru', theme: 'system'},
    })).status()).toBe(200);
    const project = await page.request.post('/api/projects', {
      headers, data: {key: projectKey('LEAD'), name: 'Ночная логистика'},
    });
    expect(project.status(), await project.text()).toBe(201);
    const {id: projectId} = await project.json() as {id: string};
    const path = '/projects/' + projectId;
    const lead = {name: 'Пример Ответственного за Компонент', email: uniqueEmail('component-lead')};
    const invite = await page.request.post('/api/invites', {headers, data: lead});
    expect(invite.status(), await invite.text()).toBe(201);
    const {url, userId} = await invite.json() as {url: string; userId: string};
    const guest = await browser.newContext({baseURL});
    try {
      const accepted = await guest.request.post('/api/invites/accept', {
        headers, data: {token: new URL(url).searchParams.get('token'), password: 'Пароль-руководителя-813'},
      });
      expect(accepted.status(), await accepted.text()).toBe(204);
    } finally {
      await guest.close();
    }
    const changeRole = async (role: 'viewer' | 'member') => {
      const response = await page.request.post('/api' + path + '/members', {headers, data: {userId, role}});
      expect(response.status(), await response.text()).toBe(201);
    };
    await changeRole('viewer');
    const room = await projectEvents(page, path + '/settings/components');
    const add = page.getByRole('button', {name: 'Создать компонент', exact: true});
    await add.click();
    const editor = page.getByRole('dialog', {name: 'Создать компонент'});
    await editor.getByLabel('Название').fill('Сортировка ночных поездов');
    await editor.getByLabel('Руководитель компонента', {exact: true}).selectOption({value: userId});
    await editor.getByLabel('Исполнитель по умолчанию', {exact: true}).selectOption('componentLead');
    await editor.getByRole('button', {name: 'Создать компонент', exact: true}).click();
    await expect(editor).toBeHidden();
    await expect(add).toBeFocused();
    const row = page.getByRole('row').filter({hasText: 'Сортировка ночных поездов'});
    const warning = row.getByText('Руководитель не может быть исполнителем', {exact: true});
    await expect(warning).toBeVisible();

    await changeRole('member');
    await expect(warning).toHaveCount(0);
    await changeRole('viewer');
    await room.delivered('project.member.changed', [userId]);
    await expect(warning).toBeVisible();
    const variants = await captureScreen(page, 'components', 'lead-warning');
    for (const [variant, finding] of Object.entries(variants))
      expect(finding.truncated, variant).toEqual([]);
    const actions = row.getByRole('button', {name: 'Действия для «Сортировка ночных поездов»'});
    await actions.click();
    await row.getByRole('button', {name: 'Изменить', exact: true}).click();
    const edit = page.getByRole('dialog', {name: 'Изменить «Сортировка ночных поездов»'});
    await expect(edit.getByText('Руководитель не может быть исполнителем', {exact: true})).toBeVisible();
    const editorVariants = await captureScreen(page, 'components', 'lead-warning-editor');
    for (const [variant, finding] of Object.entries(editorVariants))
      expect(finding.truncated, variant).toEqual([]);
    await page.keyboard.press('Escape');
    await expect(actions).toBeFocused();
  });
