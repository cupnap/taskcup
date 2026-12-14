import { z } from 'zod';

const joinValues = (values: readonly unknown[], separator = ' | ') =>
  values.map(value => typeof value === 'string' ? `'${value}'` : String(value)).join(separator);

function typeMessage(expected: string, input: unknown) {
  const received = z.core.util.getParsedType(input);
  return received === 'undefined' ? 'Required' : `Expected ${expected}, received ${received}`;
}

function sizeMessage(issue: z.core.$ZodRawIssue<z.core.$ZodIssueTooBig | z.core.$ZodIssueTooSmall>) {
  const small = issue.code === 'too_small';
  const value = small ? issue.minimum : issue.maximum;
  const amount = issue.exact ? 'exactly' : issue.inclusive ? (small ? 'at least' : 'at most')
    : small ? 'more than' : 'less than';
  switch (issue.origin) {
    case 'array': return `Array must contain ${amount} ${value} element(s)`;
    case 'string': return `String must contain ${amount} ${value} character(s)`;
    case 'number':
    case 'bigint':
    case 'date': {
      const type = issue.origin === 'date' ? 'Date' : issue.origin === 'bigint' && !small ? 'BigInt' : 'Number';
      const relation = small ? 'greater than' : issue.origin === 'date' ? 'smaller than' : 'less than';
      const comparison = issue.exact ? 'exactly equal to' : relation + (issue.inclusive ? ' or equal to' : '');
      return `${type} must be ${comparison} ${type === 'Date' ? new Date(Number(value)) : value}`;
    }
    default: return 'Invalid input';
  }
}

export function validationErrorMessage(issue: z.core.$ZodRawIssue): string | undefined {
  switch (issue.code) {
    case 'invalid_type':
      if (issue.expected === 'integer' && issue.received === 'float') return 'Expected integer, received float';
      if (issue.expected === 'date' && issue.received === 'Invalid Date') {
        issue.taskcupCode = 'invalid_date';
        return 'Invalid date';
      }
      return typeMessage(issue.expected === 'record' ? 'object' : issue.expected === 'tuple' ? 'array' : issue.expected, issue.input);
    case 'invalid_value':
      if (issue.schema?._zod.def.type === 'literal') {
        issue.taskcupCode = 'invalid_literal';
        return 'Invalid literal value, expected ' + JSON.stringify(issue.values[0], (_, value:unknown) =>
          typeof value === 'bigint' ? String(value) : value);
      }
      if (typeof issue.input !== 'string' && !(typeof issue.input === 'number' && issue.values.some(v => typeof v === 'number'))) {
        issue.taskcupCode = 'invalid_type';
        return typeMessage(joinValues(issue.values), issue.input);
      }
      issue.taskcupCode = 'invalid_enum_value';
      return `Invalid enum value. Expected ${joinValues(issue.values)}, received '${issue.input}'`;
    case 'invalid_union':
      return issue.discriminator && Array.isArray(issue.options)
        ? 'Invalid discriminator value. Expected ' + joinValues(issue.options)
        : 'Invalid input';
    case 'invalid_format': {
      switch (issue.format) {
        case 'guid': return 'Invalid uuid';
        case 'regex': return 'Invalid';
        case 'starts_with': return `Invalid input: must start with "${'prefix' in issue ? issue.prefix : ''}"`;
        case 'ends_with': return `Invalid input: must end with "${'suffix' in issue ? issue.suffix : ''}"`;
        case 'includes': {
          const message = `Invalid input: must include "${'includes' in issue ? issue.includes : ''}"`;
          const def = issue.inst?._zod.def;
          return def && 'position' in def && typeof def.position === 'number'
            ? `${message} at one or more positions greater than or equal to ${def.position}` : message;
        }
        default: return 'Invalid ' + issue.format;
      }
    }
    case 'unrecognized_keys': return 'Unrecognized key(s) in object: ' + joinValues(issue.keys, ', ');
    case 'too_big':
    case 'too_small': {
      const owner = issue.schema?._zod.def.type;
      if (owner === 'array' && !Array.isArray(issue.input) || owner === 'string' && typeof issue.input !== 'string')
        issue.taskcupSkip = true;
      return sizeMessage(issue);
    }
    case 'not_multiple_of': return `Number must be a multiple of ${issue.divisor}`;
    case 'custom': return 'Invalid input';
  }
}

// Keep default text consistent across the HTTP API, MCP tools and shared forms.
z.config({customError:validationErrorMessage});

export type ValidationIssue = {path:PropertyKey[];code:string;message:string;options?:readonly unknown[]};

function validationIssue(issue: z.core.$ZodIssue, parent: PropertyKey[]): ValidationIssue[] {
  if ('taskcupSkip' in issue && issue.taskcupSkip === true) return [];
  const path = [...parent, ...issue.path];
  if (issue.code === 'invalid_key' && issue.origin === 'record') {
    return issue.issues.flatMap(child => validationIssue(child,path));
  }
  const {message} = issue;
  const annotated = 'taskcupCode' in issue && typeof issue.taskcupCode === 'string' ? issue.taskcupCode : undefined;
  const options = annotated === 'invalid_enum_value' && issue.code === 'invalid_value' ? issue.values : undefined;
  const code = annotated ?? (
    issue.code === 'invalid_format' ? 'invalid_string' :
    issue.code === 'invalid_union' && issue.discriminator ? 'invalid_union_discriminator' :
    issue.code === 'custom' && issue.params?.notFinite === true ? 'not_finite' : issue.code
  );
  return [{path,code,message,...options && {options}}];
}

export function validationIssues(error: z.ZodError): ValidationIssue[] {
  const isArrayBound = (issue: z.core.$ZodIssue) =>
    (issue.code === 'too_big' || issue.code === 'too_small') && issue.origin === 'array';
  const bounds = new Map<string,z.core.$ZodIssue[]>();
  for (const issue of error.issues) {
    if (!isArrayBound(issue)) continue;
    const key = JSON.stringify(issue.path);
    const group = bounds.get(key);
    if (group) group.push(issue);
    else bounds.set(key,[issue]);
  }
  if (!bounds.size) return error.issues.flatMap(issue => validationIssue(issue,[]));
  // Report length constraints before any diagnostics about elements.
  const ordered: z.core.$ZodIssue[] = [];
  for (const issue of error.issues) {
    for (let depth = 0; depth <= issue.path.length; depth++) {
      const key = JSON.stringify(issue.path.slice(0,depth));
      const group = bounds.get(key);
      if (group) {
        ordered.push(...group);
        bounds.delete(key);
      }
    }
    if (!isArrayBound(issue)) ordered.push(issue);
  }
  return ordered.flatMap(issue => validationIssue(issue,[]));
}
