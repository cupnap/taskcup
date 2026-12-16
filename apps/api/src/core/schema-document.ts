import { z } from 'zod';

type Schema = z.core.$ZodType;
type JsonSchema = Record<string, unknown>;
type Options = { pipes?: 'input' | 'all'; reference?: (schema: Schema) => string | undefined };
type Render = (schema: Schema, property?: boolean) => JsonSchema | undefined;

function definition(schema: Schema) {
  return (schema as z.core.$ZodTypes)._zod.def;
}

function checks(schema: Schema) {
  const def = definition(schema);
  return (schema._zod.traits.has('$ZodCheck') ? [def, ...(def.checks ?? []).map(check => check._zod.def)]
    : (def.checks ?? []).map(check => check._zod.def)) as z.core.$ZodChecks['_zod']['def'][];
}

// These CIDR patterns are part of the published policy schema.
const ipv4Octet = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9][0-9]|[0-9])';
const ipv6Hextet = '[0-9a-fA-F]{1,4}';
const ipv6DottedOctet = '(25[0-5]|(2[0-4]|1{0,1}[0-9]){0,1}[0-9])';
const ipv6DottedTail = String.raw`(${ipv6DottedOctet}\.){3,3}${ipv6DottedOctet}`;
const ipv6Alternatives = [
  `(${ipv6Hextet}:){7,7}${ipv6Hextet}`,
  `(${ipv6Hextet}:){1,7}:`,
  `(${ipv6Hextet}:){1,6}:${ipv6Hextet}`,
  `(${ipv6Hextet}:){1,5}(:${ipv6Hextet}){1,2}`,
  `(${ipv6Hextet}:){1,4}(:${ipv6Hextet}){1,3}`,
  `(${ipv6Hextet}:){1,3}(:${ipv6Hextet}){1,4}`,
  `(${ipv6Hextet}:){1,2}(:${ipv6Hextet}){1,5}`,
  `${ipv6Hextet}:((:${ipv6Hextet}){1,6})`,
  `:((:${ipv6Hextet}){1,7}|:)`,
  'fe80:(:[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]{1,}',
  `::(ffff(:0{1,4}){0,1}:){0,1}${ipv6DottedTail}`,
  `(${ipv6Hextet}:){1,4}:${ipv6DottedTail}`,
];
const cidrPatterns = [
  String.raw`^(?:${ipv4Octet}\.){3}${ipv4Octet}\/(3[0-2]|[12]?[0-9])$`,
  String.raw`^(${ipv6Alternatives.join('|')})\/(12[0-8]|1[01][0-9]|[1-9]?[0-9])$`,
];

function formatPattern(check: z.core.$ZodCheckStringFormatDef) {
  const lineEndings: Record<string,string> = {'\n':'\\n','\r':'\\r','\u2028':'\\u2028','\u2029':'\\u2029'};
  const escape = (literal: string) => literal.replace(/[^A-VX-Za-vx-z0-9]/g,char => lineEndings[char] ?? '\\'+char);
  switch (check.format) {
    case 'regex': return check.pattern?.source;
    case 'starts_with': return '^'+escape((check as z.core.$ZodCheckStartsWithDef).prefix);
    case 'ends_with': return escape((check as z.core.$ZodCheckEndsWithDef).suffix)+'$';
    case 'includes': return escape((check as z.core.$ZodCheckIncludesDef).includes) || '(?:)';
  }
}

function addStringConstraint(result: JsonSchema, key: 'format' | 'pattern', value: string) {
  const group = key === 'format' ? 'anyOf' : 'allOf';
  const existing = result[key];
  const combined = result[group] as JsonSchema[] | undefined;
  if (combined) combined.push({[key]:value});
  else if (existing !== undefined) {
    result[group] = [{[key]:existing},{[key]:value}];
    delete result[key];
  } else result[key] = value;
}

