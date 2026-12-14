import {z} from 'zod';
import {nameSchema} from '../../common';
import {localeSchema, type AppLocale} from '../localization/schemas';

export function pluginTextSchema(text: z.ZodString) {
  return z.object({en: text}).catchall(text)
    .refine(labels => Object.keys(labels).every(key => localeSchema.safeParse(key).success), {
      message: 'Use a supported language for each plugin translation',
    });
}

const title = nameSchema.regex(/^[^\0\p{Cs}]+$/u);
export const pluginTitlesSchema = pluginTextSchema(title);

type PluginText = {en: string} & Partial<Record<AppLocale, string>>;
export function pluginText(text: PluginText, locale?: AppLocale): string;
export function pluginText(text: PluginText | undefined, locale?: AppLocale): string | undefined;
export function pluginText(text: PluginText | undefined, locale: AppLocale = 'en') {
  return text?.[locale] ?? text?.en;
}

export const pluginModuleTitle = pluginText;
