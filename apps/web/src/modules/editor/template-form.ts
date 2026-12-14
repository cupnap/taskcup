import { checklistTemplateItemsMax } from '@taskcup/shared';
import type { MessageKey } from '../../i18n';

export const itemLengthMax = 255;
export type TemplateDraft = {name: string; items: string[]};
export type DraftProblem = {key: MessageKey; fields?: Record<string, string>};

export const splitItems = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

export function readTemplate(name: string, text: string): {draft: TemplateDraft; problem?: DraftProblem} {
  const draft = {name: name.trim(), items: splitItems(text)};
  if (!draft.name) return {draft, problem: {key: 'editor.nameRequired'}};
  if (!draft.items.length) return {draft, problem: {key: 'editor.itemsRequired'}};
  if (draft.items.length > checklistTemplateItemsMax)
    return {draft, problem: {key: 'editor.itemsTooMany', fields: {max: String(checklistTemplateItemsMax)}}};
  const lines = text.split(/\r?\n/);
  const long = lines.findIndex((line) => line.trim().length > itemLengthMax);
  if (long >= 0) return {draft, problem: {key: 'editor.itemTooLong', fields: {line: String(long + 1), max: String(itemLengthMax)}}};
  return {draft};
}
