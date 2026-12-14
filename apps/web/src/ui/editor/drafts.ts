import { checkDocument, commentVisibilitySchema, documentLimits, type CommentVisibility, type EditorRenderer, type RichDocument } from '@taskcup/shared';

export type DraftValue = ({doc: RichDocument; text?: undefined} | {text: string; doc?: undefined}) & {
  commentVisibility?: CommentVisibility;
};
export type Draft = DraftValue & {savedAt: string; baseVersion?: number};

export const savedDraftValue = (doc: RichDocument, renderer: EditorRenderer, text: string): DraftValue =>
  renderer === 'plain' ? {text} : {doc};

const prefix = 'taskcup.draft.v1:';
const generationPrefix = 'taskcup.comment-draft-generation:';
const localGeneration = new Map<string,number>();

const maxVersion = 2147483647;

const knownVersion = (value: unknown) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxVersion ? value : undefined;

function draftValue(data: {doc?: unknown; text?: unknown; commentVisibility?: unknown}, literal = false): DraftValue | undefined {
  const visibility = commentVisibilitySchema.optional().safeParse(data.commentVisibility);
  if (!visibility.success) return;
  const metadata = visibility.data ? {commentVisibility:visibility.data} : {};
  if (literal && typeof data.text === 'string')
    return data.text.length <= documentLimits.maxText && /^[^\0\p{Cs}]*$/u.test(data.text) ? {text: data.text,...metadata} : undefined;
  const check = checkDocument(data.doc);
  return check.ok ? {doc:check.document,...metadata} : undefined;
}

function parseDraft(data: {v?: unknown; savedAt?: unknown; doc?: unknown; text?: unknown; value?: unknown; baseVersion?: unknown}) {
  if (typeof data.savedAt !== 'string' || Number.isNaN(Date.parse(data.savedAt))) return undefined;
  const savedAt = new Date(data.savedAt).toISOString();
  if (data.v === 1) {
    const value = draftValue(data);
    return value && {...value, savedAt};
  }
  if ((data.v !== 2 && data.v !== 3) || typeof data.value !== 'object' || !data.value) return undefined;
  // Older text drafts were a source representation of a rich document.
  const value = draftValue(data.value, data.v === 3);
  const baseVersion = knownVersion(data.baseVersion);
  return value && {...value, savedAt, ...(baseVersion && {baseVersion})};
}

export function draftKey(parts: {user: string; scope: string; field: string}) {
  return prefix + [parts.user, parts.scope, parts.field].map(encodeURIComponent).join(':');
}

function storage() {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function commentDraftAccount(key: string) {
  if (!key.startsWith(prefix)) return;
  const [account,,field] = key.slice(prefix.length).split(':');
  if (field === 'comment' || field?.startsWith(encodeURIComponent('comment:'))) return account;
}

// An open editor remembers the draft generation it started in. On logout it
// can no longer save stale text during unmount, pagehide or a delayed write.
export function draftWriteGuard(key: string | undefined) {
  const account = key && commentDraftAccount(key);
  if (!account) return undefined;
  const generation = localGeneration.get(account);
  const markerKey = generationPrefix + account;
  try {
    const area = storage();
    const marker = area?.getItem(markerKey);
    return () => {
      try {
        return localGeneration.get(account) === generation && area?.getItem(markerKey) === marker;
      } catch {
        return false;
      }
    };
  } catch {
    return () => false;
  }
}

export function forgetCommentDrafts(userId: string) {
  const account = encodeURIComponent(userId);
  localGeneration.set(account, (localGeneration.get(account) ?? 0) + 1);
  const area = storage();
  if (!area) return;
  try {
    // Other tabs share localStorage and check this marker before saving.
    const markerKey = generationPrefix + account;
    area.setItem(markerKey, String((Number(area.getItem(markerKey)) || 0) + 1));
  } catch { /* Keep purging existing drafts if the marker cannot be saved. */ }
  try {
    for (let index = area.length - 1; index >= 0; index--) {
      const key = area.key(index);
      if (key && commentDraftAccount(key) === account) area.removeItem(key);
    }
  } catch { /* Storage can be unavailable. */ }
}

export function readDraft(key: string): Draft | undefined {
  let raw: string | null | undefined;
  try {
    raw = storage()?.getItem(key);
  } catch {
    return undefined;
  }
  if (!raw) return undefined;
  try {
    const data: unknown = JSON.parse(raw);
    return typeof data === 'object' && data ? parseDraft(data) : undefined;
  } catch {
    return undefined;
  }
}

export function writeDraft(key: string, value: DraftValue, baseVersion?: number) {
  try {
    storage()?.setItem(key, JSON.stringify({v: 3, savedAt: new Date().toISOString(), baseVersion: baseVersion ?? null, value}));
  } catch {
    return;
  }
}

export function clearDraft(key: string) {
  try {
    storage()?.removeItem(key);
  } catch {
    return;
  }
}
