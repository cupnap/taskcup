import type {Page} from '@playwright/test';

export const projectNav = (page: Page) => page.locator('.project-tabs');

export async function openMoreSections(page: Page) {
  const toggle = projectNav(page).locator('.project-sections-toggle');
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
}

export async function openProjectSection(page: Page, name: string) {
  await openMoreSections(page);
  await projectNav(page).getByRole('link', {name, exact: true}).click();
}
