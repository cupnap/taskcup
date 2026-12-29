import { describe, expect, it } from 'vitest';
import { currentSection, orderedSections, shortcutCatalog, shortcutSections } from './catalog';
import messages from './messages';

const text = messages as Record<string, readonly [string, string]>;

describe('shortcut catalog', () => {
  it('names every section and shortcut in Russian and English', () => {
    const missing: string[] = [];
    for (const section of shortcutSections) {
      const heading = text['section.' + section];
      if (!heading?.[0] || !heading[1]) missing.push('section.' + section);
      expect(shortcutCatalog[section].length).toBeGreaterThan(0);
      for (const {label, keys, commands} of shortcutCatalog[section]) {
        const entry = text[label.slice('keyboard.'.length)];
        if (!entry?.[0] || !entry[1]) missing.push(label);
        expect(keys).toMatch(/^(Mod\+[a-z]|Ctrl\+\[|[a-z0-9?/.\-](?: [a-z])?)$/);
        expect(commands.length).toBeGreaterThan(0);
      }
    }
    expect(missing).toEqual([]);
  });

  it('puts the section of the open screen first and falls back to global commands', () => {
    expect(orderedSections(new Set())).toEqual(['global', 'lists', 'issue', 'board', 'backlog']);
    expect(currentSection(new Set(['board-next-card', 'next-board-column', 'agile-reports']))).toBe('board');
    expect(currentSection(new Set(['backlog-next-issue', 'backlog-send-top', 'agile-reports']))).toBe('backlog');
    expect(currentSection(new Set(['edit-issue', 'assign-issue', 'next-issue']))).toBe('issue');
    expect(orderedSections(new Set(['next-issue', 'focus-issue-search']))[0]).toBe('lists');
  });
});
