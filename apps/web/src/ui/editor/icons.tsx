const glyphs = {
  bold: 'M7 5h6a3.5 3.5 0 0 1 0 7H7zm0 7h7a3.5 3.5 0 0 1 0 7H7z',
  italic: 'M10 5h8M6 19h8m1-14-6 14',
  underline: 'M7 4v7a5 5 0 0 0 10 0V4M5 20h14',
  strike: 'M4 12h16M16.5 7.5C16 5.6 14.3 4.5 12 4.5c-2.8 0-4.5 1.5-4.5 3.4 0 1.6 1 2.6 3 3.1M8 16.2c.5 2 2.2 3.3 4.4 3.3 2.9 0 4.6-1.5 4.6-3.6',
  code: 'm8 7-5 5 5 5m8-10 5 5-5 5',
  subscript: 'm4 5 8 10m0-10-8 10m12 4h4l-3.5-3a1.6 1.6 0 1 0-2.5-1.8',
  superscript: 'm4 9 8 10m0-10-8 10M16 9h4l-3.5-3A1.6 1.6 0 1 0 14 4.2',
  clear: 'M6 5h12M11 5 8 19m9-4-4 4m0-4 4 4',
  textColor: 'm6 16 6-12 6 12M8.2 11.5h7.6',
  highlight: 'm9 11 6-6 4 4-6 6zm0 0-3 3 1 2h3l2-1m-7 5h16',
  bulletList: 'M9 6h11M9 12h11M9 18h11M4.5 6h.01M4.5 12h.01M4.5 18h.01',
  orderedList: 'M10 6h10M10 12h10M10 18h10M4 5l1.5-1v5M3.8 13.5a1.4 1.4 0 0 1 2.4 1L3.8 17h2.7',
  taskList: 'M4 5h5v5H4zM5.3 7.6l1.2 1.1 1.8-2.2M4 14h5v5H4zm8-7h8m-8 9.5h8',
  link: 'm9 15 6-6m-6 4-2 2a3 3 0 0 1-4-4l4-4a3 3 0 0 1 4 0m2 4 2-2a3 3 0 0 0-4-4',
  mention: 'M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1',
  emoji: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM8.5 14.5a4.5 4.5 0 0 0 7 0M9 9.5h.01M15 9.5h.01',
  table: 'M3 5h18v14H3zM3 10h18M3 14.5h18M9 5v14m6-14v14',
  codeBlock: 'M3 4h18v16H3zm6 5-3 3 3 3m6-6 3 3-3 3',
  panel: 'M4 4h16v16H4zM8 9h.01M11 9h5m-8 4h8m-8 3h6',
  expand: 'M4 4h16v16H4zm4 6 4 4 4-4',
  rule: 'M3 12h18',
  date: 'M4 6h16v14H4zM4 10h16M8 3v4m8-4v4',
  status: 'M3 8h18v8H3zM7 12h10',
  media: 'M4 5h16v14H4zm0 11 5-5 4 4 2-2 5 5M15.5 9h.01',
  file: 'M6 3h8l4 4v14H6zm8 0v4h4',
  plus: 'M12 5v14M5 12h14',
  chevron: 'm6 9 6 6 6-6',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
  undo: 'M9 14 4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3',
  redo: 'm15 14 5-5-5-5m5 5H9a5 5 0 0 0 0 10h3',
  copy: 'M8 8h12v13H8zM16 8V3H3v14h5',
  check: 'm5 12 5 5 9-10',
  info: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 5v-6m0-3.5h.01',
  note: 'M5 3h10l4 4v14H5zm10 0v4h4M8 12h8m-8 4h5',
  warning: 'M12 3 2 20h20zm0 6v5m0 3h.01',
  success: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-13 0 3 3 5-6',
  error: 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM9 9l6 6m0-6-6 6',
  deleteRow: 'M4 9h16v6H4zm6-6 4 4m0-4-4 4',
  deleteColumn: 'M9 4h6v16H9zM3 10l4 4m0-4-4 4',
  trash: 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3',
  merge: 'M4 4h16v16H4zm4 8h8m-3-3 3 3-3 3M11 9l-3 3 3 3',
  split: 'M4 4h16v16H4zm8 0v16',
  rowAbove: 'M4 12h16v8H4zM12 3v6m-3-3h6',
  rowBelow: 'M4 4h16v8H4zm8 11v6m-3-3h6',
  columnBefore: 'M12 4h8v16h-8zM6 9v6m-3-3h6',
  columnAfter: 'M4 4h8v16H4zm14 5v6m-3-3h6',
  header: 'M4 4h16v16H4zm0 5h16',
  headerColumn: 'M4 4h16v16H4zm5 0v16',
  paint: 'M5 4h12v6H5zm6 6v3H8v8h3v-8',
  wiki: 'M4 6h16M4 12h10M4 18h7m8-5-3 6-1.5-3.5L11 13z',
  template: 'M5 3h14v18H5zM8 8h1m3 0h4m-8 4h1m3 0h4m-8 4h1m3 0h4',
  layout: 'M4 6h16M7 10h10v6H7zm-3 8h16',
} as const;

export type GlyphName = keyof typeof glyphs;

export function Glyph({name}: {name: GlyphName}) {
  return (
    <svg className="rt-glyph" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
      strokeLinecap="round" strokeLinejoin="round" focusable="false">
      <path d={glyphs[name]} />
    </svg>
  );
}
