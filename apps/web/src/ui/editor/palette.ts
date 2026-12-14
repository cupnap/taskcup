import { documentPalette, type EditorColor } from '@taskcup/shared';
import type { CSSProperties } from 'react';
import type { MessageKey } from '../../i18n';

export const colorLabel = (label: string) => ('issues.editor.color.' + label) as MessageKey;
export const themeColor = ({light, dark}: EditorColor) => `light-dark(${light}, ${dark})`;

function colorProperties(color: string, palette: readonly EditorColor[], variable: string) {
  const match = palette.find(({light}) => light === color);
  return {[variable]: color, [variable + '-adaptive']: match ? themeColor(match) : 'initial'};
}

export function editorColorStyle(color: string, palette: readonly EditorColor[], variable: string) {
  return colorProperties(color, palette, variable) as CSSProperties;
}

export function editorColorCss(color: string, palette: readonly EditorColor[], variable: string) {
  return Object.entries(colorProperties(color, palette, variable)).map(([name, value]) => name + ': ' + value).join('; ');
}

export const paletteAttribute = {
  default: null,
  parseHTML: (element: HTMLElement) => element.getAttribute('data-palette') === documentPalette ? documentPalette : null,
  renderHTML: (attributes: Record<string, unknown>) => attributes.palette === documentPalette ? {'data-palette': documentPalette} : {},
};
