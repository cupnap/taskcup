import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';

export const graphRequestSchema=z.object({
  query:z.string().trim().min(1).max(16000),
  operationName:z.string().max(128).regex(/^[_A-Za-z][_A-Za-z0-9]*$/).nullish(),
  variables:taskcupRecord(z.string(), z.unknown()).nullish(),
}).strict();
export const graphResultSchema=z.object({
  data:taskcupRecord(z.string(), z.unknown()).nullable(),
}).strict();
export const graphSchemaResponse=z.object({schema:z.string()}).strict();

export type GraphRequest=z.infer<typeof graphRequestSchema>;
export type GraphResult=z.infer<typeof graphResultSchema>;
