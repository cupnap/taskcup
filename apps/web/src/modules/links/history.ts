import type {MessageKey} from '../../i18n';

type Translate = (key: MessageKey, fields?: Record<string, string>) => string;
const named = {created: 'links.historyCreatedNamed', updated: 'links.historyUpdatedNamed', deleted: 'links.historyDeletedNamed'} as const;
const plain = {created: 'links.historyCreated', updated: 'links.historyUpdated', deleted: 'links.historyDeleted'} as const;
type Operation = keyof typeof plain;
const operation = (value: unknown): value is Operation => typeof value === 'string' && Object.hasOwn(plain, value);

// History of an issue link stores {operation, title}; entries recorded before the title stores only the operation.
export function linkHistoryValue(t: Translate, raw: unknown) {
  if (operation(raw)) return t(plain[raw]);
  if (!raw || typeof raw !== 'object' || !('operation' in raw) || !operation(raw.operation)) return undefined;
  return 'title' in raw && typeof raw.title === 'string' && raw.title ? t(named[raw.operation], {title: raw.title}) : t(plain[raw.operation]);
}
