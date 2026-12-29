import type {Page} from '@playwright/test';

export async function chooseWidget(page: Page, name: string) {
  await page.getByRole('button', {name: 'Добавить виджет', exact: true}).click();
  await page.getByRole('dialog', {name: 'Добавить виджет', exact: true})
    .getByRole('button', {name: 'Добавить ' + name, exact: true}).click();
  return page.getByRole('dialog', {name, exact: true});
}
