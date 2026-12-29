export const shortcutSections = ['global', 'lists', 'issue', 'board', 'backlog'] as const;
export type ShortcutSection = typeof shortcutSections[number];
export type CatalogEntry = {keys: string; label: `keyboard.catalog.${string}`; commands: readonly string[]};

const entry = (keys: string, label: CatalogEntry['label'], ...commands: string[]): CatalogEntry => ({keys, label, commands});

export const shortcutCatalog: Record<ShortcutSection, readonly CatalogEntry[]> = {
  global: [
    entry('?', 'keyboard.catalog.help', 'show-shortcuts'),
    entry('Mod+k', 'keyboard.catalog.palette', 'show-palette'),
    entry('/', 'keyboard.catalog.quickSearch', 'search-issues'),
    entry('c', 'keyboard.catalog.create', 'create-issue'),
    entry('g d', 'keyboard.catalog.dashboards', 'navigate:/dashboards'),
    entry('g p', 'keyboard.catalog.projects', 'navigate:/projects'),
    entry('g a', 'keyboard.catalog.boards', 'navigate:/boards'),
    entry('g i', 'keyboard.catalog.issueSearch', 'navigate:/search'),
    entry('g u', 'keyboard.catalog.profile', 'navigate:/profile'),
    entry('g g', 'keyboard.catalog.adminSearch', 'show-admin-search'),
    entry('Ctrl+[', 'keyboard.catalog.sidebar', 'toggle-sidebar'),
  ],
  lists: [
    entry('j', 'keyboard.catalog.nextIssue', 'next-issue'),
    entry('k', 'keyboard.catalog.previousIssue', 'previous-issue'),
    entry('o', 'keyboard.catalog.openSelected', 'open-selected-issue'),
    entry('u', 'keyboard.catalog.backToResults', 'back-to-issue-results'),
    entry('f', 'keyboard.catalog.focusSearch', 'focus-issue-search'),
  ],
  issue: [
    entry('e', 'keyboard.catalog.edit', 'edit-issue'),
    entry('a', 'keyboard.catalog.assign', 'assign-issue'),
    entry('i', 'keyboard.catalog.assignToMe', 'assign-issue-self'),
    entry('m', 'keyboard.catalog.comment', 'comment-issue'),
    entry('l', 'keyboard.catalog.labels', 'edit-labels'),
    entry('s', 'keyboard.catalog.share', 'issue-ops.share'),
    entry('.', 'keyboard.catalog.operations', 'show-operations'),
    entry('n', 'keyboard.catalog.nextActivity', 'next-activity'),
    entry('p', 'keyboard.catalog.previousActivity', 'previous-activity'),
  ],
  board: [
    entry('j', 'keyboard.catalog.nextCard', 'board-next-card'),
    entry('k', 'keyboard.catalog.previousCard', 'board-previous-card'),
    entry('n', 'keyboard.catalog.nextColumn', 'next-board-column'),
    entry('p', 'keyboard.catalog.previousColumn', 'previous-board-column'),
    entry('t', 'keyboard.catalog.details', 'board-card-details'),
    entry('o', 'keyboard.catalog.openCard', 'board-card-open'),
    entry('e', 'keyboard.catalog.edit', 'board-card-edit'),
    entry('a', 'keyboard.catalog.assign', 'board-card-assign'),
    entry('i', 'keyboard.catalog.assignToMe', 'board-card-assign-self'),
    entry('m', 'keyboard.catalog.comment', 'board-card-comment'),
    entry('.', 'keyboard.catalog.operations', 'board-card-operations'),
    entry('s t', 'keyboard.catalog.columnTop', 'board-send-top'),
    entry('s b', 'keyboard.catalog.columnBottom', 'board-send-bottom'),
    entry('-', 'keyboard.catalog.swimlanes', 'board-swimlanes'),
    entry('z', 'keyboard.catalog.presentation', 'board-presentation'),
    entry('1', 'keyboard.catalog.backlogView', 'agile-backlog'),
    entry('2', 'keyboard.catalog.boardView', 'agile-board'),
    entry('3', 'keyboard.catalog.reports', 'agile-reports'),
  ],
  backlog: [
    entry('j', 'keyboard.catalog.nextIssue', 'backlog-next-issue'),
    entry('k', 'keyboard.catalog.previousIssue', 'backlog-previous-issue'),
    entry('t', 'keyboard.catalog.details', 'backlog-details'),
    entry('i', 'keyboard.catalog.assignToMe', 'backlog-assign-self'),
    entry('z', 'keyboard.catalog.presentation', 'board-presentation'),
    entry('s t', 'keyboard.catalog.backlogTop', 'backlog-send-top'),
    entry('s b', 'keyboard.catalog.backlogBottom', 'backlog-send-bottom'),
    entry('1', 'keyboard.catalog.backlogView', 'agile-backlog'),
    entry('2', 'keyboard.catalog.boardView', 'agile-board'),
    entry('3', 'keyboard.catalog.reports', 'agile-reports'),
  ],
};

export function currentSection(available: ReadonlySet<string>): ShortcutSection {
  let best: ShortcutSection = 'global';
  let score = 0;
  for (const section of shortcutSections) {
    if (section === 'global') continue;
    const count = shortcutCatalog[section].filter(({commands}) => commands.some(id => available.has(id))).length;
    if (count > score) {
      best = section;
      score = count;
    }
  }
  return best;
}

export function orderedSections(available: ReadonlySet<string>) {
  const first = currentSection(available);
  return [first, ...shortcutSections.filter(section => section !== first)];
}
