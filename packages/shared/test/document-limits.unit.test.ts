import { describe, expect, test } from 'vitest';
import {
  checkDocument, documentByteLength, documentLimits, documentToMarkdown, requestLimits, type RichDocument,
} from '../src/modules/document/schemas';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});
const text = (value: string) => ({type: 'text', text: value});
const cell = (value: string, colspan?: number) => ({type: 'tableCell', ...(colspan ? {attrs: {colspan}} : {}), content: [p(text(value))]});
const row = (...cells: unknown[]) => ({type: 'tableRow', content: cells});
const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const inventory = doc({type: 'table', content: Array.from({length: 300}, (_, index) =>
  row(cell('Паллета ' + (index + 1)), cell('Рампа 2'), cell('Сверено')))});

describe('document root', () => {
  test.each([
    ['null content', {type: 'doc', version: 1, content: null}],
    ['missing content', {type: 'doc', version: 1}],
    ['string content', {type: 'doc', version: 1, content: 'Сверить рейс 34'}],
    ['object content', {type: 'doc', version: 1, content: {}}],
  ])('%s is rejected instead of meaning an empty document', (_name, input) => {
    expect(checkDocument(input)).toMatchObject({ok: false, problem: {code: 'DOCUMENT_INVALID', path: ['content']}});
  });
  test('an empty list is still a valid empty document', () => {
    expect(checkDocument(doc())).toEqual({ok: true, document: doc()});
  });
});

describe('document size matches the JSON request limit', () => {
  test('the 300 row inventory table is accepted and fits the request body with its envelope', () => {
    expect(bytes(inventory)).toBeGreaterThan(100 * 1024);
    expect(checkDocument(inventory).ok).toBe(true);
    expect(documentByteLength(inventory)).toBe(bytes(inventory));
    expect(bytes({title: 'Опись паллет'.repeat(20), description: inventory, descriptionVersion: 1})).toBeLessThan(requestLimits.jsonBytes);
  });
  test('a document is measured by its exact UTF-8 JSON size, not an estimate', () => {
    const marks = [{type: 'link', attrs: {href: 'https://example.test/' + 'path/'.repeat(400)}}];
    const links = (count: number) => doc(...Array.from({length: count}, (_, index) => p({type: 'text', text: 'ссылка ' + index, marks})));
    const under = links(200);
    const heavy = links(400);
    expect(bytes(under)).toBeLessThan(documentLimits.maxBytes);
    expect(checkDocument(under).ok).toBe(true);
    expect(bytes(heavy)).toBeGreaterThan(documentLimits.maxBytes);
    expect(checkDocument(heavy)).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_LARGE'}});
    expect(checkDocument(heavy, {unbounded: true}).ok).toBe(true);
  });
  test('ASCII text is not counted three times', () => {
    const ascii = doc(...Array.from({length: 4}, () => p(text('a'.repeat(4900)))));
    expect(bytes(ascii)).toBeLessThan(documentLimits.maxBytes);
    expect(checkDocument(ascii).ok).toBe(true);
  });
  test('the request body limit leaves room for a full document and the other fields', () => {
    expect(requestLimits.jsonBytes).toBeGreaterThanOrEqual(documentLimits.maxBytes + 64 * 1024);
  });
});

describe('table area', () => {
  test('a table wider than the column limit is rejected', () => {
    const wide = doc({type: 'table', content: [row(...Array.from({length: 3}, () => cell('шапка', 50)))]});
    expect(checkDocument(wide)).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_LARGE'}});
  });
  test('rows times padded width past the cell limit is rejected', () => {
    const header = row(...Array.from({length: 2}, () => cell('шапка', 50)));
    const rows = Array.from({length: 1500}, (_, index) => row(cell('строка ' + index)));
    expect(checkDocument(doc({type: 'table', content: [header, ...rows]}))).toMatchObject({ok: false, problem: {code: 'DOCUMENT_TOO_LARGE'}});
  });
  test('a table at the limits is accepted', () => {
    const columns = documentLimits.maxTableColumns;
    const rows = Math.floor(documentLimits.maxTableCells / columns);
    const header = row(...Array.from({length: columns / 10}, () => cell('шапка', 10)));
    const body = Array.from({length: rows - 1}, (_, index) => row(cell('строка ' + index)));
    expect(checkDocument(doc({type: 'table', content: [header, ...body]})).ok).toBe(true);
  });
  test('Markdown output of an unchecked oversized table does not allocate the padded rectangle', () => {
    const header = row(...Array.from({length: 2000}, () => cell('ш', 50)));
    const body = Array.from({length: 3000}, (_, index) => row(cell('строка ' + index)));
    const document = {type: 'doc', version: 1, content: [{type: 'table', content: [header, ...body]}]} as unknown as RichDocument;
    const started = performance.now();
    const markdown = documentToMarkdown(document);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(markdown.length).toBeLessThan(2_000_000);
    expect(markdown).toContain('строка 2999');
  });
});
