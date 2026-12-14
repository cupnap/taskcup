import {agentActionFieldLimits, type AgentActionField} from '@taskcup/shared';
import {AiActionFailure} from '../ai';

type Scalar = string | number | boolean | null;
type Step = {key: string} | {index: number} | {each: true};

// JSON with an optional byte order mark, or newline-delimited JSON read as a list of records.
export function actionBody(text: string): unknown {
  const body = text.replace(/^﻿/, '');
  try { return JSON.parse(body) as unknown; } catch { /* newline-delimited JSON below */ }
  const lines = body.split(/\r?\n/).filter(line => line.trim());
  try {
    if (lines.length) return lines.map(line => JSON.parse(line) as unknown);
  } catch { /* not JSON */ }
  throw new AiActionFailure(false);
}

const steps = (path: string): Step[] => [...path.slice(1).matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)|\[(\d+|\*)\]/g)]
  .map(([, key, index]) => key !== undefined ? {key} : index === '*' ? {each: true} : {index: Number(index)});

const scalar = (value: unknown): Scalar =>
  value === null || ['string', 'number', 'boolean'].includes(typeof value) ? value as Scalar : null;

function select(value: unknown, path: Step[], position: number): Scalar | Scalar[] {
  if (position === path.length) return scalar(value);
  const step = path[position]!;
  if ('each' in step)
    return Array.isArray(value) ? value.slice(0, agentActionFieldLimits.items).map(item => select(item, path, position + 1) as Scalar) : null;
  if ('index' in step) return Array.isArray(value) && step.index < value.length ? select(value[step.index], path, position + 1) : null;
  return value && typeof value === 'object' && !Array.isArray(value) && Object.hasOwn(value, step.key)
    ? select((value as Record<string, unknown>)[step.key], path, position + 1) : null;
}

export const actionFields = (fields: readonly AgentActionField[], body: unknown) =>
  Object.fromEntries(fields.map(({name, path}) => [name, select(body, steps(path), 0)]));
