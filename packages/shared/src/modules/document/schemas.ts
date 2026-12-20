import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { z } from 'zod';
import { checkDocument } from './validate';
import { documentLimits } from './model';
import { characterLength } from './size';

export * from './model';
export { documentPalette, editorHighlightPalette, editorTextPalette, type EditorColor } from './palette';
export { documentToAdf } from './adf';
export { characterLength, clipCharacters, documentTextLength } from './size';
export { safeHref } from './href';
export { checkDocument, type DocumentCheck, type DocumentProblem, type DocumentProblemCode } from './validate';
export { documentReferences, documentToText, type DocumentTask } from './text';
export { documentToMarkdown } from './markdown-out';
export { documentToHtml, type HtmlContext } from './html';
export { markdownToDocument, type MarkdownReading } from './markdown-in';
export { canonicalJson } from './canonical-json';
export { markupMaxLength, parseMarkup } from './markup';
export { lostDocumentNodes } from './losses';
export { markdownHtml, markdownInventory, markdownPictures } from './markdown-inventory';
export { codeText, linkAddress, MarkupInventory, type FullAddress } from './markup-inventory';
export { plainTextDocument } from './plain';
export { readLegacyMarkdown } from './legacy-cache';
export { documentToWiki, looksLikeWiki, wikiToDocument } from './wiki';
export { documentPanelLabel, localDate, panelLabels } from './walk';
export { adfDocumentComponents, richDocumentComponents } from './json-schema';

export const richDocumentSchema = taskcupPipeline(z.unknown().transform((input, ctx) => {
  const result = checkDocument(input);
  if (result.ok) return result.document;
  ctx.addIssue({code: 'custom', path: result.problem.path, message: result.problem.message,
    params: {documentCode: result.problem.code}, continue: true});
  return z.NEVER;
})).describe('Taskcup rich text document, version 1 (Atlassian Document Format semantics)');

export const plainDocumentTextSchema = z.string().regex(/^[^\0\p{Cs}]*$/u)
  .refine(text => characterLength(text) <= documentLimits.maxText, `Text must contain at most ${documentLimits.maxText} characters`)
  .meta({maxLength: documentLimits.maxText});

export const richTextSchema = <S extends z.ZodType<string>>(text: S) => taskcupUnion([text, richDocumentSchema]);

export const checklistItemIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const checklistItemStateSchema = z.object({state: z.enum(['TODO', 'DONE'])}).strict();
