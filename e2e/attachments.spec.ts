import {saveEvidenceScreenshot, screenshotBuffer} from './screenshots';
import { readFile } from 'node:fs/promises';
import type { Locator, Page } from '@playwright/test';
import { expect, projectKey, signIn, test } from './fixtures';

async function setup(page: Page, administrator: {email: string; password: string; name: string}, baseURL: string) {
  const headers = await signIn(page.request, administrator, baseURL);
  const project = await page.request.post('/api/projects', {
    headers, data: {key: projectKey('FILES'), name: 'Платформа складского учёта'},
  });
  expect(project.status(), await project.text()).toBe(201);
  const {id} = await project.json() as {id: string};
  const created = await page.request.post('/api/projects/' + id + '/issues', {
    headers, data: {title: 'Подтвердить состав документов для ночной приёмки'},
  });
  expect(created.status(), await created.text()).toBe(201);
  const {key} = await created.json() as {key: string};
  const path = '/api/issues/' + key + '/attachments';
  async function upload(name: string, mimeType: string, buffer: Buffer) {
    const result = await page.request.post(path, {headers, multipart: {file: {name, mimeType, buffer}}});
    expect(result.status(), await result.text()).toBe(201);
  }
  await page.goto('/browse/' + key);
  const attachments = page.locator('.issue-section').filter({has: page.getByRole('heading', {name: 'Вложения', exact: true})});
  return {attachments, key, upload};
}

async function capture(page: Page, target: Locator, name: string, alignTop = false) {
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: 900});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      if (alignTop) await target.evaluate(element => element.scrollIntoView({block: 'start'}));
      else await target.scrollIntoViewIfNeeded();
      await expect.poll(() => page.evaluate(() => ({
        noDocumentOverflow: document.documentElement.scrollWidth <= innerWidth,
        theme: getComputedStyle(document.documentElement).colorScheme,
      }))).toEqual({noDocumentOverflow: true, theme});
      const box = await target.boundingBox();
      expect(box).not.toBeNull();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(Math.ceil(box!.x + box!.width)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, name + '-ru-' + width + '-' + theme + '.png', {animations: 'disabled'});
    }
  }
  await page.setViewportSize({width: 1440, height: 900});
  await page.emulateMedia({colorScheme: 'light'});
}

function fixturePdf() {
  const paint = '0.08 0.32 0.75 rg 36 72 220 130 re f\n0.92 0.48 0.12 rg 36 40 160 20 re f';
  const objects = [
    '<</Type/Catalog/Pages 2 0 R>>',
    '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 240]/Contents 5 0 R>>',
    '<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 240]/Contents 5 0 R>>',
    '<</Length ' + paint.length + '>>\nstream\n' + paint + '\nendstream',
  ];
  let file = '%PDF-1.4\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(String(file.length).padStart(10, '0') + ' 00000 n \n');
    file += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  return Buffer.from(file + 'xref\n0 6\n' + offsets.join('') + 'trailer\n<</Size 6/Root 1 0 R>>\nstartxref\n' + file.length + '\n%%EOF\n');
}

test('pastes a file into the issue, sorts it and switches between list and strip', async ({page, baseURL, administrator}) => {
  const {attachments, upload} = await setup(page, administrator, baseURL!);
  await expect(attachments).toBeVisible();
  const image = await screenshotBuffer(page, {animations: 'disabled'});
  await upload('Ярлыки для отгрузки.png', 'image/png', image);
  await page.reload();
  const picker = attachments.getByRole('button', {name: 'Выбрать файлы', exact: true});
  await expect(picker).toBeVisible();
  await picker.focus();
  await picker.evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['В акте указаны три места хранения.'], 'Акт приёмки склада.txt', {type: 'text/plain'}));
    for (let i = 0; i < 2; i++)
      element.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: data}));
  });
  await expect(attachments.getByText('Акт приёмки склада.txt', {exact: true})).toHaveCount(1);
  await page.getByRole('button', {name: 'Изменить поле «Описание»'}).click();
  const editor = page.getByRole('textbox', {name: 'Описание', exact: true});
  const wasHandled = await editor.evaluate(element => {
    const data = new DataTransfer();
    data.items.add(new File(['Временные данные для описания.'], 'Черновик в редакторе.txt', {type: 'text/plain'}));
    return !element.dispatchEvent(new ClipboardEvent('paste', {bubbles: true, cancelable: true, clipboardData: data}));
  });
  expect(wasHandled).toBe(true);
  await expect(editor).toContainText('Черновик в редакторе.txt');
  await page.keyboard.press('Escape');
  const discard = page.getByRole('alertdialog', {name: 'Отменить изменения?'});
  await discard.getByRole('button', {name: 'Отменить изменения', exact: true}).click();
  await page.reload();
  await expect(attachments.getByText('Черновик в редакторе.txt', {exact: true})).toHaveCount(1);
  await attachments.getByLabel('Сортировка вложений').selectOption('name');
  await expect(attachments.getByRole('listitem').first()).toContainText('Акт приёмки склада.txt');
  const list = attachments.getByRole('button', {name: 'Список', exact: true});
  const strip = attachments.getByRole('button', {name: 'Полоса', exact: true});
  await expect(list).toHaveAttribute('aria-pressed', 'true');
  await capture(page, attachments, 'card-list');
  await strip.focus();
  await page.keyboard.press('Space');
  await expect(strip).toHaveAttribute('aria-pressed', 'true');
  const thumbnail = attachments.getByRole('img', {name: 'Ярлыки для отгрузки.png'});
  await expect.poll(() => thumbnail.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await capture(page, attachments, 'card-strip');
  await page.reload();
  await expect(strip).toHaveAttribute('aria-pressed', 'true');
});

