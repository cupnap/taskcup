import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { editorHighlightPalette, editorTextPalette } from '@taskcup/shared';

function luminance(hex: string) {
  const full = hex.length === 4 ? hex.slice(1).replace(/./g, digit => digit.repeat(2)) : hex.slice(1);
  const channels = full.match(/../g)!.map(pair => Number.parseInt(pair, 16) / 255)
    .map(value => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
}

function contrast(text: string, background: string, usage: string) {
  const [low, high] = [luminance(text), luminance(background)].sort((a, b) => a - b);
  expect((high! + 0.05) / (low! + 0.05), usage + ' ' + text + ' on ' + background).toBeGreaterThanOrEqual(4.5);
}

const css = readFileSync(new URL('./view.css', import.meta.url), 'utf8');
const themeCss = readFileSync(new URL('../styles/theme.css', import.meta.url), 'utf8');
const rootBlocks = (source: string) => source.split(/:root(?:\[data-theme='dark'\]|:not\(\[data-theme='light'\]\))?\s*\{/).slice(1, 4)
  .map(block => Object.fromEntries([...block.split('}')[0]!.matchAll(/--([\w-]+):\s*(#[\da-f]+)\b/g)]
    .map(([, name, value]) => [name!, value!])));
const editorThemes = rootBlocks(css);
const pageThemes = rootBlocks(themeCss);

test('editor panel and badge colors meet 4.5:1 in light, dark and system dark themes', () => {
  expect(editorThemes).toHaveLength(3);
  for (const [index, colors] of editorThemes.entries()) {
    const {text} = pageThemes[index]!;
    for (const role of ['info', 'note', 'success', 'warning', 'error']) {
      const background = colors['rt-' + role + '-bg']!;
      contrast(colors['rt-' + role + '-icon']!, background, role + ' icon');
      contrast(text!, background, role + ' text');
    }
    for (const badge of ['neutral', 'purple', 'blue', 'red', 'yellow', 'green']) {
      const key = 'rt-st-' + badge;
      contrast(colors[key]!, colors[key + '-bg']!, badge + ' badge');
    }
  }
});

test('each selectable text shade meets 4.5:1 on selectable fills and editor surfaces in both themes', () => {
  for (const [index, shade] of (['light', 'dark'] as const).entries()) {
    const {text, surface, accent, soft, muted} = pageThemes[index]!;
    const editor = editorThemes[index]!;
    const panelBackgrounds = ['info', 'note', 'success', 'warning', 'error'].map(role => editor['rt-' + role + '-bg']!);
    const backgrounds = [surface!, soft!, editor['rt-code-bg']!, ...panelBackgrounds, ...editorHighlightPalette.map(color => color[shade])];
    const foregrounds = [text!, accent!, muted!, ...editorTextPalette.map(color => color[shade])];
    for (const background of backgrounds)
      for (const foreground of foregrounds) contrast(foreground, background, shade);
  }
});
