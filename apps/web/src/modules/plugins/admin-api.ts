import { pluginArchiveUploadSchema, type AppLocale, type PluginEnvironment, type PluginManifest } from '@taskcup/shared';
import { upload } from '../../client';
import { RequestError } from '../../client';

export const adminPath='/admin/plugins';
export function pluginDescription(manifest:PluginManifest,locale:AppLocale) {
  const descriptions: Partial<Record<AppLocale,string>> = {ru:manifest.descriptionRu,...manifest.descriptions};
  return descriptions[locale] ?? manifest.description;
}
export type InstallationProject = {id:string; key:string};
export type Installation = {id:string; key:string; manifest:PluginManifest; previousManifest?:PluginManifest|null;
  projects:InstallationProject[]|null; enabled:boolean; errorCode:string|null; environment?:PluginEnvironment};
export type Operation = {
  id:string; key:string; event:'installed'|'updated'|'disabled'|'enabled'|'uninstalled';
  status:'pending'|'done'|'failed'; errorCode:string|null; createdAt:string;
};
export async function uploadArchive(file:File) {
  const data = await upload<unknown>(adminPath+'/archives',file);
  const preview=pluginArchiveUploadSchema.safeParse(data);
  if (!preview.success) throw new RequestError('PLUGIN_ARCHIVE_INVALID',400);
  return preview.data;
}