test('previews inert text, raster, video and rendered PDF, then checks the issue ZIP directory', async ({page, baseURL, administrator}) => {
  const {attachments, key, upload} = await setup(page, administrator, baseURL!);
  const script = '<script>window.__taskcupAttachment = 1</script>';
  await upload('Пояснение.txt', 'text/plain', Buffer.from('Сверить коробки.\n' + script));
  await upload('Схема площадки.pdf', 'application/pdf', fixturePdf());
  await page.reload();
  const textButton = attachments.getByText('Пояснение.txt', {exact: true});
  await textButton.click();
  const dialog = page.getByRole('dialog', {name: 'Пояснение.txt', exact: true});
  const textFrame = dialog.locator('iframe');
  await expect(textFrame).toHaveAttribute('sandbox', '');
  await expect(textFrame.contentFrame().locator('pre')).toContainText(script);
  expect(await page.evaluate(() => Reflect.get(window, '__taskcupAttachment'))).toBeUndefined();
  await capture(page, dialog, 'text-preview');
  await page.keyboard.press('Escape');
  await expect(attachments.getByRole('button', {name: /^Пояснение\.txt(?:\s|$)/})).toBeFocused();

  const pdf = attachments.getByRole('button', {name: /^Схема площадки\.pdf(?:\s|$)/});
  await pdf.click();
  const pdfDialog = page.getByRole('dialog', {name: 'Схема площадки.pdf', exact: true});
  const pdfFrame = pdfDialog.locator('iframe');
  await expect(pdfFrame).toHaveAttribute('sandbox', 'allow-scripts');
  const pdfContent = pdfFrame.contentFrame();
  await expect(pdfContent.locator('canvas')).toBeVisible();
  await expect.poll(() => pdfContent.locator('canvas').evaluate(canvas => {
    const page = canvas as HTMLCanvasElement;
    const colors = page.getContext('2d')?.getImageData(page.width / 2, page.height / 2, 1, 1).data;
    return !!colors && colors[2]! > colors[0]! + 100 && colors[3] === 255;
  })).toBe(true);
  await expect(pdfContent.getByText('1 из 2', {exact: true})).toBeVisible();
  await pdfContent.getByRole('button', {name: 'Следующая страница'}).click();
  await expect(pdfContent.getByText('2 из 2', {exact: true})).toBeVisible();
  await capture(page, pdfDialog, 'pdf-preview');
  await pdfDialog.getByRole('button', {name: 'Закрыть', exact: true}).click();

  const raster = await screenshotBuffer(page, {animations: 'disabled'});
  await upload('Размещение поддонов.png', 'image/png', raster);
  const video = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 48;
    const context = canvas.getContext('2d')!;
    const stream = canvas.captureStream(10);
    const recording = new MediaRecorder(stream, {mimeType: 'video/webm;codecs=vp8'});
    const chunks: Blob[] = [];
    recording.ondataavailable = event => chunks.push(event.data);
    try {
      return await new Promise<number[]>((resolve, reject) => {
        recording.onerror = reject;
        recording.onstop = () => void new Blob(chunks).arrayBuffer()
          .then(bytes => resolve(Array.from(new Uint8Array(bytes))), reject);
        recording.start();
        const frame = setInterval(() => {
          context.fillStyle = '#145b49';
          context.fillRect(0, 0, canvas.width, canvas.height);
        }, 60);
        setTimeout(() => {
          clearInterval(frame);
          recording.stop();
        }, 360);
      });
    } finally {
      for (const track of stream.getTracks()) track.stop();
    }
  });
  await upload('Видео проверки ворот.webm', 'video/webm', Buffer.from(video));
  await page.reload();
  await attachments.getByRole('button', {name: /^Размещение поддонов\.png(?:\s|$)/}).click();
  const imageDialog = page.getByRole('dialog', {name: 'Размещение поддонов.png', exact: true});
  const imageFrame = imageDialog.locator('iframe');
  await expect(imageFrame).toHaveAttribute('sandbox', 'allow-scripts');
  const image = imageFrame.contentFrame().locator('img');
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await capture(page, imageDialog, 'image-preview');
  await imageDialog.getByRole('button', {name: 'Закрыть', exact: true}).click();

  await attachments.getByRole('button', {name: /^Видео проверки ворот\.webm(?:\s|$)/}).click();
  const videoDialog = page.getByRole('dialog', {name: 'Видео проверки ворот.webm', exact: true});
  const videoFrame = videoDialog.locator('iframe');
  await expect(videoFrame).toHaveAttribute('sandbox', 'allow-scripts');
  const player = videoFrame.contentFrame().locator('video');
  await expect.poll(() => player.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBe(64);
  await player.evaluate(async element => {
    const video = element as HTMLVideoElement;
    video.muted = true;
    await video.play();
  });
  await capture(page, videoDialog, 'video-preview');
  await videoDialog.getByRole('button', {name: 'Закрыть', exact: true}).click();

  await upload('manifest.txt', 'text/plain', Buffer.from('Запись каталога для проверки нормализации.'));
  await page.reload();
  const download = page.waitForEvent('download');
  await attachments.getByRole('link', {name: 'Скачать всё в ZIP'}).click();
  const zip = await download;
  expect(zip.suggestedFilename()).toMatch(new RegExp('^' + key + '.*\\.zip$'));
  const zipBytes = await readFile(await zip.path() ?? '');
  const centralFilename = zipBytes.lastIndexOf('manifest.txt');
  expect(centralFilename).toBeGreaterThan(0);
  zipBytes.write('../audit.txt', centralFilename);
  await upload('Пакет приёмки.zip', 'application/zip', zipBytes);
  await page.reload();
  await attachments.getByRole('button', {name: /^Пакет приёмки\.zip(?:\s|$)/}).click();
  const archive = page.getByRole('dialog', {name: 'Пакет приёмки.zip', exact: true});
  await expect(archive.getByText('Пояснение.txt', {exact: true})).toBeVisible();
  await expect(archive.getByText('Схема площадки.pdf', {exact: true})).toBeVisible();
  await expect(archive.getByText('Небезопасная запись', {exact: true})).toBeVisible();
  await capture(page, archive, 'archive-preview');
});

