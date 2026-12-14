import {z} from 'zod';
import {urlCheck} from '../../validation';
export const pluginSlotSchema = z.enum([
  'issue.panel','issue.action','issue.glance','issue.activity','issue.fullscreen','issue.designs','issue.related','issue.link',
  'project.tab','project.pages','admin.page','dashboard.widget','global.page',
]);

export const pluginLinkSchema=z.object({
  origin:z.string().max(255).check(urlCheck).refine(raw=>URL.canParse(raw) && new URL(raw).protocol==='https:' && new URL(raw).origin===raw),
  pathPrefix:z.string().max(255).regex(/^\/(?:[a-zA-Z0-9_-]+\/)+$/),
}).strict();
