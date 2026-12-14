import {StreamableFile} from '@nestjs/common';
import type {Response} from 'express';
import sharp from 'sharp';
import {analyticsPages, type AnalyticsDocument, type AnalyticsFormat} from './analytics-layout';
import {abandonedPdf, measureDrawing, printLandscape, svgDrawing, writePdf} from './pdf-drawing';

export type {
  AnalyticsCell, AnalyticsChart, AnalyticsDocument, AnalyticsFormat, AnalyticsLanguage, AnalyticsSection,
} from './analytics-layout';

export async function analyticsDownload(document: AnalyticsDocument, filename: string, format: AnalyticsFormat,
  response: Response, signal: AbortSignal, authorize: () => Promise<void>) {
  const measure = measureDrawing(document.language);
  const pages = analyticsPages(document, format, measure);
  let file: Buffer;
  if (format === 'png') {
    const {height, draw} = pages[0]!;
    file = await sharp(svgDrawing(printLandscape.width, height, draw, measure, document.language)).png().toBuffer();
  } else {
    const parts: Buffer[] = [];
    await writePdf(document.title, document.language, printLandscape, bytes => {
      parts.push(bytes);
      return Promise.resolve();
    }, async ({paint, next}) => {
      for (const page of pages) {
        await next();
        page.draw(paint);
      }
    }, signal);
    file = Buffer.concat(parts);
  }
  await authorize();
  if (signal.aborted) throw abandonedPdf();
  response.setHeader('Cache-Control', 'private, no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  return new StreamableFile(file, {
    type: format === 'png' ? 'image/png' : 'application/pdf',
    disposition: 'attachment; filename="' + filename + '.' + format + '"',
  });
}
