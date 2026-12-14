import {expect, it} from 'vitest';
import {formatIcuMessage} from '@taskcup/shared';
import messages from './messages';

const text = (locale: 'ru' | 'en', checked: number, total: number) =>
  formatIcuMessage(messages['unscanned.pages'][locale === 'ru' ? 0 : 1], locale, {checked,total});

it('L5 agrees the page count of a partially checked PDF with its total in Russian and English', () => {
  expect(text('ru', 500, 501)).toBe('Проверено частично (500 из 501 страницы)');
  expect(text('ru', 1, 21)).toBe('Проверено частично (1 из 21 страницы)');
  expect(text('ru', 500, 502)).toBe('Проверено частично (500 из 502 страниц)');
  expect(text('ru', 500, 505)).toBe('Проверено частично (500 из 505 страниц)');
  expect(text('ru', 500, 511)).toBe('Проверено частично (500 из 511 страниц)');
  expect(text('en', 0, 1)).toBe('Partially checked (0 of 1 page)');
  expect(text('en', 500, 501)).toBe('Partially checked (500 of 501 pages)');
});
