import type {Issue, IssueComment, Project, User} from '../packages/shared/src';
import {expect, projectKey, signIn, test} from './fixtures';
import {captureScreen} from './screen-audit';

test('comment controls keep a private quick reply draft and let a keyboard user sort, pin and react', async ({page,baseURL,administrator}) => {
  const headers = await signIn(page.request,administrator,baseURL!);
  const profile = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  const projectResponse = await page.request.post('/api/projects',{headers,data:{key:projectKey('KOM'),name:'Склад «Южный»'}});
  expect(projectResponse.status(),await projectResponse.text()).toBe(201);
  const project = await projectResponse.json() as Project;
  const issueResponse = await page.request.post('/api/projects/'+project.id+'/issues',{headers,data:{
    title:'Согласовать график приёмки фур',description:'Подтвердить окно приёмки на складе и сверить номера накладных.',
  }});
  expect(issueResponse.status(),await issueResponse.text()).toBe(201);
  const issue = await issueResponse.json() as Issue;
  const commentsPath = '/api/issues/'+issue.key+'/comments';
  async function comment(body:string,visibility?:unknown) {
    const posted = await page.request.post(commentsPath,{headers,data:{body,visibility}});
    expect(posted.status(),await posted.text()).toBe(201);
    return await posted.json() as IssueComment;
  }
  const first = await comment('Накладные сверены, водители получили номера ворот.');
  const second = await comment('Окно приёмки подтверждено на 11:30.');
  const restricted = await comment('Для руководителей смены: подготовьте две запасные площадки.',{type:'role',id:'admin'});
  await page.goto('/browse/'+issue.key);
  const activity = page.getByRole('region',{name:'Активность'});
  const comments = activity.getByRole('button',{name:'Комментарии',exact:true});
  await comments.click();
  const shortcut = activity.getByRole('button',{name:'Нужна помощь?',exact:true});
  await shortcut.focus();
  await page.keyboard.press('Enter');
  const editor = activity.getByRole('textbox',{name:'Добавить комментарий',exact:true});
  await expect(editor).toHaveText('Нужна помощь?');
  await expect(editor).toBeFocused();
  const audience = activity.getByRole('combobox',{name:'Видимость комментария'});
  await audience.selectOption({label:'Внутренняя заметка'});
  const withinPanel = async () => {
    await expect.poll(() => activity.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await activity.scrollIntoViewIfNeeded();
  };
  await captureScreen(page,'comments','composer',['light','dark'],withinPanel);
  await page.reload();
  await comments.click();
  await activity.getByRole('button',{name:'Восстановить',exact:true}).click();
  await expect(audience.locator('option:checked')).toHaveText('Внутренняя заметка');
  await expect(editor).toHaveText('Нужна помощь?');
  await activity.getByRole('button',{name:'Отправить',exact:true}).click();
  const entries = activity.getByRole('article');
  await expect(entries.first()).toContainText('Нужна помощь?');
  await expect(entries.first()).toContainText('Внутренняя заметка');
  await expect(activity.locator('#comment-'+restricted.id)).toContainText('Роль: Администратор');

  const sort = activity.getByRole('combobox',{name:'Порядок комментариев'});
  await sort.focus();
  await sort.press('End');
  await sort.press('Enter');
  await expect(sort).toHaveValue('oldest');
  await expect(entries.first()).toContainText(first.body);
  const pinned = activity.locator('#comment-'+second.id);
  await pinned.getByRole('button',{name:'Закрепить комментарий',exact:true}).click();
  await expect(entries.first()).toContainText(second.body);
  await expect(pinned).toContainText('Закреплён');
  await activity.getByRole('button',{name:'Всё',exact:true}).click();
  await expect(sort).toHaveValue('oldest');
  await expect(activity.locator('.issue-comment').first()).toContainText(first.body);
  await comments.click();
  await expect(entries.first()).toContainText(second.body);
  await sort.selectOption('newest');
  await expect(entries.first()).toContainText(second.body);
  await expect(entries.nth(1)).toContainText('Нужна помощь?');

  const add = pinned.getByRole('button',{name:'Добавить реакцию',exact:true});
  await add.focus();
  await page.keyboard.press('Enter');
  const choices = pinned.getByRole('group',{name:'Выберите реакцию'});
  const likes = choices.getByRole('button',{name:'Нравится',exact:true});
  await expect(likes).toBeFocused();
  const commentText = pinned.getByText(second.body,{exact:true});
  await expect.poll(async () => {
    const [text,picker] = await Promise.all([commentText.boundingBox(),choices.boundingBox()]);
    return !!text && !!picker && picker.y >= text.y + text.height;
  }).toBe(true);
  await likes.press('Escape');
  await expect(choices).toHaveCount(0);
  await expect(add).toBeFocused();
  await add.press('Enter');
  await captureScreen(page,'comments','activity',['light','dark'],withinPanel);
  await likes.press('Enter');
  const reaction = pinned.getByRole('button',{name:'Нравится: 1',exact:true});
  await expect(reaction).toHaveAttribute('aria-pressed','true');
  await expect(add).toBeFocused();
  await reaction.press('Enter');
  await expect(reaction).toHaveCount(0);
  await expect(add).toBeFocused();
  await add.press('Enter');
  await choices.getByRole('button',{name:'Все эмодзи',exact:true}).click();
  const emojiSearch = pinned.getByRole('searchbox',{name:'Поиск эмодзи'});
  await expect(emojiSearch).toBeFocused();
  await emojiSearch.fill('сердце');
  const matches = pinned.getByRole('group',{name:'Эмодзи',exact:true});
  await expect(matches.getByRole('button').first()).toBeVisible();
  await captureScreen(page,'comments','emoji-picker',['light','dark'],withinPanel);
  await emojiSearch.fill('ракета');
  await expect(matches.getByRole('button')).toHaveCount(1);
  await emojiSearch.press('Enter');
  await expect(pinned.getByRole('button',{name:'Эмодзи 🚀: 1',exact:true})).toHaveAttribute('aria-pressed','true');
  await expect(add).toBeFocused();
  await pinned.getByRole('button',{name:'Открепить комментарий',exact:true}).click();
  await expect(entries.first()).toContainText('Нужна помощь?');

  const scoped = activity.locator('#comment-'+restricted.id);
  await scoped.getByRole('button',{name:'Изменить',exact:true}).click();
  await scoped.getByRole('combobox',{name:'Видимость комментария'}).selectOption('public');
  await scoped.getByRole('button',{name:'Сохранить',exact:true}).click();
  await expect(scoped).not.toContainText('Роль: Администратор');
  await expect(scoped.getByRole('button',{name:'Изменить',exact:true})).toBeFocused();
  await activity.getByRole('button',{name:'История',exact:true}).click();
  await expect(activity.getByText('Изменено поле «Видимость комментария»')).toBeVisible();

  const current = await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'en',theme:'system'}});
  expect(current.status(),await current.text()).toBe(200);
  await page.reload();
  await page.getByRole('region',{name:'Activity'}).getByRole('button',{name:'Comments',exact:true}).click();
  await expect(page.getByRole('combobox',{name:'Comment order'})).toHaveValue('newest');
  await expect(page.getByRole('region',{name:'Activity'}).getByText('Internal note',{exact:true})).toBeVisible();
});

