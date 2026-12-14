import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import { idSchema, pageSchema } from '../../common';

const source = z.string().max(8192).regex(/^[^\0]*$/);
const batch = <T extends z.ZodTypeAny>(item: T, max = 20) => z.array(item).min(1).max(max);
export const jqlParseBody = z.object({queries: batch(source)}).strict();
export const jqlParseQuery = z.object({
  validation: z.enum(['strict', 'warn', 'none']).default('strict'),
}).strict();
export const jqlSanitizeBody = z.object({
  queries: batch(z.object({query: source, accountId: idSchema.nullish()}).strict()),
}).strict();
export const jqlMatchBody = z.object({
  issueIds: z.array(idSchema).max(5000),
  jqls: batch(source, 100),
}).strict();
export const jqlMatchResult = z.object({
  matches: z.array(z.object({matchedIssues: z.array(idSchema), errors: z.array(z.string())})),
});
export const jqlConvertBody = z.object({queryStrings: batch(source)}).strict();
export const jqlReferenceBody = z.object({
  projectIds: z.array(idSchema).max(100).optional(),
  includeCollapsedFields: z.boolean().default(false),
}).strict();
export const jqlReferenceQuery = z.object({}).strict();
const prefix = z.string().max(254).regex(/^[^\0]*$/);
export const jqlAutocompleteQuery = z.object({
  fieldName: z.string().min(1).max(128).regex(/^[^\0]*$/),
  fieldValue: prefix.optional(),
  predicateName: taskcupPipeline(taskcupPipeline(z.string().max(6).transform(name => name.toUpperCase()))
    .pipe(z.enum(['AFTER','BEFORE','BY','DURING','ON','FROM','TO']))).optional(),
  predicateValue: prefix.optional(),
  maxResults: pageSchema.shape.limit,
  cursor: pageSchema.shape.cursor,
}).strict().refine(({predicateName, predicateValue, fieldValue}) =>
  predicateName ? fieldValue === undefined : predicateValue === undefined);

const jqlField = z.object({
  name: z.string(),
  encodedName: z.string(),
  property: z.array(z.object({entity: z.string(), key: z.string(), path: z.string()})).optional(),
});
const literal = z.object({value: z.string(), encodedValue: z.string()});
const fn = z.object({function: z.string(), arguments: z.array(z.string()), encodedOperand: z.string()});
type Element = z.infer<typeof literal> | z.infer<typeof fn>;
const list = z.object({encodedOperand: z.string(), values: z.array(taskcupUnion([literal, fn]))});
const operand = taskcupUnion([literal, fn, list]);
const predicate = z.object({
  field: jqlField, operator: z.string(), operand: operand.optional(),
  predicates: z.array(z.object({operator: z.string(), operand})).optional(),
});
export type JqlOperand = Element | z.infer<typeof list>;
export type JqlClause = z.infer<typeof predicate> |
  {operator: 'and' | 'or'; clauses: JqlClause[]} | {operator: 'not'; clause: JqlClause};
const nestedClause = z.object({operator: z.string()}).passthrough()
  .describe('A comparison or logical clause with the same structure as where.');
const clause = taskcupUnion([
  predicate, z.object({operator: z.enum(['and','or']), clauses: z.array(nestedClause)}),
  z.object({operator: z.literal('not'), clause: nestedClause}),
]);
export const jqlStructure = z.object({
  where: clause.optional(),
  orderBy: z.object({fields: z.array(z.object({
    field: jqlField, direction: z.enum(['asc','desc']), nulls: z.enum(['first','last']).optional(),
  }))}).optional(),
});
export type JqlStructure = Omit<z.infer<typeof jqlStructure>,'where'> & {where?: JqlClause};
export const jqlParseResult = z.object({
  queries: z.array(z.object({
    query: source, structure: jqlStructure.optional(), errors: z.array(z.string()).optional(),
    warnings: z.array(z.string()).optional(),
  })),
});
export const jqlSanitizeResult = z.object({
  queries: z.array(z.object({
    initialQuery: source, sanitizedQuery: z.string().optional(), accountId: idSchema.nullish(),
    errors: z.object({errorMessages: z.array(z.string()), errors: taskcupRecord(z.string(), z.string())}).optional(),
  })),
});
export const jqlConvertResult = z.object({
  queryStrings: z.array(z.string()),
  queriesWithUnknownUsers: z.array(z.object({originalQuery: source, convertedQuery: z.string()})),
});
const referenceValue = z.object({value: z.string(), displayName: z.string()});
export const jqlReferenceResult = z.object({
  visibleFieldNames: z.array(referenceValue.extend({
    cfid: z.string().optional(),
    operators: z.array(z.string()),
    searchable: z.literal('true'),
    orderable: z.enum(['true','false']),
    auto: z.enum(['true','false']),
    types: z.array(z.string()),
  })),
  visibleFunctionNames: z.array(referenceValue.extend({isList: z.enum(['true','false'])})),
  jqlReservedWords: z.array(z.string()),
});
export const jqlAutocompleteResult = z.object({
  results: z.array(referenceValue),
  nextCursor: z.string().nullable(),
});
