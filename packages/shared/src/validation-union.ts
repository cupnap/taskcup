import { z } from 'zod';

// An oversized array stops its own branch early, but the input still has the right type.
const oversizedArray = (issue: z.core.$ZodRawIssue) => issue.code === 'too_big' && issue.origin === 'array';

function chooseBranch(branches: z.core.ParsePayload[], input: z.core.ParsePayload,
  schema: z.ZodUnion, context: z.core.ParseContextInternal) {
  const valid = branches.find(branch => branch.issues.length === 0);
  if (valid) return valid;
  // When several branches match the input type but fail a constraint, the
  // first branch supplies the validation details.
  const matchingType = branches.find(branch => branch.issues.every(issue => issue.continue === true || oversizedArray(issue)));
  if (matchingType) return matchingType;
  input.issues.push({
    code:'invalid_union', input:input.value, inst:schema,
    errors:branches.map(branch => branch.issues.map(issue => z.core.util.finalizeIssue(issue,context,z.config()))),
  });
  return input;
}

const TaskcupUnion = z.core.$constructor<z.ZodUnion>('TaskcupUnion', (schema, def) => {
  z.ZodUnion.init(schema, def);
  const parse = schema._zod.parse;
  schema._zod.parse = (input, context) => {
    if (def.options.length < 2 || context.direction === 'backward') return parse(input, context);
    const branches: (z.core.ParsePayload | Promise<z.core.ParsePayload>)[] = [];
    let pending = false;
    for (const option of def.options) {
      const branch = option._zod.run({value:input.value,issues:[]},context);
      branches.push(branch);
      if (branch instanceof Promise) pending = true;
      else if (branch.issues.length === 0) {
        if (!pending) return branch;
        break;
      }
    }
    if (!pending) return chooseBranch(branches as z.core.ParsePayload[],input,schema,context);
    return Promise.all(branches.map(branch => Promise.resolve(branch)))
      .then(results => chooseBranch(results,input,schema,context));
  };
});

export const taskcupUnion = <const T extends readonly z.core.$ZodType[]>(options: T) =>
  new TaskcupUnion({type:'union',options}) as z.ZodUnion<T>;
