export const documentPalette = 'taskcup' as const;
export type DocumentPalette = typeof documentPalette;

export type EditorColor = {label: string; light: string; dark: string};

export const editorTextPalette = [
  {label: '172b4d', light: '#243748', dark: '#cadbe8'},
  {label: '0747a6', light: '#235275', dark: '#a7d6f5'},
  {label: '008da6', light: '#15585a', dark: '#9edee1'},
  {label: '006644', light: '#145b49', dark: '#9de1c1'},
  {label: 'ff991f', light: '#754012', dark: '#ffcb99'},
  {label: 'bf2600', light: '#903e39', dark: '#ffc0b8'},
  {label: '403294', light: '#63417c', dark: '#dbc3f4'},
  {label: '97a0af', light: '#4d535c', dark: '#bac3cb'},
  {label: '4c9aff', light: '#345d7d', dark: '#b7e2fc'},
  {label: '00b8d9', light: '#216064', dark: '#b2eaeb'},
  {label: '36b37e', light: '#286145', dark: '#b2e9b3'},
  {label: 'ffc400', light: '#625012', dark: '#efdb91'},
  {label: 'ff5630', light: '#915046', dark: '#fdd1c5'},
  {label: '6554c0', light: '#6e4b85', dark: '#e4d1f6'},
  {label: 'b3d4ff', light: '#4b5c78', dark: '#d1e4fa'},
  {label: 'b3f5ff', light: '#3e5e68', dark: '#caeaed'},
  {label: 'abf5d1', light: '#426248', dark: '#d4edcb'},
  {label: 'fff0b3', light: '#67551f', dark: '#f6e8b6'},
  {label: 'ffbdad', light: '#80514e', dark: '#f8ddd8'},
  {label: 'eae6ff', light: '#685670', dark: '#ecdff3'},
] as const satisfies readonly EditorColor[];

export const editorHighlightPalette = [
  {label: 'dfe1e6', light: '#e9eff1', dark: '#363f45'},
  {label: 'b3d4ff', light: '#e4f0f8', dark: '#273f51'},
  {label: 'b3f5ff', light: '#dff1f0', dark: '#243e41'},
  {label: 'abf5d1', light: '#e0f2e7', dark: '#274336'},
  {label: 'fff0b3', light: '#f8efd6', dark: '#433a28'},
  {label: 'ffbdad', light: '#f9e9e4', dark: '#483436'},
  {label: 'eae6ff', light: '#f0e9f4', dark: '#3d3347'},
] as const satisfies readonly EditorColor[];
