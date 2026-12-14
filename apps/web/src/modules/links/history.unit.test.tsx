import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import '../../registry';
import { Language, type Locale } from '../../i18n';
import { useExtraHistoryValue } from '../issue-extras/values';

function Value({field, raw}: {field: string; raw: unknown}) {
  return <>{useExtraHistoryValue()(field, raw)}</>;
}

const show = (locale: Locale, raw: unknown, field = 'externalLink') =>
  renderToStaticMarkup(<Language value={locale}><Value field={field} raw={raw} /></Language>);

it('names the link and the translated action in issue history', () => {
  expect(show('ru', {operation: 'created', title: 'Схема проезда к складу «Север»'})).toBe('Добавлена «Схема проезда к складу «Север»»');
  expect(show('ru', {operation: 'updated', title: 'Схема проезда, зимний вариант'})).toBe('Изменена «Схема проезда, зимний вариант»');
  expect(show('ru', {operation: 'deleted', title: 'Путевой лист'})).toBe('Удалена «Путевой лист»');
  expect(show('en', {operation: 'created', title: 'Route map'})).toBe('Added “Route map”');
  expect(show('en', {operation: 'deleted', title: 'Route map'}, 'remoteLink')).toBe('Removed “Route map”');
  expect(show('ru', 'created')).toBe('Добавлена');
  expect(show('en', 'deleted')).toBe('Removed');
});
