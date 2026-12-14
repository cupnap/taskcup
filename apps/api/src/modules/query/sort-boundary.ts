import {z} from 'zod';

export type SortBoundaryType = 'number' | 'date' | 'timestamp' | 'text' | 'array' | 'positions' | 'integer';

const decimal = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]\d+)?$/;
const integer = /^(?:0|[1-9]\d*)$/;
const date = z.string().date();
const timestamp = /^(\d{4,5})-(\d{2}-\d{2}) (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,6})?[+-](?:0\d|1[0-5])(?::[0-5]\d(?::[0-5]\d)?)?( BC)?$/;
const textArray = /^\{(?:(?:"(?:[^"\\]|\\[\s\S])*"|[^\s"{},\\]+)(?:,(?:"(?:[^"\\]|\\[\s\S])*"|[^\s"{},\\]+))*)?\}$/;

function isInteger(value: string) {
  return integer.test(value) && Number(value) <= 2147483647;
}

// Old signed cursors carry PostgreSQL's text representation, without type tags.
// Check the emitted form of each key before using it as a comparison parameter.
function acceptsLegacyValue(value: string, type: SortBoundaryType) {
  switch (type) {
    case 'text': return true;
    case 'number': {
      if (!decimal.test(value)) return false;
      const number = Number(value);
      return Number.isFinite(number) && (number !== 0 || !/[1-9]/.test(value.split('e', 1)[0]!));
    }
    case 'date': return !value.startsWith('0000') && date.safeParse(value).success;
    case 'timestamp': {
      const match = timestamp.exec(value);
      if (!match) return false;
      const year = Number(match[1]);
      // Move into a four-digit year with the same leap-year rules.
      const calendarYear = 2000 + (match[3] ? 1 - year : year) % 400;
      return year > 0 && date.safeParse(calendarYear + '-' + match[2]).success;
    }
    case 'array': return textArray.test(value);
    case 'positions': {
      const body = value.slice(1, -1);
      return value.startsWith('{') && value.endsWith('}') && (!body || body.split(',').every(isInteger));
    }
    case 'integer': return isInteger(value);
  }
}

type BoundaryOrder = readonly {direction: string; nulls: string; cursorType?: SortBoundaryType}[];

export function sortBoundary(context: string, revision: string | undefined, order: BoundaryOrder) {
  const typedContext = JSON.stringify([context, 'custom sort boundary']);
  if (!order.some(key => key.cursorType)) return {context: typedContext};
  return {
    context: typedContext,
    revision: (tuple: readonly (string | null)[]) => JSON.stringify([revision, order.map((key, index) =>
      [key.direction, key.nulls, tuple[index] === null ? null : key.cursorType])]),
    acceptsLegacy: (tuple: readonly (string | null)[]) => order.every(({cursorType}, index) => {
      const value = tuple[index];
      return !cursorType || value === null || (value !== undefined && acceptsLegacyValue(value, cursorType));
    }),
  };
}