function stringSchema(schema: Schema) {
  const result: JsonSchema = {type:'string'};
  let min = -1;
  let max = Infinity;
  for (const check of checks(schema)) {
    switch (check.check) {
      case 'min_length': result.minLength = min = Math.max(min,check.minimum); break;
      case 'max_length': result.maxLength = max = Math.min(max,check.maximum); break;
      case 'length_equals':
        result.minLength = min = Math.max(min,check.length);
        result.maxLength = max = Math.min(max,check.length);
        break;
      case 'string_format': {
        const format = check.format === 'guid' ? 'uuid' : check.format === 'url' ? 'uri' :
          check.format === 'datetime' ? 'date-time' : check.format;
        if (format === 'base64') result.contentEncoding = 'base64';
        else if (format === 'ip') {
          addStringConstraint(result,'format','ipv4');
          addStringConstraint(result,'format','ipv6');
        } else if (format === 'cidr') {
          for (const pattern of cidrPatterns) addStringConstraint(result,'pattern',pattern);
        } else if (['regex','starts_with','ends_with','includes'].includes(format)) {
          const pattern = formatPattern(check);
          if (pattern) addStringConstraint(result,'pattern',pattern);
        } else if (['uuid','uri','email','date-time','date','time','duration','ipv4','ipv6'].includes(format))
          addStringConstraint(result,'format',format);
        break;
      }
    }
  }
  // A refinement that counts characters instead of UTF-16 units publishes its limit as metadata.
  const declared = z.globalRegistry.get(schema)?.maxLength;
  if (typeof declared === 'number') result.maxLength = Math.min(max,declared);
  return result;
}

function numberSchema(schema: Schema) {
  const result: JsonSchema = {type:'number'};
  for (const check of checks(schema)) {
    switch (check.check) {
      case 'number_format': if (check.format.includes('int')) result.type = 'integer'; break;
      case 'less_than': result[check.inclusive ? 'maximum' : 'exclusiveMaximum'] = check.value; break;
      case 'greater_than': result[check.inclusive ? 'minimum' : 'exclusiveMinimum'] = check.value; break;
      case 'multiple_of': result.multipleOf = check.value; break;
    }
  }
  return result;
}

function plainType(schema: Schema) {
  const {type} = definition(schema);
  return ['boolean','null','number','string'].includes(type) && checks(schema).length === 0 ? type : undefined;
}

function enumValues(schema: z.core.$ZodEnum) {
  return Array.from(schema._zod.values);
}

function literalType(value: unknown) {
  return value === null ? 'null' : typeof value === 'bigint' ? 'integer' : typeof value;
}

function types(values: string[]) {
  const unique = [...new Set(values)];
  return unique.length > 1 ? unique : unique[0];
}

function isSchema(schema: JsonSchema | undefined): schema is JsonSchema {
  return schema !== undefined;
}

function unionSchema(options: readonly Schema[], render: Render): JsonSchema | undefined {
  const primitive = options.map(plainType);
  if (primitive.every(type => type !== undefined)) return {type:types(primitive)};
  const defs = options.map(definition);
  const literals = defs.map(def => def.type === 'literal' && def.values.length === 1 ? def.values : undefined);
  if (literals.every(value => value !== undefined) && options.every(option => !z.globalRegistry.get(option)?.description)) {
    const values = literals.map(([value]) => value);
    return {type:types(values.map(literalType)),enum:[...new Set(values)]};
  }
  if (defs.every(def => def.type === 'enum'))
    return {type:'string',enum:[...new Set(options.flatMap(option => enumValues(option as z.core.$ZodEnum)))]};
  const anyOf = options.map(option => render(option)).filter(isSchema);
  return anyOf.length ? {anyOf} : undefined;
}

function arraySchema(schema: Schema, element: Schema, render: Render) {
  const result: JsonSchema = {type:'array'};
  if (definition(element).type !== 'any') result.items = render(element);
  let min: number | undefined;
  let max: number | undefined;
  let length: number | undefined;
  for (const check of checks(schema)) {
    switch (check.check) {
      case 'min_length': min = check.minimum; break;
      case 'max_length': max = check.maximum; break;
      case 'length_equals': length = check.length; break;
    }
  }
  if (min !== undefined) result.minItems = min;
  if (max !== undefined) result.maxItems = max;
  if (length !== undefined) {
    result.minItems = length;
    result.maxItems = length;
  }
  return result;
}

export function schemaAllowsUndefined(schema: Schema) {
  try { return z.safeParse(schema,undefined).success; }
  catch { return true; }
}

function objectSchema(def: z.core.$ZodObjectDef, render: Render) {
  const properties: JsonSchema = {};
  const required: string[] = [];
  for (const [key,child] of Object.entries(def.shape)) {
    const schema = render(child,true);
    if (!schema) continue;
    properties[key] = schema;
    if (!schemaAllowsUndefined(child)) required.push(key);
  }
  const catchall = def.catchall && definition(def.catchall);
  const passthrough = catchall?.type === 'unknown' && !z.globalRegistry.get(def.catchall!)?.documentCatchall;
  const additionalProperties = passthrough || (catchall !== undefined && catchall.type !== 'never' && render(def.catchall!));
  return {type:'object',properties,...(required.length ? {required} : {}),additionalProperties};
}

