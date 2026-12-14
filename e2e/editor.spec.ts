import {saveEvidenceScreenshot} from './screenshots';
import type { Locator, Page } from '@playwright/test';
import { expect, test, projectKey, signIn } from './fixtures';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import type { Issue, Project } from '../packages/shared/src';
import { draftKey } from '../apps/web/src/ui/editor/drafts';

function crc32(bytes: Buffer) {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}
function png(width: number, height: number) {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) rows.set([20 + (x * 200) / width, 110, 90 + (y * 150) / height], y * (width * 3 + 1) + 1 + x * 3);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

async function shoot(page: Page, name: string, prepare?: () => Promise<void>, target?: Locator) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      if (target) await target.evaluate((element) => element.scrollIntoView({block: 'center'}));
      if (prepare) await prepare();
      await expect.poll(() => page.evaluate(() => ({
        fits: document.documentElement.scrollWidth <= window.innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({fits: true, theme});
      await saveEvidenceScreenshot(page, join('web-screens', name + '-' + width + '-' + theme + '.png'), {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 960});
  await page.emulateMedia({colorScheme: 'light'});
}

async function typeIn(editor: Locator, text: string) {
  await editor.pressSequentially(text, {delay: 8});
}

test('rich text: shortcuts, slash menu, table, code, panel, checklist, mention, image and drafts', async ({page, baseURL, administrator}) => {
  test.setTimeout(240_000);
  const headers = await signIn(page.request, administrator, baseURL!);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const project = await (await page.request.post('/api/projects', {headers, data: {key: projectKey('ED'), name: 'Редактор склада', description: 'Проверка визуального редактора'}})).json() as Project;
  await page.goto('/projects/' + project.id + '/issues');

  await page.getByRole('button', {name: 'Создать задачу', exact: true}).first().click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Заголовок', {exact: true}).fill('Приёмка паллет на складе «Восток»');
  const description = dialog.getByRole('textbox', {name: 'Описание', exact: true});
  await description.click();
  await shoot(page, 'editor-create-empty');

  await test.step('Markdown shortcuts and slash menu build the description', async () => {
    await typeIn(description, '## План приёмки');
    await page.keyboard.press('Enter');
    await typeIn(description, '**Важно:** сверить пломбы и `акт ТОРГ-12` ');
    await page.keyboard.press('Enter');
    await typeIn(description, '[] Проверить пломбы');
    await page.keyboard.press('Enter');
    await typeIn(description, 'Пересчитать места');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await typeIn(description, '/панель');
    const menu = page.getByRole('listbox', {name: 'Элементы для вставки'});
    await expect(menu.getByRole('option').first()).toContainText('Панель «Информация»');
    await shoot(page, 'editor-slash-menu', async () => {
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      for (let index = 0; index < 7; index++) await page.keyboard.press('Backspace');
      await typeIn(description, '/панель');
      await expect(menu).toBeVisible();
    });
    await page.keyboard.press('Enter');
    await typeIn(description, 'Хрупкий груз — только вручную');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await typeIn(description, '``` ');
    await dialog.getByRole('combobox', {name: 'Язык'}).selectOption('typescript');
    await description.locator('pre code').click();
    await typeIn(description, 'const склад = "Восток";');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await typeIn(description, '/табл');
    await expect(menu.getByRole('option', {selected: true})).toContainText('Таблица');
    await page.keyboard.press('Enter');
    await typeIn(description, 'Зона');
    await page.keyboard.press('Tab');
    await typeIn(description, 'Ответственный');
    await expect(dialog.getByRole('toolbar', {name: 'Таблица'})).toBeVisible();
    await shoot(page, 'editor-table-context');
  });

  const [created] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/issues') && response.request().method() === 'POST'),
    dialog.getByRole('button', {name: 'Создать задачу', exact: true}).click(),
  ]);
  expect(created.status()).toBe(201);
  const issue = await created.json() as Issue;
  await expect(page).toHaveURL(new RegExp('/browse/' + issue.key + '$'));
  const view = page.locator('.issue-description .rt-view');

  await test.step('the card renders the stored document', async () => {
    await expect(view.getByRole('heading', {name: 'План приёмки', level: 2})).toBeVisible();
    await expect(view.locator('strong')).toHaveText('Важно:');
    await expect(view.locator('code.rt-inline-code')).toHaveText('акт ТОРГ-12');
    await expect(view.getByRole('region', {name: 'Панель «Информация»'})).toContainText('Хрупкий груз');
    await expect(view.locator('.rt-code figcaption')).toContainText('typescript');
    await expect(view.locator('.rt-code .hljs-keyword').first()).toHaveText('const');
    await expect(view.getByRole('region', {name: 'Таблица, прокручивается по горизонтали'}).locator('th').first()).toHaveText('Зона');
    expect(issue.descriptionDocument.content.map((node) => node.type)).toEqual(['heading', 'paragraph', 'taskList', 'panel', 'codeBlock', 'table']);
    await shoot(page, 'view-description', undefined, view);
  });

  await test.step('checklist items toggle from the card', async () => {
    const box = view.getByRole('checkbox', {name: 'Отметить пункт «Проверить пломбы»'});
    const [toggled] = await Promise.all([
      page.waitForResponse((response) => response.url().includes('/checklist/') && response.request().method() === 'PUT'),
      box.check(),
    ]);
    expect(toggled.status()).toBe(200);
    await page.reload();
    await expect(page.locator('.issue-description .rt-view').getByRole('checkbox', {name: 'Отметить пункт «Проверить пломбы»'})).toBeChecked();
  });

  await test.step('an image is uploaded as an attachment and embedded', async () => {
    await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
    const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
    await editor.press('Control+End');
    const upload = page.waitForResponse((response) => response.url().endsWith('/attachments') && response.request().method() === 'POST');
    await page.locator('.issue-description .rt-editor input[type=file]').setInputFiles({name: 'схема-зоны.png', mimeType: 'image/png', buffer: png(320, 180)});
    expect((await upload).status()).toBe(201);
    await expect(editor.locator('img')).toBeVisible();
    await editor.locator('img').click();
    await page.getByRole('button', {name: 'Ширина 50 %'}).click();
    await shoot(page, 'editor-image-selected', undefined, editor.locator('img'));
    await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
    const image = page.locator('.issue-description .rt-view img');
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute('src', new RegExp('^/api/issues/' + issue.key + '/attachments/[0-9a-f-]{36}$'));
    await expect.poll(() => image.evaluate((element) => (element as HTMLImageElement).naturalWidth)).toBe(320);
  });

  await test.step('status, emoji, date, link and checklist templates from the slash menu', async () => {
    await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
    const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
    await editor.press('Control+End');
    await page.keyboard.press('Enter');
    await typeIn(editor, 'Статус: ');
    const slash = async (query: string) => {
      await typeIn(editor, '/' + query);
      await expect(page.getByRole('listbox', {name: 'Элементы для вставки'}).getByRole('option', {selected: true})).toBeVisible();
      await page.keyboard.press('Enter');
    };
    const status = page.getByRole('dialog', {name: 'Статус'});
    await slash('статус');
    await shoot(page, 'editor-status-popover', async () => {
      await status.press('Escape');
      await editor.click();
      await editor.press('Control+End');
      await slash('статус');
      await expect(status).toBeVisible();
    }, editor);
    await status.getByLabel('Текст статуса').fill('В работе');
    await status.getByRole('radio', {name: 'Синий'}).check();
    await status.getByRole('button', {name: 'Готово'}).click();
    await expect(editor).toBeFocused();
    const emoji = page.getByRole('dialog', {name: 'Эмодзи'});
    await slash('эмодзи');
    await shoot(page, 'editor-emoji-picker', async () => {
      await emoji.press('Escape');
      await editor.press('Control+End');
      await slash('эмодзи');
      await expect(emoji).toBeVisible();
    }, editor);
    await emoji.getByLabel('Поиск эмодзи').fill('ракета');
    await emoji.getByRole('button', {name: ':rocket:'}).click();
    await typeIn(editor, ' срок ');
    await slash('дата');
    const date = page.getByRole('dialog', {name: 'Дата'});
    await date.getByLabel('Дата').fill('14.12.2026');
    await date.getByRole('button', {name: 'Готово'}).click();
    await expect(editor).toBeFocused();
    await editor.press('Control+End');
    await typeIn(editor, ' ');
    await editor.press('Control+k');
    const link = page.getByRole('dialog', {name: 'Ссылка'});
    await link.getByLabel('Адрес ссылки').fill('javascript:alert(1)');
    await link.getByRole('button', {name: 'Вставить'}).click();
    await expect(link.getByRole('alert')).toHaveText('Укажите адрес, начинающийся с http://, https:// или mailto:');
    await link.getByLabel('Адрес ссылки').fill('wiki.example.com/регламент');
    await link.getByLabel('Текст для отображения').fill('регламент склада');
    await link.getByRole('button', {name: 'Вставить'}).click();
    await expect(editor).toBeFocused();
    await page.keyboard.press('Enter');
    const templates = page.getByRole('dialog', {name: 'Чеклист из шаблона'});
    await slash('шаблон');
    await expect(templates).toContainText('В проекте ещё нет шаблонов чеклистов');
    await shoot(page, 'editor-templates-empty', async () => {
      await page.keyboard.press('Escape');
      await expect(templates).toBeHidden();
      await editor.press('Control+End');
      await slash('шаблон');
      await expect(templates).toBeVisible();
    }, editor);
    await page.keyboard.press('Escape');
    await expect(templates).toBeHidden();
    await page.getByRole('button', {name: 'Сохранить', exact: true}).click();
    const view = page.locator('.issue-description .rt-view');
    const badge = view.locator('.rt-status[data-color=blue]');
    await expect(badge).toHaveText('В работе');
    await expect(badge).toHaveAttribute('data-palette', 'taskcup');
    await expect(badge).toHaveCSS('background-color', 'rgb(228, 240, 248)');
    await page.emulateMedia({colorScheme: 'dark'});
    await expect(badge).toHaveCSS('background-color', 'rgb(39, 63, 81)');
    await page.emulateMedia({colorScheme: 'light'});
    await expect(view.locator('.rt-emoji')).toHaveText('🚀');
    await expect(view.locator('time.rt-date')).toHaveAttribute('datetime', '2026-12-14');
    await expect(view.getByRole('link', {name: 'регламент склада'})).toHaveAttribute('href', 'https://wiki.example.com/%D1%80%D0%B5%D0%B3%D0%BB%D0%B0%D0%BC%D0%B5%D0%BD%D1%82');
    await expect(view.getByRole('link', {name: 'регламент склада'})).toHaveAttribute('rel', 'noopener noreferrer nofollow');
    await shoot(page, 'view-inline-elements', undefined, view.locator('.rt-status'));
  });

  await test.step('a comment mentions a teammate', async () => {
    await page.getByRole('button', {name: 'Добавьте комментарий…'}).click();
    const comment = page.getByRole('textbox', {name: 'Добавить комментарий', exact: true});
    const lookup = administrator.name.split(' ').at(-1)!;
    await typeIn(comment, 'Проверено, @' + lookup);
    const people = page.getByRole('listbox', {name: 'Упомянуть коллегу или команду'});
    await expect(people.getByRole('option', {name: administrator.name, exact: true})).toBeVisible();
    await shoot(page, 'editor-mention', async () => {
      await comment.evaluate((element) => element.scrollIntoView({block: 'center'}));
      await page.keyboard.press('Escape');
      await expect(people).toBeHidden();
      for (let index = 0; index < lookup.length + 1; index++) await page.keyboard.press('Backspace');
      await typeIn(comment, '@' + lookup);
      await expect(people).toBeVisible();
    });
    await page.keyboard.press('Enter');
    await typeIn(comment, 'передаю смене.');
    await page.getByRole('button', {name: 'Отправить', exact: true}).click();
    await expect(page.locator('.issue-activity-list .rt-view').first()).toContainText('Проверено, @' + administrator.name + ' передаю смене.');
  });

  await test.step('an unsaved comment draft survives a reload and asks before discarding', async () => {
    await page.getByRole('button', {name: 'Добавьте комментарий…'}).click();
    const comment = page.getByRole('textbox', {name: 'Добавить комментарий', exact: true});
    const text = 'Черновик: вторая смена принимает 14 паллет';
    const key = draftKey({user: issue.authorId, scope: issue.key, field: 'comment'});
    await typeIn(comment, text);
    await expect.poll(() => page.evaluate(storageKey => localStorage.getItem(storageKey), key)).toContain(text);
    await page.reload();
    const banner = page.getByText(/Есть несохранённый черновик от/);
    await expect(banner).toBeVisible();
    await shoot(page, 'editor-draft-banner', undefined, banner);
    await page.getByRole('button', {name: 'Восстановить', exact: true}).click();
    const restored = page.getByRole('textbox', {name: 'Добавить комментарий', exact: true});
    await expect(restored).toContainText(text);
    await restored.click();
    await page.keyboard.press('Escape');
    const confirm = page.getByRole('alertdialog', {name: 'Отменить изменения?'});
    await expect(confirm).toBeVisible();
    await shoot(page, 'editor-discard-confirm', undefined, confirm);
    await page.getByRole('button', {name: 'Отменить изменения', exact: true}).click();
    await page.reload();
    await expect(page.getByRole('button', {name: 'Добавьте комментарий…'})).toBeVisible();
    await expect(page.getByText(/Есть несохранённый черновик/)).toHaveCount(0);
  });

  expect(errors).toEqual([]);
});
