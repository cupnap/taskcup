import {z} from 'zod';

export const indexingLanguages = [
  'russian', 'simple', 'arabic', 'danish', 'dutch', 'english', 'finnish', 'french', 'german', 'hungarian',
  'italian', 'norwegian', 'portuguese', 'romanian', 'spanish', 'swedish', 'turkish',
] as const;
export const indexingLanguageSchema = z.enum(indexingLanguages);
export type IndexingLanguage = z.infer<typeof indexingLanguageSchema>;
