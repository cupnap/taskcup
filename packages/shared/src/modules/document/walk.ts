import {localizedDateTimeFormat, supportedLocales, type AppLocale} from '../localization/locale';
import type { DocBlock, DocInline, DocNode, PanelType, RenderContext, RichDocument } from './model';
import {localizationText} from '../localization/text';

export type AnyNode = {type: string; attrs?: Record<string, unknown>; content?: AnyNode[]; text?: string; marks?: unknown[]};

export function* nodes(root: RichDocument | DocNode): Generator<AnyNode> {
  const stack: AnyNode[] = [root as AnyNode];
  while (stack.length) {
    const node = stack.pop()!;
    yield node;
    const content = node.content;
    if (content) for (let index = content.length - 1; index >= 0; index--) stack.push(content[index]!);
  }
}

export function isoDate(timestamp: string) {
  const date = new Date(Number(timestamp));
  return Number.isNaN(+date) ? '' : date.toISOString().slice(0, 10);
}

export function localDate(timestamp: string, language?: RenderContext['language'], format?: RenderContext['formatDate']) {
  const iso = isoDate(timestamp);
  if (iso && format) return format(iso);
  if (!language || !iso) return iso;
  return localizedDateTimeFormat(language, {dateStyle: 'medium', timeZone: 'UTC'}).format(new Date(Number(timestamp)));
}

const panelTypes = ['info', 'note', 'warning', 'success', 'error'] as const satisfies readonly PanelType[];
export const panelLabels = Object.fromEntries(supportedLocales.map(locale => [
  locale, Object.fromEntries(panelTypes.map(type => [type, localizationText(locale, 'panel.' + type)!])),
])) as Record<AppLocale, Record<PanelType, string>>;

export function documentPanelLabel(type: PanelType, context: RenderContext) {
  const fallback = panelLabels[context.language ?? 'en'][type];
  return context.panelLabel?.(type, fallback) ?? fallback;
}

export type Blocks = DocBlock[];
export type Inlines = DocInline[] | undefined;
