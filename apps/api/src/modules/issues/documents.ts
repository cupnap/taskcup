import {
  addedMentionIds, canonicalJson, mentionKey, documentReferences, documentToMarkdown, documentToText,
  lostDocumentNodes, parseMarkup, plainTextDocument, readLegacyMarkdown, type EditorRenderer, type RenderContext, type RichDocument,
} from '@taskcup/shared';
import { ApiError, documentInputError } from '../../core';
import type { IssueConnection } from './reader';

export type StoredText = {text: string; doc: RichDocument | null; uncheckedMentions?: boolean; plain?: boolean};
export type PreparedText = StoredText & {mentionIds: string[]; lostNodes?: string[]};
type People = {sql: string; values: readonly unknown[]};
type PeopleScope = (ids: string[]) => People | Promise<People>;
type Target = {
  issueId?: string;
  renderer: EditorRenderer;
  people: PeopleScope;
  previous?: StoredText;
  requireText?: boolean;
};

const invalid = (message: string) => new ApiError(400, 'INVALID_INPUT', message);
const attachmentUrl = (key: string, id: string) => '/api/issues/' + key + '/attachments/' + id;
const projection = (key: string): RenderContext => ({media: (id) => ({name: 'attachment', url: attachmentUrl(key, id)})});

export function storedText(text: string, doc: unknown, uncheckedMentions?: boolean, plain?: boolean): StoredText {
  return {text, doc: (doc ?? null) as RichDocument | null, uncheckedMentions, plain};
}

export function documentMarkdown(stored: StoredText, key: string) {
  if (!stored.doc) return stored.text;
  return documentToMarkdown(stored.doc, projection(key));
}

export const storedDocument = (stored: StoredText) => stored.doc ?? (stored.plain ? plainTextDocument(stored.text) : readLegacyMarkdown(stored.text));
const historyValue = (stored: StoredText) => stored.plain ? stored.text : storedDocument(stored);

export function historyText(before: StoredText, after: PreparedText) {
  return {before: historyValue(before), after: historyValue(after)};
}

export function presentText(stored: StoredText, key: string) {
  return {markdown: documentMarkdown(stored, key), document: storedDocument(stored)};
}

function previousReferences(previous?: StoredText) {
  if (!previous) return {mentions: new Set<string>(), media: new Set<string>()};
  const {mentionIds, mediaIds} = documentReferences(storedDocument(previous));
  return {mentions: new Set(mentionIds), media: new Set(mediaIds)};
}

async function requireMentionable(client: IssueConnection, target: Target, added: string[]) {
  if (!added.length) return;
  const people = await target.people(added);
  const param = '$' + (people.values.length + 1);
  const {rows} = await client.query<{id: string}>(
    `SELECT id FROM (${people.sql}) people WHERE id=ANY(${param}::uuid[])`, [...people.values, added],
  );
  if (rows.length !== added.length) throw invalid('A mentioned person is not available for this issue');
}

export async function prepareText(
  client: IssueConnection, input: string | RichDocument, target: Target,
): Promise<PreparedText> {
  const {previous} = target;
  if (target.renderer === 'plain') {
    if (typeof input !== 'string') throw invalid('This field accepts plain text');
    return {text: input, doc: null, plain: true, mentionIds: []};
  }
  let lostNodes: string[] | undefined;
  if (typeof input === 'string' && previous) {
    const checked = parseMarkup(input);
    if (!checked.ok) throw documentInputError(checked.problem);
    lostNodes = lostDocumentNodes(storedDocument(previous), checked.document);
    input = checked.document;
  }
  const known = previousReferences(previous);
  if (typeof input === 'string') {
    const added = addedMentionIds(input);
    await requireMentionable(client, target, added);
    return {text: input, doc: null, mentionIds: added};
  }
  const {mentionIds, teamIds, mediaIds} = documentReferences(input);
  const added = mentionIds.filter((id) => !known.mentions.has(id));
  const addedMedia = mediaIds.filter((id) => !known.media.has(id));
  const names = new Map<string, string>();
  if (mentionIds.length && !previous?.uncheckedMentions) {
    // A legacy visitor could have typed unverified IDs. Its shared search projection is
    // readable independently of the per-reader mention resolver used at delivery.
    const {rows} = await client.query<{id: string; name: string}>(`
      SELECT id,name FROM users WHERE id=ANY($1::uuid[]) AND NOT EXISTS (
        SELECT FROM issues i JOIN users author ON author.id=coalesce(i.creator_id,i.author_id)
        WHERE i.id=$2 AND author.anonymous_author
      )`, [mentionIds, previous && !target.requireText ? target.issueId ?? null : null]);
    for (const row of rows) names.set(row.id, row.name);
  }
  if (teamIds.length) {
    const {rows} = await client.query<{id: string; name: string}>('SELECT id,name FROM teams WHERE id=ANY($1::uuid[]) AND archived_at IS NULL', [teamIds]);
    for (const row of rows) names.set(mentionKey({id: row.id, kind: 'team'}), row.name);
  }
  await requireMentionable(client, target, added);
  const media = new Map<string, string>();
  if (addedMedia.length && !target.issueId) throw invalid('Attach files after the issue is created');
  if (mediaIds.length && target.issueId) {
    const {rows} = await client.query<{id: string; name: string}>(
      'SELECT id,name FROM issue_attachments WHERE issue_id=$1 AND id=ANY($2::uuid[])', [target.issueId, mediaIds],
    );
    for (const row of rows) media.set(row.id, row.name);
    if (addedMedia.some((id) => !media.has(id))) throw invalid('Embedded files must be attachments of this issue');
  }
  const text = documentToText(input, {mentionName: (id) => names.get(id), media: (id) => media.has(id) ? {name: media.get(id)!} : undefined});
  if (target.requireText && !text.trim()) throw invalid('Comment must contain text');
  return {text, doc: input, mentionIds: added, ...(lostNodes?.length && {lostNodes})};
}

export function sameText(prepared: StoredText, current: StoredText) {
  if (Boolean(prepared.plain) !== Boolean(current.plain)) return false;
  if (!prepared.doc) return !current.doc && prepared.text === current.text;
  return canonicalJson(prepared.doc) === canonicalJson(storedDocument(current));
}

export function toggleTask(doc: RichDocument, localId: string, state: 'TODO' | 'DONE') {
  let found = false;
  const copy = JSON.parse(JSON.stringify(doc)) as RichDocument;
  const stack: {type: string; attrs?: Record<string, unknown>; content?: unknown[]}[] = [...copy.content];
  while (stack.length && !found) {
    const node = stack.pop()!;
    if (node.type === 'taskItem' && node.attrs?.localId === localId) {
      node.attrs.state = state;
      found = true;
    }
    if (node.content) stack.push(...(node.content as typeof stack));
  }
  return found ? copy : null;
}
