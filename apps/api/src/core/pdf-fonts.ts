import {localeDirection, type AppLocale} from '@taskcup/shared';

type Face = readonly [path: string, family?: string];
type FontSet = {regular: Face; bold: Face; svg: string};

const dejavu = '/usr/share/fonts/truetype/dejavu/DejaVuSans';
export const dejavuFonts: FontSet = {
  regular: [dejavu + '.ttf'],
  bold: [dejavu + '-Bold.ttf'],
  svg: 'DejaVu Sans, sans-serif',
};
const cjkFamilies: Partial<Record<AppLocale, string>> = {ja: 'JP', 'zh-CN': 'SC'};

export function localizedPdfFonts(locale: AppLocale): FontSet | undefined {
  if (localeDirection(locale) === 'rtl') return dejavuFonts;
  const cjk = cjkFamilies[locale];
  if (!cjk) return;
  const collection = '/usr/share/fonts/opentype/noto/NotoSansCJK';
  return {
    regular: [collection + '-Regular.ttc', 'NotoSansCJK' + cjk.toLowerCase() + '-Regular'],
    bold: [collection + '-Bold.ttc', 'NotoSansCJK' + cjk.toLowerCase() + '-Bold'],
    svg: 'Noto Sans CJK ' + cjk + ', ' + dejavuFonts.svg,
  };
}

export function registerPdfFonts(pdf: PDFKit.PDFDocument, fonts: Pick<FontSet, 'regular' | 'bold'>) {
  pdf.registerFont('Text', ...fonts.regular);
  pdf.registerFont('Strong', ...fonts.bold);
}
