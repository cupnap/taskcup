import {z} from 'zod';
import {idSchema, nameSchema} from '../../common';

const descriptionSchema = z.string().trim().max(4000).regex(/^[^\0]*$/);
export const projectCategoryCreateSchema = z.object({name:nameSchema, description:descriptionSchema.default('')}).strict();
export const projectCategoryPatchSchema = z.object({name:nameSchema, description:descriptionSchema}).partial().strict()
  .refine(value => Object.keys(value).length > 0);
export const projectCategorySchema = z.object({id:idSchema, name:nameSchema, description:descriptionSchema}).strict();
export type ProjectCategory = z.infer<typeof projectCategorySchema>;

const shortcutProtocols = new Set([
  'http:', 'https:', 'mailto:', 'skype:', 'callto:', 'facetime:', 'git:', 'irc:', 'irc6:', 'news:',
  'nntp:', 'feed:', 'cvs:', 'svn:', 'mvn:', 'ssh:', 'itms:', 'notes:', 'smb:', 'hipchat:',
]);
const shortcutUrl = z.string().trim().max(2048).regex(/^[^\u0000-\u001f\u007f]+$/).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (!shortcutProtocols.has(url.protocol) || url.username || url.password) return false;
  return url.protocol === 'http:' || url.protocol === 'https:'
    ? /^https?:\/\//i.test(value) && !!url.hostname
    : value.length > url.protocol.length;
});
export const projectUrlSchema = shortcutUrl.refine(value => /^https?:\/\//i.test(value))
  .describe('An absolute HTTP or HTTPS URL');
export const projectShortcutCreateSchema = z.object({name:nameSchema, url:shortcutUrl}).strict();
export const projectShortcutPatchSchema = projectShortcutCreateSchema.partial()
  .refine(value => Object.keys(value).length > 0);
export const projectShortcutSchema = projectShortcutCreateSchema.extend({id:idSchema});
export type ProjectShortcut = z.infer<typeof projectShortcutSchema>;
export const projectCatalogueOperationSchema = z.enum(['created','updated','deleted']);
