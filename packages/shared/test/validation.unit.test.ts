import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { idSchema, jqlMatchBody, pageSchema, richTextSchema, taskcupNumber, taskcupUnion, validationIssues } from '../src';

describe('shared validation contracts', () => {
  it('rejects an oversized array before visiting its elements', () => {
    let visited = 0;
    const schema = z.array(z.string().superRefine(() => { visited++; })).max(4);
    const result = schema.safeParse(Array(1_000_000).fill('item'));
    expect(result.success).toBe(false);
    if (!result.success) expect(validationIssues(result.error)).toEqual([
      {code:'too_big',path:[],message:'Array must contain at most 4 element(s)'},
    ]);
    expect(visited).toBe(0);
  });

  it('keeps permissive identifiers and explicit integer limits', () => {
    expect(idSchema.parse('12345678-9abc-0def-0123-456789abcdef')).toBe('12345678-9abc-0def-0123-456789abcdef');
    expect(taskcupNumber().parse(Infinity)).toBe(Infinity);
    expect(taskcupNumber().finite().safeParse(Infinity).success).toBe(false);
    const unsafe = Number.MAX_SAFE_INTEGER + 1;
    expect(taskcupNumber().int().parse(unsafe)).toBe(unsafe);
    expect(taskcupNumber().int().safe().safeParse(unsafe).success).toBe(false);
    expect(pageSchema.parse({limit:'5'})).toEqual({limit:5});
  });

  it('retains the document issue from a failed rich-text union', () => {
    const result = z.object({description:richTextSchema(z.string())}).safeParse({description:false});
    expect(result.success).toBe(false);
    if (!result.success) expect(validationIssues(result.error)).toEqual([
      {code:'custom',path:['description'],message:'Expected an object'},
    ]);
  });

  it('names the oversized list inside a union member', () => {
    const record = taskcupUnion([
      z.object({kind:z.literal('build'),issueKeys:z.array(z.string()).max(2)}).strict(),
      z.object({kind:z.literal('deploy'),environment:z.string()}).strict(),
    ]);
    const result = record.safeParse({kind:'build',issueKeys:['A-1','A-2','A-3']});
    expect(result.success).toBe(false);
    if (!result.success) expect(validationIssues(result.error)).toEqual([
      {code:'too_big',path:['issueKeys'],message:'Array must contain at most 2 element(s)'},
    ]);
  });

  it('accepts 100 JQL queries in the match endpoint', () => {
    const input = {issueIds:[], jqls:Array<string>(100).fill('status = Open')};
    expect(jqlMatchBody.parse(input)).toEqual(input);
  });
});
