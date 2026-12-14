import {expect, projectKey, signIn, test, uniqueTag} from './fixtures';
import {captureScreen} from './screen-audit';

test('team suggestions select with the keyboard and render a link in saved comments', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  const teamName = 'Приёмка ' + uniqueTag();
  const teamResponse = await page.request.post('/api/teams', {headers, data:{name:teamName}});
  expect(teamResponse.status(), await teamResponse.text()).toBe(201);
  const team = await teamResponse.json() as {id:string};
  const projectResponse = await page.request.post('/api/projects', {
    headers, data: {key:projectKey('MTN'),name:'Пункты выдачи'},
  });
  expect(projectResponse.status(), await projectResponse.text()).toBe(201);
  const project = await projectResponse.json() as {id:string};
  const issueResponse = await page.request.post('/api/projects/' + project.id + '/issues', {
    headers, data:{title:'Сверить ведомость вечерней смены'},
  });
  expect(issueResponse.status(), await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as {key:string};
  await page.goto('/browse/' + issue.key);
  // Comments use the visual editor by default since rich documents were merged.
  await page.getByRole('button', {name: 'Добавьте комментарий…'}).click();
  const body = page.getByRole('textbox', {name:'Добавить комментарий', exact:true});
  await body.pressSequentially('Согласовать с @' + teamName, {delay: 8});
  const option = page.getByRole('listbox', {name: 'Упомянуть коллегу или команду'}).getByRole('option', {name:teamName + ' Команда'});
  const post = page.getByRole('button',{name:'Отправить',exact:true});
  await expect(option).toHaveAttribute('aria-selected','true');
  await captureScreen(page,'team-mentions','picker',undefined,async () => {
    const choice = (await option.boundingBox())!;
    expect((await post.boundingBox())!.y).toBeGreaterThan(choice.y + choice.height);
  });
  await body.press('Enter');
  await expect(body).toContainText('Согласовать с @' + teamName);
  await expect(body).toBeFocused();
  await post.click();
  const rendered = page.getByRole('link',{name:'@' + teamName,exact:true});
  await expect(rendered).toBeVisible();
  await expect(rendered).toHaveAttribute('href','/teams/' + team.id);
  await captureScreen(page,'team-mentions','saved');
  await rendered.click();
  await expect(page.getByRole('heading',{name:teamName,exact:true})).toBeVisible();
});
