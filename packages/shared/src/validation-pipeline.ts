import { z } from 'zod';

const TaskcupPipeline = z.core.$constructor<z.ZodPipe>('TaskcupPipeline', (schema, def) => {
  z.ZodPipe.init(schema, def);
  const parse = schema._zod.parse;
  const transform = def.out._zod.def.type === 'transform';

  function finishTransform(result: z.core.ParsePayload) {
    if (result.issues.length) {
      result.issues = result.issues.map(issue => issue.continue === undefined ? {...issue,continue:true} : issue);
    }
    return result;
  }

  schema._zod.parse = (input, context) => {
    if (context.direction === 'backward') return parse(input,context);
    function finishInput(left: z.core.ParsePayload) {
      if (left.issues.length) {
        // Enclosing refinements must not inspect an untransformed value.
        if (transform && !z.core.util.aborted(left)) {
          left.issues[0] = {...left.issues[0]!,continue:false};
        }
        return left;
      }
      const right = def.out._zod.run(left,context);
      if (!transform) return right;
      // Issues from the transform remain available to an enclosing union.
      return right instanceof Promise ? right.then(finishTransform) : finishTransform(right);
    }
    const left = def.in._zod.run(input,context);
    return left instanceof Promise ? left.then(finishInput) : finishInput(left);
  };
});

export function taskcupPipeline<A extends z.core.$ZodType, B extends z.core.$ZodType>(schema: z.ZodPipe<A,B>) {
  return new TaskcupPipeline(schema.def) as z.ZodPipe<A,B>;
}
