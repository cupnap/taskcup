const examples = new Set(['workflow','automation']);
const pages = new Set(['','issues','boards','backlog','timeline','calendar','reports','releases','releases/:versionId','activity',...examples]);

export function demoProjectPageVisible(path: string, demo: boolean) {
  return demo ? pages.has(path) : !examples.has(path);
}

export const demoWorkspacePaths = new Set(['/projects','/dashboards','/boards','/search']);
