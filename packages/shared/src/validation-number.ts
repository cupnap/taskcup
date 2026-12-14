import { z } from 'zod';

const integerCheck = new z.core.$ZodCheckNumberFormat({check:'number_format', format:'safeint'});
integerCheck._zod.check = payload => {
  if (!Number.isInteger(payload.value)) {
    payload.issues.push({
      code:'invalid_type', expected:'integer', received:'float',
      input:payload.value, continue:true, inst:integerCheck,
    });
  }
};

const finiteCheck = z.check<number>(payload => {
  if (!Number.isFinite(payload.value)) {
    payload.issues.push({code:'custom', input:payload.value, params:{notFinite:true}, message:'Number must be finite', continue:true});
  }
});

function decimalMultiple(value: number, divisor: number) {
  const places = (number: number) => number.toString().split('.')[1]?.length ?? 0;
  const precision = Math.max(places(value),places(divisor));
  const digits = (number: number) => Number.parseInt(number.toFixed(precision).replace('.',''),10);
  return digits(value) % digits(divisor) === 0;
}

// Zod's standard number requires finiteness and its integer check requires safe
// integers. Taskcup schemas opt into those constraints with finite() and safe().
const TaskcupNumber = z.core.$constructor<z.ZodNumber>('TaskcupNumber', (schema, def) => {
  z.ZodNumber.init(schema, def);
  const parse = schema._zod.parse;
  schema._zod.parse = (payload, context) => {
    if (def.coerce) payload.value = Number(payload.value);
    return typeof payload.value === 'number' && !Number.isNaN(payload.value) ? payload : parse(payload, context);
  };
  schema.int = () => schema.check(integerCheck);
  schema.finite = () => schema.check(finiteCheck) as typeof schema;
  schema.safe = () => schema.min(Number.MIN_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
  schema.multipleOf = schema.step = (divisor, params) => {
    const check = new z.core.$ZodCheckMultipleOf({
      check:'multiple_of', value:divisor, ...z.core.util.normalizeParams(params),
    });
    check._zod.check = payload => {
      if (!decimalMultiple(payload.value as number,divisor)) {
        payload.issues.push({code:'not_multiple_of', origin:'number', divisor, input:payload.value, inst:check, continue:true});
      }
    };
    return schema.check(check);
  };
});

export const taskcupNumber = () => new TaskcupNumber({type:'number'});
export const taskcupCoercedNumber = <Input = unknown>() =>
  new TaskcupNumber({type:'number', coerce:true}) as z.ZodCoercedNumber<Input>;
