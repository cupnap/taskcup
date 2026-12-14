function object(value:unknown):Record<string,unknown>|undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string,unknown> : undefined;
}
function aliases(value:unknown,fields:Record<string,string>) {
  const row = object(value);
  if (!row) return value;
  const normalized = {...row};
  for (const [original,destination] of Object.entries(fields)) {
    if (!Object.hasOwn(normalized,original)) continue;
    if (!Object.hasOwn(normalized,destination)) normalized[destination] = normalized[original];
    delete normalized[original];
  }
  return normalized;
}
function mapped(value:unknown,normalize:(item:unknown)=>unknown) {
  return Array.isArray(value) ? value.map(normalize) : value;
}
function issue(value:unknown) {
  const normalized = aliases(value,{
    summary:'title',externalId:'sourceId',workType:'type',issueType:'type',
    affectedVersions:'versions',fixedVersions:'fixVersions',parentKey:'parent',
  });
  const row = object(normalized);
  if (row && Array.isArray(row.comments))
    row.comments = row.comments.map(value => aliases(value,{created:'createdAt'}));
  return normalized;
}
const listAliases = {'work items':'issues',workItems:'issues'};
function project(value:unknown) {
  const normalized = aliases(value,listAliases);
  const row = object(normalized);
  if (row) {
    if (Object.hasOwn(row,'issues')) row.issues = mapped(row.issues,issue);
    if (Array.isArray(row.components))
      row.components = row.components.map(value => typeof value === 'string' ? {name:value} : value);
  }
  return normalized;
}

export function normalizeImportJson(value:unknown) {
  const normalized = aliases(value,listAliases);
  const document = object(normalized);
  if (!document) return normalized;
  if (Object.hasOwn(document,'issues')) document.issues = mapped(document.issues,issue);
  if (Object.hasOwn(document,'projects')) document.projects = mapped(document.projects,project);
  if (Object.hasOwn(document,'links')) document.links = mapped(document.links,link =>
    aliases(link,{sourceId:'from',destinationId:'to',name:'type'}));
  return normalized;
}