test('signing out removes both compose and edit comment drafts for the active account',async ({page,baseURL,administrator})=>{
  const headers=await signIn(page.request,administrator,baseURL!);
  const profile=await page.request.patch('/api/profile',{headers,data:{name:administrator.name,language:'ru',theme:'system'}});
  expect(profile.status(),await profile.text()).toBe(200);
  const account=await profile.json() as User;
  const project=await page.request.post('/api/projects',{headers,data:{key:projectKey('DRAFT'),name:'Склад черновиков'}});
  expect(project.status(),await project.text()).toBe(201);
  const {id}=await project.json() as Project;
  const created=await page.request.post('/api/projects/'+id+'/issues',{headers,data:{title:'Подготовить накладную'}});
  expect(created.status(),await created.text()).toBe(201);
  const issue=await created.json() as Issue;
  const posted=await page.request.post('/api/issues/'+issue.key+'/comments',{headers,data:{body:'Накладные готовы'}});
  expect(posted.status(),await posted.text()).toBe(201);
  const comment=await posted.json() as IssueComment;
  await page.goto('/browse/'+issue.key);
  const activity=page.getByRole('region',{name:'Активность'});
  await activity.getByRole('button',{name:'Комментарии',exact:true}).click();
  await activity.getByRole('button',{name:'Добавьте комментарий…',exact:true}).click();
  const editor=activity.getByRole('textbox',{name:'Добавить комментарий',exact:true});
  await editor.fill('Приватный черновик ответа');
  const edit=activity.locator('#comment-'+comment.id);
  await edit.getByRole('button',{name:'Изменить',exact:true}).click();
  await edit.getByRole('textbox').fill('Приватный черновик правки');
  const composeKey='taskcup.draft.v1:'+account.id+':'+issue.key+':comment';
  const editKey=composeKey+'%3A'+comment.id;
  const drafts=()=>page.evaluate(keys=>keys.map(key=>localStorage.getItem(key)),[composeKey,editKey]);
  const unrelatedKeys=['taskcup.draft.v1:'+account.id+':'+issue.key+':description','taskcup.draft.v1:another-account:'+issue.key+':comment'];
  await page.evaluate(keys=>{for (const key of keys) localStorage.setItem(key,'Чужой черновик');},unrelatedKeys);
  await expect.poll(drafts).toEqual([
    expect.stringContaining('Приватный черновик ответа'),expect.stringContaining('Приватный черновик правки'),
  ]);
  const secondary=await page.context().newPage();
  await secondary.goto('/browse/'+issue.key);
  const secondaryActivity=secondary.getByRole('region',{name:'Активность'});
  await secondaryActivity.getByRole('button',{name:'Комментарии',exact:true}).click();
  await secondaryActivity.getByRole('button',{name:'Восстановить',exact:true}).click();
  await expect(secondaryActivity.getByRole('textbox',{name:'Добавить комментарий',exact:true}))
    .toHaveText('Приватный черновик ответа');
  await page.locator('.user-menu summary').click();
  await page.getByRole('button',{name:'Выйти',exact:true}).click();
  await expect(page).toHaveURL(/\/login/);
  await secondary.evaluate(()=>window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await secondary.close();
  await expect.poll(drafts).toEqual([null,null]);
  expect(await page.evaluate(keys=>keys.map(key=>localStorage.getItem(key)),unrelatedKeys))
    .toEqual(['Чужой черновик','Чужой черновик']);
});