function recordSchema(def: z.core.$ZodRecordDef, render: Render) {
  const result: JsonSchema = {type:'object',additionalProperties:render(def.valueType) ?? true};
  const key = definition(def.keyType);
  const keyChecks = checks(def.keyType);
  if (key.type === 'enum') result.propertyNames = {enum:enumValues(def.keyType as z.core.$ZodEnum)};
  else if (key.type === 'string' && keyChecks.length && keyChecks.every(check => !['custom','function'].includes(check.check))) {
    const {type: _type,...constraints} = stringSchema(def.keyType);
    result.propertyNames = constraints;
  }
  return result;
}

function intersectionSchema(left: Schema, right: Schema, render: Render) {
  const allOf = [render(left),render(right)].filter(isSchema).flatMap(schema => {
    if (schema.type !== 'string' && Array.isArray(schema.allOf)) return schema.allOf as JsonSchema[];
    const {additionalProperties,...rest} = schema;
    return additionalProperties === false ? rest : schema;
  });
  return allOf.length ? {allOf} : undefined;
}

function renderDefinition(schema: Schema, render: Render, property: boolean, options: Options): JsonSchema | undefined {
  const def = definition(schema);
  switch (def.type) {
    case 'string': return stringSchema(schema);
    case 'number': return numberSchema(schema);
    case 'null': case 'boolean': return {type:def.type};
    case 'unknown': case 'any': case 'custom': return {};
    case 'never': case 'nan': case 'undefined': return {not:{}};
    case 'date': return {type:'string',format:'date-time'};
    case 'enum': return {type:'string',enum:enumValues(schema as z.core.$ZodEnum)};
    case 'literal': {
      const values = def.values;
      if (values.length !== 1) return {type:types(values.map(literalType)),enum:values};
      return values[0] === null ? {type:'object'} : {type:literalType(values[0]),const:values[0]};
    }
    case 'object': return objectSchema(def,render);
    case 'array': return arraySchema(schema,def.element,render);
    case 'union': return unionSchema(def.options,render);
    case 'intersection': return intersectionSchema(def.left,def.right,render);
    case 'tuple': return {type:'array',minItems:def.items.length,
      ...(!def.rest && {maxItems:def.items.length}),items:def.items.map(item => render(item)).filter(isSchema),
      ...(def.rest && {additionalItems:render(def.rest)})};
    case 'record': return recordSchema(def,render);
    case 'nullable': {
      const type = plainType(def.innerType);
      if (type) return {type:[type,'null']};
      const inner = render(def.innerType);
      return inner && {anyOf:[inner,{type:'null'}]};
    }
    case 'optional': {
      const inner = render(def.innerType,property);
      if (property) return inner;
      return inner ? {anyOf:[{not:{}},inner]} : {};
    }
    case 'default': case 'prefault': return {...render(def.innerType,property),default:def.defaultValue};
    case 'catch': case 'readonly': return render(def.innerType,property);
    case 'nonoptional': {
      let inner = def.innerType;
      let wrapped = definition(inner);
      while (wrapped.type === 'optional') {
        inner = wrapped.innerType;
        wrapped = definition(inner);
      }
      return render(inner,property);
    }
    case 'lazy': return render(def.getter(),property);
    case 'pipe': {
      if (definition(def.in).type === 'transform') return render(def.out,property);
      if (definition(def.out).type === 'transform' || options.pipes !== 'all') return render(def.in,property);
      return {allOf:[render(def.in),render(def.out)].filter(isSchema)};
    }
    default: return undefined;
  }
}

function schemaDescription(schema: Schema): string | undefined {
  const description = z.globalRegistry.get(schema)?.description;
  if (description) return description;
  const def = definition(schema);
  switch (def.type) {
    case 'optional': case 'nullable': case 'default': case 'prefault': case 'catch':
      return schemaDescription(def.innerType);
    case 'pipe':
      if (definition(def.out).type === 'transform') return schemaDescription(def.in);
  }
}

// Keep the published Draft-07 representation for both API descriptions and MCP tools.
export function documentSchema(schema: Schema, options: Options = {}): JsonSchema {
  const active = new Set<Schema>();
  const render: Render = (input,property = false) => {
    const reference = options.reference?.(input);
    if (reference) return {$ref:reference};
    if (active.has(input)) return {};
    active.add(input);
    try {
      const result = renderDefinition(input,render,property,options);
      if (!result) return;
      const description = schemaDescription(input);
      const fallback = z.globalRegistry.get(input)?.default;
      if (description) result.description = description;
      if (fallback !== undefined) result.default = fallback;
      return result;
    } finally {
      active.delete(input);
    }
  };
  return render(schema) ?? {};
}
