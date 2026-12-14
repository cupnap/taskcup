import { describe, expect, test } from 'vitest';
import { addedMentionReferences, mentionKey } from '../src/modules/notification/mentions';
import {
  checkDocument, documentReferences, documentToHtml, documentToMarkdown, documentToText, markdownToDocument,
} from '../src/modules/document/schemas';
import { member } from './document-markdown-support';

const team = 'b7e2c1d4-5a6f-4b8c-9d0e-1f2a3b4c5d6e';
const other = 'c8f3d2e5-6b7a-4c9d-8e1f-2a3b4c5d6e7f';
const names = new Map([[member, 'Упомянутый Пользователь'], ['team:' + team, 'Смена курьеров']]);
const mentionName = (key: string) => names.get(key);
const teamNode = (id: string) => ({type: 'mention', attrs: {id, kind: 'team'}});

describe('team mentions are document nodes', () => {
  test('Markdown team tokens become team mention nodes; escaped and code tokens stay text', () => {
    const source = 'Передать @[team:' + team + '] и @[' + member + '], пример `@[team:' + other + ']` и \\@[team:' + other + ']';
    const document = markdownToDocument(source);
    expect(checkDocument(document).ok).toBe(true);
    const inline = (document.content[0] as {content: unknown[]}).content;
    expect(inline).toContainEqual(teamNode(team));
    expect(documentReferences(document)).toMatchObject({mentionIds: [member], teamIds: [team]});
    expect(addedMentionReferences(source).map(mentionKey).sort()).toEqual([member, 'team:' + team].sort());
  });

  test('renderers resolve team names by mention key and Markdown keeps the token', () => {
    const document = markdownToDocument('Готово, @[team:' + team + ']');
    expect(documentToText(document, {mentionName})).toBe('Готово, @Смена курьеров');
    expect(documentToHtml(document, {mentionName})).toContain('>@Смена курьеров</span>');
    expect(documentToMarkdown(document)).toBe('Готово, @[team:' + team + ']');
  });

  test('validation keeps the team kind and rejects unknown mention kinds', () => {
    const doc = (attrs: object) => ({type: 'doc', version: 1, content: [{type: 'paragraph', content: [{type: 'mention', attrs}]}]});
    const checked = checkDocument(doc({id: team.toUpperCase(), kind: 'team'}));
    expect(checked.ok && checked.document.content[0]).toEqual({type: 'paragraph', content: [teamNode(team)]});
    expect(checkDocument(doc({id: team, kind: 'group'})).ok).toBe(false);
  });
});
