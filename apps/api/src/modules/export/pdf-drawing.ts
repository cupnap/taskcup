import {Writable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {setImmediate as yieldToStream} from 'node:timers/promises';
import {localeDirection, type AppLocale} from '@taskcup/shared';
import PDFDocument from 'pdfkit';
import {ApiError} from '../../core';
import {dejavuFonts, localizedPdfFonts, registerPdfFonts} from '../../core/pdf-fonts';
import {escapeXml} from './office';

type Font = {size: number; color?: string; bold?: boolean; anchor?: 'middle' | 'end'};
type Path = {fill?: string; stroke?: string; strokeWidth?: number};
type Shape = (paint: Paint) => void;
export type Measure = (text: string, font: Font) => number;
export type Paint = {
  measure: Measure;
  text(x: number, y: number, value: string, font: Font): void;
  rect(x: number, y: number, width: number, height: number, fill: string): void;
  path(value: string, style: Path): void;
};

const ink = '#172236';
export const printLandscape = {width: 1140, height: 805, paper: [842, 595] as [number, number]};
export const printPortrait = {width: 805, height: 1140, paper: [595, 842] as [number, number]};
export const pdfFormat = (format: string) => format === 'pdf' || format === 'pdf-details';

function document(language: AppLocale, title?: string) {
  const doc = new PDFDocument({
    autoFirstPage: false, pdfVersion: '1.4', fontLayoutCache: false,
    info: {...(title && {Title: title}), Creator: 'Taskcup'},
  });
  registerPdfFonts(doc, localizedPdfFonts(language) ?? dejavuFonts);
  return doc;
}

function applyFont(doc: PDFKit.PDFDocument, font: Font) {
  return doc.font(font.bold ? 'Strong' : 'Text').fontSize(font.size);
}

function shapingOptions(language: AppLocale): PDFKit.Mixins.TextOptions {
  // An explicit feature list keeps right-to-left shaping across word boundaries.
  return localeDirection(language) === 'rtl' ? {features: []} : {};
}

function measurer(doc: PDFKit.PDFDocument, options: PDFKit.Mixins.TextOptions): Measure {
  return (value, font) => applyFont(doc, font).widthOfString(value, options);
}

const clean = (value: string) => value.replace(/[\u0000-\u0008\u000b-\u001f\ud800-\udfff]/gu, '�').replaceAll('\t', '    ');

export function wrap(value: string, width: number, font: Font, measure: Measure): string[] {
  const result: string[] = [];
  for (const valueLine of value.split(/\r\n?|\n/u)) {
    const paragraph = clean(valueLine);
    if (paragraph.length <= 150 && measure(paragraph, font) <= width) {
      result.push(paragraph);
      continue;
    }
    const symbols = Array.from(paragraph);
    let start = 0;
    while (start < symbols.length) {
      const remaining = symbols.length - start;
      let high = Math.min(remaining, Math.max(2, Math.ceil(width / font.size * 2)));
      const fits = (count: number) => measure(symbols.slice(start, start + count).join(''), font) <= width;
      while (high < remaining && fits(high)) high = Math.min(remaining, high * 2);
      let low = 1;
      while (low < high) {
        const mid = Math.floor((low + high + 1) / 2);
        if (fits(mid)) low = mid;
        else high = mid - 1;
      }
      let end = start + low;
      if (end < symbols.length && symbols[end] !== ' ') {
        for (let next = end - 1; next > start; next--) {
          if (symbols[next] !== ' ') continue;
          end = next;
          break;
        }
      }
      result.push(symbols.slice(start, end).join(''));
      start = symbols[end] === ' ' ? end + 1 : end;
    }
  }
  return result;
}

export function compact(value: string, width: number, font: Font, measure: Measure) {
  const lines = wrap(value, width, font, measure);
  if (lines.length === 1) return lines[0]!;
  const text = Array.from(lines[0]!);
  while (text.length && measure(text.join('') + '…', font) > width) text.pop();
  return text.join('') + '…';
}

const arabicRun = /^[^\p{Letter}\p{Number}]*\p{Script=Arabic}/u;
const numberRun = /[+−-]?[0-9٠-٩۰-۹]+(?:[.,/٫٬:-][0-9٠-٩۰-۹]+)*[%٪]?/gu;

function pdfText(value: string, language: AppLocale) {
  return language === 'fa' && arabicRun.test(value)
    ? value.replace(numberRun, number => Array.from(number).reverse().join(''))
    : value;
}

function pdfPaint(doc: PDFKit.PDFDocument, language: AppLocale): Paint {
  const options = shapingOptions(language);
  const measure = measurer(doc, options);
  return {
    measure,
    text(x, y, value, font) {
      if (!value) return;
      const anchor = font.anchor ? measure(value, font) / (font.anchor === 'middle' ? 2 : 1) : 0;
      applyFont(doc, font).fillColor(font.color ?? ink).text(pdfText(value, language), x - anchor, y, {
        ...options, lineBreak: false, baseline: 'alphabetic',
      });
    },
    rect(x, y, width, height, fill) {
      doc.rect(x, y, width, height).fill(fill);
    },
    path(value, {fill, stroke, strokeWidth = 1}) {
      doc.path(value);
      if (fill && stroke) doc.lineWidth(strokeWidth).fillAndStroke(fill, stroke);
      else if (stroke) doc.lineWidth(strokeWidth).stroke(stroke);
      else if (fill) doc.fill(fill);
    },
  };
}

export function measureDrawing(language: AppLocale) {
  return measurer(document(language), shapingOptions(language));
}

export function svgDrawing(width: number, height: number, draw: Shape, measure: Measure, language: AppLocale) {
  const items: string[] = [];
  const paint: Paint = {
    measure,
    text(x, y, value, font) {
      items.push(`<text x="${x}" y="${y}" font-size="${font.size}" font-weight="${font.bold ? 700 : 400}" fill="${font.color ?? ink}"
        text-anchor="${font.anchor ?? 'start'}" xml:space="preserve">${escapeXml(value)}</text>`);
    },
    rect(x, y, w, h, fill) {
      items.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${fill}"/>`);
    },
    path(value, {fill = 'none', stroke = 'none', strokeWidth = 1}) {
      items.push(`<path d="${value}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`);
    },
  };
  paint.rect(0, 0, width, height, '#ffffff');
  draw(paint);
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"
    font-family="${(localizedPdfFonts(language) ?? dejavuFonts).svg}">${items.join('')}</svg>`);
}

export const abandonedPdf = () => new ApiError(499, 'CLIENT_CLOSED_REQUEST', 'The client closed the request');
export type PdfPage = {paint: Paint; next: () => Promise<void>};

export async function writePdf(title: string, language: AppLocale, size: typeof printLandscape, write: (bytes: Buffer) => Promise<void>,
  render: (page: PdfPage) => Promise<void>, signal?: AbortSignal) {
  const doc = document(language, title);
  const paint = pdfPaint(doc, language);
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      void write(chunk).then(() => callback(), callback);
    },
  });
  const finished = pipeline(doc, output, {signal}).then(
    () => ({ok: true} as const), (error: unknown) => ({ok: false, error} as const),
  );
  const next = async () => {
    await yieldToStream();
    // PDFKit emits the completed page from addPage(), without honoring readable backpressure itself.
    while (doc.readableLength >= doc.readableHighWaterMark && !doc.destroyed) await yieldToStream();
    if (doc.destroyed || signal?.aborted) {
      const completion = await finished;
      throw signal?.aborted ? abandonedPdf() : completion.ok ? new Error('PDF stream closed') : completion.error;
    }
    doc.addPage({size: size.paper, margin: 0});
    doc.scale(size.paper[0] / size.width, size.paper[1] / size.height);
  };
  try {
    if (signal?.aborted) throw abandonedPdf();
    await render({paint, next});
    doc.end();
    const completion = await finished;
    if (!completion.ok) throw completion.error;
  } catch (error) {
    doc.destroy();
    await finished;
    throw signal?.aborted ? abandonedPdf() : error;
  }
}
