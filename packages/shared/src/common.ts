import { taskcupPipeline } from './validation-pipeline';
import { taskcupCoercedNumber, taskcupNumber } from './validation-number';
import { z } from 'zod';
export const errorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof errorSchema>;
export const idSchema = z.string().guid();
export const externalAuthorSchema=z.object({
  name:z.string().min(1).max(255).regex(/^[^\0\p{Cc}\p{Cs}]*$/u),userId:idSchema.optional(),
});
export type ExternalAuthor=z.infer<typeof externalAuthorSchema>;
export const emailSchema = z.string().trim().max(254).email().toLowerCase();
export const nameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\0]*$/);
export const passwordSchema = z.string().min(10).max(256);

export type Page<T> = { items: T[]; nextCursor: string | null };

const cursorSchema = z
  .string()
  .max(32768)
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
export const pageSchema = z
  .object({
    cursor: cursorSchema.optional(),
    limit: taskcupPipeline(z
      .union([z.string().regex(/^[0-9]+$/), taskcupNumber()])
      .pipe(taskcupCoercedNumber<string | number>().int().min(1).max(100)))
      .default(50),
  })
  .strict();

export const searchPageSchema = pageSchema.extend({
  q: z
    .string()
    .trim()
    .max(254)
    .regex(/^[^\0]*$/)
    .optional(),
});

export const pageResultSchema = <T extends z.ZodTypeAny>(item: T) =>
  z.object({items:z.array(item), nextCursor:z.string().nullable()}).strict();
