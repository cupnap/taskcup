import type {AppLocale} from '../localization/schemas';
import {formatIcuMessage} from '../localization/icu';
import {commonDiagnostic} from './diagnostics-locales';

const messages = {
  tooLong: ['Слишком длинный запрос', 'Query is too long'],
  tokens: ['Слишком много элементов запроса', 'Too many tokens in the query'],
  escape: ['Неизвестная escape-последовательность', 'Unknown escape sequence'],
  character: ['Недопустимый символ', 'Invalid character'],
  closingQuote: ['Ожидается закрывающая кавычка', 'Expected a closing quote'],
  expected: ['Ожидается {value}', 'Expected {value}'],
  value: ['Ожидается значение', 'Expected a value'],
  field: ['Ожидается имя поля', 'Expected a field name'],
  operator: ['Ожидается оператор', 'Expected an operator'],
  list: ['Ожидается список или функция', 'Expected a list or function'],
  conditions: ['Слишком много условий', 'Too many conditions'],
  historyLimit: ['Слишком много условий WAS или CHANGED', 'Too many WAS or CHANGED conditions'],
  listLimit: ['Слишком много значений в IN', 'Too many values in IN'],
  depth: ['Слишком глубокая вложенность', 'Query nesting is too deep'],
  sortLimit: ['Слишком много полей сортировки', 'Too many sort fields'],
  trailing: ['Лишний элемент запроса', 'Unexpected token'],
  unknownField: ['Неизвестное поле {value}', 'Unknown field {value}'],
  fieldConfiguration: ['Некорректное описание поля {value}', 'Invalid field definition for {value}'],
  dateArguments: ['Неверное число аргументов функции даты', 'Invalid number of date function arguments'],
  dateFunction: ['Ожидается функция даты', 'Expected a date function'],
  invalidDate: ['Некорректная дата', 'Invalid date'],
  dateUnit: ['Некорректное смещение даты', 'Invalid date offset'],
  noHistory: ['У поля нет истории изменений', 'This field has no change history'],
  historyValue: ['Ожидается значение истории', 'Expected a history value'],
  changedStatus: ['FROM и TO доступны для истории статусов', 'FROM and TO are available for status history'],
  historyFunction: ['Неподходящая функция истории', 'Unsupported history function'],
  sprintUnavailable: ['Функция спринтов пока недоступна', 'Sprint lookup is currently unavailable'],
  string: ['Ожидается строка', 'Expected a string'],
  fullText: [
    'Полнотекстовый оператор требует текстовое поле и строку',
    'Full-text operators require a text field and a string',
  ],
  textOperator: ['Для поиска используйте оператор ~', 'Use the ~ operator for text search'],
  setFunction: [
    'Функция ожидается в IN или NOT IN без аргументов',
    'Use this function without arguments in IN or NOT IN',
  ],
  setFunctionOperator: ['Используйте {value} с IN или NOT IN', 'Use {value} with IN or NOT IN'],
  functionAtMostOneUser: [
    '{value} принимает не больше одного пользователя',
    '{value} accepts at most one user',
  ],
  fieldFunction: ['Неподходящая функция для поля', 'Unsupported function for this field'],
  unknownFunction: ['Неизвестная функция или неверные аргументы', 'Unknown function or invalid arguments'],
  unknownValue: ['Неизвестное значение {value}', 'Unknown value {value}'],
  integer: ['Ожидается целое число', 'Expected an integer'],
  number: ['Ожидается конечное число', 'Expected a finite number'],
  fieldOperator: ['Неподходящий оператор для поля', 'Unsupported operator for this field'],
  labelsOperator: ['Неподходящий оператор для меток', 'Unsupported operator for labels'],
  unindexedPropertySort: ['Для сортировки по свойству задачи требуется индекс пути', 'Sorting by an issue property requires an index for that path'],
  unindexedPropertyText: ['Для полнотекстового поиска по свойству задачи требуется индекс пути', 'Full-text search on an issue property requires an index for that path'],
  unsortable: ['Поле не поддерживает сортировку', 'This field cannot be sorted'],
  timeout: ['Запрос превысил лимит времени. Уточните условия поиска.', 'Query timed out. Narrow the search.'],
  exportLimit: [
    'Лимит экспорта — {value} строк. Уточните условия поиска.',
    'The export limit is {value} rows. Narrow the search.',
  ],
  busy: [
    'Слишком много одновременных поисковых запросов. Повторите позже.',
    'Too many concurrent searches. Try again shortly.',
  ],
} as const;

export type TqlReason = keyof typeof messages;
export const tqlReasons = Object.freeze(Object.keys(messages) as TqlReason[]);
export function isTqlReason(reason: unknown): reason is TqlReason {
  return typeof reason === 'string' && Object.hasOwn(messages, reason);
}
const sourceMessageIndex = new Map<AppLocale, 0>([['ru', 0]]);

export function tqlMessage(reason: TqlReason, locale: AppLocale, value = '', pattern?: string): string {
  if (pattern) {
    try { return formatIcuMessage(pattern, locale, {value}); }
    catch { /* Fall back when a pack expects unavailable arguments. */ }
  }
  const text = commonDiagnostic(reason, locale) ?? messages[reason][sourceMessageIndex.get(locale) ?? 1];
  return text.replace('{value}', () => value);
}
