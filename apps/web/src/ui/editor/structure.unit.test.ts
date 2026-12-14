import { describe, expect, it } from 'vitest';

const sources = import.meta.glob<string>(['./**/*.tsx', '!./**/*.unit.test.tsx'], {query: '?raw', import: 'default', eager: true});

describe('editor sources', () => {
  it('never render a <form>: the editor always sits inside a description, comment or create form', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(10);
    expect(Object.entries(sources).filter(([, source]) => /<form[\s>]/.test(source)).map(([path]) => path)).toEqual([]);
  });

  it('never inject raw HTML', () => {
    expect(Object.entries(sources).filter(([, source]) => /dangerouslySetInnerHTML|\.innerHTML\s*=/.test(source)).map(([path]) => path)).toEqual([]);
  });
});