test('opens attachment administration from the sidebar and saves the current policy', async ({page, baseURL, administrator}) => {
  const headers = await signIn(page.request, administrator, baseURL!);
  await page.goto('/admin/attachments');
  const title = page.getByRole('heading', {name: 'Вложения', exact: true});
  await expect(title).toBeVisible();
  await expect(page.getByRole('link', {name: 'Вложения', exact: true})).toBeVisible();
  const enabled = page.getByRole('checkbox', {name: 'Разрешить добавление вложений'});
  const limit = page.getByRole('spinbutton', {name: 'Максимальный размер файла, байт'});
  await expect(enabled).toBeChecked();
  await expect(limit).not.toHaveValue('');
  await page.getByRole('button', {name: 'Сохранить настройки', exact: true}).click();
  await expect(page.getByRole('status').filter({hasText: 'Настройки вложений сохранены'})).toBeVisible();
  await expect(page.getByLabel('Хранилище для новых вложений')).toHaveValue('local');
  await capture(page, title, 'admin');
  const maintenance = page.getByRole('heading', {name: 'Обслуживание хранилища', exact: true});
  await expect(maintenance).toBeVisible();
  await expect(page.getByText('Файлы на старых ключах', {exact: true})).toBeVisible();
  await expect(page.getByRole('heading', {name: 'Очередь S3', exact: true})).toBeVisible();
  await capture(page, maintenance, 'maintenance', true);
  await page.getByLabel('Хранилище для новых вложений').selectOption('s3');
  await expect(page.getByLabel('Адрес сервиса S3')).toBeVisible();
  await expect(page.getByLabel('Секретный ключ')).toHaveAttribute('type', 'password');
  await capture(page, page.getByRole('heading', {name: 'Хранилище файлов', exact: true}), 'admin-s3', true);

  expect((await page.request.patch('/api/profile', {
    headers, data: {name: administrator.name, language: 'en', theme: 'system'},
  })).status()).toBe(200);
  await page.reload();
  await expect(page.getByRole('heading', {name: 'Attachments', exact: true})).toBeVisible();
  await expect(page.getByRole('checkbox', {name: 'Allow uploads'})).toBeChecked();
  await expect(page.getByRole('heading', {name: 'Storage maintenance'})).toBeVisible();
});
