import { textColors, type PanelType } from './model';

export const emoticons: [wiki: string, shortName: string, text: string][] = [
  ['(/)', ':white_check_mark:', '✅'], ['(x)', ':x:', '❌'], ['(!)', ':warning:', '⚠️'], ['(?)', ':question:', '❓'],
  ['(i)', ':information_source:', 'ℹ️'], ['(y)', ':thumbsup:', '👍'], ['(n)', ':thumbsdown:', '👎'], ['(on)', ':bulb:', '💡'],
  ['(*)', ':star:', '⭐'], [':)', ':slight_smile:', '🙂'], [':(', ':slightly_frowning_face:', '🙁'], [';)', ':wink:', '😉'],
  [':P', ':stuck_out_tongue:', '😛'], [':D', ':grinning:', '😀'],
];

export const wikiPanels: Record<string, PanelType> = {info: 'info', note: 'note', warning: 'warning', tip: 'success'};
export const panelColors: Record<PanelType, string> = {info: '#deebff', note: '#eae6ff', warning: '#fffae6', success: '#e3fcef', error: '#ffebe6'};

const named = new Map(Object.entries({
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500',
  purple: '#800080', violet: '#ee82ee', gray: '#808080', grey: '#808080', silver: '#c0c0c0', maroon: '#800000', navy: '#000080',
  teal: '#008080', olive: '#808000', lime: '#00ff00', aqua: '#00ffff', cyan: '#00ffff', fuchsia: '#ff00ff', magenta: '#ff00ff',
  pink: '#ffc0cb', brown: '#a52a2a', darkred: '#8b0000', darkgreen: '#006400', darkblue: '#00008b', lightblue: '#add8e6',
  lightgreen: '#90ee90', lightgray: '#d3d3d3', lightgrey: '#d3d3d3', darkgray: '#a9a9a9', darkgrey: '#a9a9a9', gold: '#ffd700',
}));

function rgb(value: string): [number, number, number] | undefined {
  const raw = value.trim().toLowerCase();
  const hex = named.get(raw) ?? raw;
  const short = /^#([\da-f])([\da-f])([\da-f])$/.exec(hex);
  const long = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/.exec(hex);
  if (short) return [short[1]! + short[1]!, short[2]! + short[2]!, short[3]! + short[3]!].map((part) => parseInt(part, 16)) as [number, number, number];
  if (long) return [long[1]!, long[2]!, long[3]!].map((part) => parseInt(part, 16)) as [number, number, number];
  return undefined;
}

function nearest<T extends string>(value: string, palette: readonly T[]): T | undefined {
  const target = rgb(value);
  if (!target) return undefined;
  let best: T | undefined;
  let distance = Infinity;
  for (const color of palette) {
    const [r, g, b] = rgb(color)!;
    const next = (r - target[0]) ** 2 + (g - target[1]) ** 2 + (b - target[2]) ** 2;
    if (next < distance) [best, distance] = [color, next];
  }
  return best;
}

export const nearestTextColor = (value: string) => nearest(value, textColors);

export function panelTypeOf(background: string | undefined): PanelType {
  const color = background && nearest(background, Object.values(panelColors));
  return (Object.keys(panelColors) as PanelType[]).find((type) => panelColors[type] === color) ?? 'info';
}
