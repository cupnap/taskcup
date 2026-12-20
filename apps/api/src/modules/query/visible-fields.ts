import type {Actor} from '@taskcup/shared';
import type {AccessService} from '../../core';
import type {IssueConnection} from '../issues';
import type {QueryFieldCatalog} from './fields';
import {withPluginQueryFunctions} from './plugin-functions';

export async function visibleQueryFields(client: IssueConnection, access: AccessService, reader: Actor, catalog: QueryFieldCatalog) {
  const withPlugins = await withPluginQueryFunctions(client, access, reader, catalog);
  if (![...withPlugins.values()].some(field => field.forProjects)) return withPlugins;
  const scope = access.accessibleProjects(reader, 'issue.view');
  const {rows} = await client.query<{id: string}>(scope.idsSql ?? scope.sql, [...scope.values]);
  const projects = new Set(rows.map(({id}) => id));
  const accessible = new Map(withPlugins);
  for (const [key, field] of withPlugins) {
    if (!field.forProjects) continue;
    const resolved = field.forProjects(projects);
    if (resolved) accessible.set(key, {
      ...resolved, name: field.name, quoted: field.quoted, label: field.label, closed: field.closed, forProjects: field.forProjects,
    });
    else accessible.delete(key);
  }
  return accessible;
}
