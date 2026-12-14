import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, pageResultSchema} from '../../common';
import {maxProjectKeyLength, projectKeySchema} from '../projects/schemas';

export const maxProjectKeyPatternLength = 512;

function endOfCharacterClass(pattern: string, start: number) {
  let index = start + (pattern[start + 1] === '^' ? 2 : 1);
  if (pattern[index] === ']') index++;
  for (; index < pattern.length; index++) {
    const character = pattern[index];
    const delimiter = pattern[index + 1];
    if (character === ']') return index;
    if (character === '\\') {
      index++;
    } else if (character === '[' && (delimiter === ':' || delimiter === '=' || delimiter === '.')) {
      const end = pattern.indexOf(delimiter + ']', index + 2);
      if (end !== -1) index = end + 1;
    }
  }
  return pattern.length;
}

export function hasNoNestedRepetition(pattern: string) {
  if (pattern.length > maxProjectKeyPatternLength) return false;
  const groups: boolean[] = [];
  let quantifiedGroup = false;
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === '+' || character === '*' || character === '?' ||
        (character === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(index)))) {
      if (quantifiedGroup) return false;
      if (groups.length) groups[groups.length - 1] = true;
      continue;
    }
    quantifiedGroup = false;
    if (character === '\\') index++;
    else if (character === '[') index = endOfCharacterClass(pattern, index);
    else if (character === '(') {
      groups.push(false);
      if (pattern.startsWith('?:', index + 1)) index += 2;
    } else if (character === ')') {
      quantifiedGroup = groups.pop() ?? false;
      if (quantifiedGroup && groups.length) groups[groups.length - 1] = true;
    }
  }
  return true;
}

export const safePatternSchema = z.string().min(1).max(maxProjectKeyPatternLength)
  .regex(/^[^\0\p{Cs}]*$/u)
  .refine(pattern => !/\(\?(?!:)|\\(?:[1-9]|[kg])/.test(pattern),
    'Use a regular expression without lookarounds, directives or backreferences')
  .refine(hasNoNestedRepetition, 'Regular expressions cannot contain nested quantifiers');

export const projectKeyPolicySchema = z.object({
  projectKeyFormat: z.enum(['letters-and-digits','letters']).default('letters-and-digits'),
  projectKeyPattern: taskcupPipeline(z.string().trim().regex(/^[ -~]+$/).pipe(safePatternSchema)).optional(),
  projectKeyMaxLength: taskcupNumber().int().min(2).max(maxProjectKeyLength),
}).strict();

export type ProjectKeyPolicy = z.infer<typeof projectKeyPolicySchema>;
export const projectKeyConflictSchema = z.object({id:idSchema,key:projectKeySchema}).strict();
export const projectKeyPreviewSchema = pageResultSchema(projectKeyConflictSchema);
export type ProjectKeyConflict = z.infer<typeof projectKeyConflictSchema>;

export function projectKeyExpression(policy: ProjectKeyPolicy) {
  return policy.projectKeyPattern ?? (policy.projectKeyFormat === 'letters' ? '[A-Z]+' : '[A-Z][A-Z0-9]+');
}
