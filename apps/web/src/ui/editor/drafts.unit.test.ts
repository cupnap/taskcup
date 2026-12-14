// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { documentLimits, type RichDocument } from '@taskcup/shared';
import { clearDraft, draftKey, readDraft, writeDraft } from './drafts';

const doc: RichDocument = {type: 'doc', version: 1, content: [
  {type: 'paragraph', content: [{type: 'text', text: 'Черновик: сверить пломбы на 14 паллетах до 18:00', marks: [{type: 'strong'}]}]},
]};
const maya = draftKey({user: 'maya', scope: 'DOST-4', field: 'description'});

describe('local drafts', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('keys drafts by user, issue and field', () => {
    const keys = new Set([
      maya,
      draftKey({user: 'pavel', scope: 'DOST-4', field: 'description'}),
      draftKey({user: 'maya', scope: 'DOST-5', field: 'description'}),
      draftKey({user: 'maya', scope: 'DOST-4', field: 'comment'}),
      draftKey({user: 'maya', scope: 'DOST-4', field: 'comment:7c1e'}),
    ]);
    expect(keys.size).toBe(5);
  });

  it('restores a saved document with the time it was saved and clears it after saving', () => {
    vi.setSystemTime(new Date('2026-11-28T09:15:00Z'));
    writeDraft(maya, {doc});
    expect(readDraft(maya)).toEqual({doc, savedAt: '2026-11-28T09:15:00.000Z'});
    expect(readDraft(draftKey({user: 'pavel', scope: 'DOST-4', field: 'description'}))).toBeUndefined();
    clearDraft(maya);
    expect(readDraft(maya)).toBeUndefined();
    vi.useRealTimers();
  });

  it('keeps plain text drafts for the plain renderer', () => {
    writeDraft(maya, {text: 'Строка 1\nСтрока 2 с @[6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34]'});
    expect(readDraft(maya)?.text).toBe('Строка 1\nСтрока 2 с @[6f1c2a4e-91b7-4d3e-8a55-0c2f7d9e1b34]');
  });

  it('ignores corrupted or tampered storage instead of trusting it', () => {
    localStorage.setItem(maya, '{not json');
    expect(readDraft(maya)).toBeUndefined();
    localStorage.setItem(maya, JSON.stringify({v: 1, savedAt: '2026-11-28T09:15:00Z', doc: {type: 'doc', version: 1, content: [
      {type: 'paragraph', content: [{type: 'text', text: 'x', marks: [{type: 'link', attrs: {href: 'javascript:alert(1)'}}]}]},
    ]}}));
    expect(readDraft(maya)).toBeUndefined();
    localStorage.setItem(maya, JSON.stringify({v: 1, savedAt: 'вчера', text: 'текст'}));
    expect(readDraft(maya)).toBeUndefined();
  });

  it('stores the version the draft was based on in the current format', () => {
    vi.setSystemTime(new Date('2026-11-29T08:00:00Z'));
    writeDraft(maya, {doc}, 7);
    expect(JSON.parse(localStorage.getItem(maya)!)).toEqual({v: 3, savedAt: '2026-11-29T08:00:00.000Z', baseVersion: 7, value: {doc}});
    expect(readDraft(maya)).toEqual({doc, savedAt: '2026-11-29T08:00:00.000Z', baseVersion: 7});
    writeDraft(maya, {text: 'Новый комментарий без версии'});
    expect(readDraft(maya)).toEqual({text: 'Новый комментарий без версии', savedAt: '2026-11-29T08:00:00.000Z'});
    vi.useRealTimers();
  });

  it('reads first format drafts with an unknown base that must be reconciled', () => {
    localStorage.setItem(maya, JSON.stringify({v: 1, savedAt: '2026-11-28T09:15:00Z', doc}));
    const legacy = readDraft(maya);
    expect(legacy).toEqual({doc, savedAt: '2026-11-28T09:15:00.000Z'});
    expect(legacy && 'baseVersion' in legacy).toBe(false);
  });

  it('treats a tampered base version as unknown and rejects a tampered value', () => {
    for (const baseVersion of ['3', 0, -1, 2 ** 31, 1.5, null, {}]) {
      localStorage.setItem(maya, JSON.stringify({v: 3, savedAt: '2026-11-28T09:15:00Z', baseVersion, value: {text: 'Сверка'}}));
      expect(readDraft(maya)).toEqual({text: 'Сверка', savedAt: '2026-11-28T09:15:00.000Z'});
    }
    for (const value of [undefined, 'Сверка', {text: 5}, {doc: {type: 'doc'}}, {text: 'ж'.repeat(documentLimits.maxText + 1)}]) {
      localStorage.setItem(maya, JSON.stringify({v: 3, savedAt: '2026-11-28T09:15:00Z', baseVersion: 2, value}));
      expect(readDraft(maya)).toBeUndefined();
    }
    localStorage.setItem(maya, JSON.stringify({v: 99, savedAt: '2026-11-28T09:15:00Z', baseVersion: 2, value: {text: 'Сверка'}}));
    expect(readDraft(maya)).toBeUndefined();
  });

  it('restores previous structured drafts but rejects text saved as a rich source', () => {
    const savedAt = '2026-11-28T09:15:00.000Z';
    localStorage.setItem(maya, JSON.stringify({v: 2, savedAt, baseVersion: 6, value: {doc}}));
    expect(readDraft(maya)).toEqual({doc, savedAt, baseVersion: 6});
    localStorage.setItem(maya, JSON.stringify({v: 2, savedAt, baseVersion: 6, value: {text: 'Устаревший источник'}}));
    expect(readDraft(maya)).toBeUndefined();
  });

  it('works when the browser blocks storage', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {throw new DOMException('denied', 'SecurityError');});
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {throw new DOMException('full', 'QuotaExceededError');});
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {throw new DOMException('denied', 'SecurityError');});
    expect(() => writeDraft(maya, {doc})).not.toThrow();
    expect(readDraft(maya)).toBeUndefined();
    expect(() => clearDraft(maya)).not.toThrow();
  });
});
