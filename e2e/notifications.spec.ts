import {saveEvidenceScreenshot} from './screenshots';
import { type APIResponse, type Page } from '@playwright/test';
import type { Issue, IssueComment, NotificationPreferences, Project } from '../packages/shared/src';
import { expect, projectKey, signIn, test, uniqueEmail } from './fixtures';

async function payload<T>(response: APIResponse, status: number) {
  const text = await response.text();
  expect(response.status(), text).toBe(status);
  return JSON.parse(text) as T;
}

async function captureBell(page: Page) {
  const trigger = page.getByRole('button', {name: 'Уведомления', exact: true});
  const feed = page.getByRole('region', {name: 'Уведомления', exact: true});
  for (const width of [1440, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 844 : 960});
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({colorScheme: theme, reducedMotion: 'reduce'});
      await page.evaluate(() => document.fonts.ready);
      await expect(trigger).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await saveEvidenceScreenshot(page, 'bell-' + width + '-' + theme + '.png');
      await trigger.click();
      await expect(feed.getByText('Новый комментарий', {exact: true})).toBeVisible();
      await expect(feed).toBeInViewport();
      const bounds = await feed.boundingBox();
      expect(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width).toBeTruthy();
      await saveEvidenceScreenshot(page, 'bell-list-' + width + '-' + theme + '.png');
      await page.keyboard.press('Escape');
      await expect(trigger).toBeFocused();
      await expect(feed).toBeHidden();
    }
  }
}

test('bell updates while open in a different session, opens comments and saves notification preferences', async ({page, browser, baseURL, administrator}) => {
  const {request} = page;
  const headers = await signIn(request, administrator, baseURL!);

  const project = await payload<Project>(await request.post('/api/projects', {
    headers, data: {key: projectKey('POST'), name: 'Координация поставок'},
  }), 201);
  const projectPath = '/projects/' + project.id;
  const reader = {name: 'Соавтор Извещений', email: uniqueEmail('notifications')};
  const {url, userId} = await payload<{url: string; userId: string}>(await request.post('/api/invites', {
    headers, data: reader,
  }), 201);

  const context = await browser.newContext({baseURL});
  try {
    const password = 'Пароль-Марии-651';
    expect((await context.request.post('/api/invites/accept', {
      headers, data: {token: new URL(url).searchParams.get('token'), password},
    })).status()).toBe(204);
    expect((await context.request.post('/api/auth/login', {
      headers, data: {email: reader.email, password},
    })).status()).toBe(200);
    expect((await request.post('/api' + projectPath + '/members', {
      headers, data: {userId, role: 'member'},
    })).status()).toBe(201);
    const recipient = await context.newPage();
    const errors: string[] = [];
    recipient.on('pageerror', (error) => errors.push(error.message));
    await recipient.goto(projectPath + '/issues');
    const trigger = recipient.getByRole('button', {name: 'Уведомления', exact: true});
    const feed = recipient.getByRole('region', {name: 'Уведомления', exact: true});
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(feed.getByText('Уведомлений пока нет')).toBeVisible();

    const issue = await payload<Issue>(await request.post('/api' + projectPath + '/issues', {
      headers, data: {title: 'Принять груз для вечерней развозки', assigneeId: userId},
    }), 201);
    const commentBody = 'Накладные переданы дежурному на втором терминале.';
    const comment = await payload<IssueComment>(await request.post('/api/issues/' + issue.key + '/comments', {
      headers, data: {body: commentBody},
    }), 201);
    await expect(trigger).toHaveAccessibleDescription('Непрочитанных: 1');
    await expect(feed.getByRole('link', {name: 'Новый комментарий'})).toBeVisible();

    const protectedIssue = await payload<Issue>(await request.post('/api' + projectPath + '/issues', {
      headers, data: {title: 'Уточнить внутренние тарифы склада', assigneeId: userId},
    }), 201);
    await expect(trigger).toHaveAccessibleDescription('Непрочитанных: 2');
    await expect(feed.getByText(protectedIssue.title)).toBeVisible();
    await trigger.click();
    const {id: levelId} = await payload<{id: string}>(await request.post('/api' + projectPath + '/permission-levels', {
      headers, data: {name: 'Внутреннее согласование', principals: ['role:admin']},
    }), 201);
    expect((await request.put('/api/issues/' + protectedIssue.key + '/security', {
      headers, data: {levelId},
    })).status()).toBe(204);
    await trigger.click();
    await expect(feed.getByRole('link', {name: 'Новый комментарий'})).toBeVisible();
    await expect(feed.getByText(protectedIssue.title)).toHaveCount(0);
    await expect(trigger).toHaveAccessibleDescription('Непрочитанных: 1');
    await trigger.click();
    await captureBell(recipient);
    await payload<Issue>(await request.post('/api' + projectPath + '/issues', {
      headers, data: {title: 'Проверить пломбы на въезде', assigneeId: userId},
    }), 201);
    await expect(trigger).toHaveAccessibleDescription('Непрочитанных: 2');

    await trigger.click();
    await feed.getByRole('link', {name: 'Новый комментарий'}).click();
    await expect(recipient).toHaveURL('/browse/' + issue.key + '#comment-' + comment.id);
    await expect(recipient.locator('#comment-' + comment.id)).toContainText(commentBody);
    await expect(trigger).toHaveAccessibleDescription('Непрочитанных: 1');
    await trigger.click();
    await expect(feed.getByText(issue.title)).toBeVisible();
    await feed.getByRole('button', {name: 'Непрочитанные', exact: true}).click();
    await expect(feed.getByText(issue.title)).toHaveCount(0);
    await feed.getByRole('button', {name: 'Прочитать всё'}).click();
    await expect(feed.getByText('Непрочитанных уведомлений нет')).toBeVisible();
    await expect(trigger).toHaveAccessibleDescription('Непрочитанных: 0');

    await recipient.goto('/profile');
    const preferences = recipient.getByRole('region', {name: 'Уведомления', exact: true});
    await expect(preferences.getByRole('checkbox', {name: 'Не уведомлять о моих действиях'})).toBeChecked();
    await preferences.getByRole('checkbox', {name: 'Комментарии и реакции'}).uncheck();
    await preferences.getByRole('button', {name: 'Сохранить изменения'}).click();
    await expect(preferences.getByRole('status')).toHaveText('Изменения сохранены');
    const saved = await payload<NotificationPreferences>(await context.request.get('/api/notifications/preferences'), 200);
    expect(saved.events.commented).toBe(false);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
});
