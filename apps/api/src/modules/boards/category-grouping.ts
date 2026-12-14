// The category module supplies a project-scoped query with one row per
// categorized issue and columns issue_id (uuid), category_id (uuid), name (text).
// projectId is a SQL bind parameter allocated by the board reader.
export type BusinessCategoryGrouping = (projectId: string) => string;

let provider: BusinessCategoryGrouping | undefined;

export function registerBusinessCategoryGrouping(grouping: BusinessCategoryGrouping) {
  if (provider) throw new Error('A business board category grouping provider is already registered');
  provider = grouping;
  return () => { if (provider === grouping) provider = undefined; };
}

export function businessCategoryGrouping() {
  return provider;
}
