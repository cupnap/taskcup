import {z} from 'zod';

// Test URL syntax without changing the value passed to subsequent checks or consumers.
export const urlCheck = z.stringFormat('url', value => URL.canParse(value), {error: 'Invalid url'});

// Published timestamps allow omitted seconds and compact numeric offsets.
const timestamp = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)$/;
const hasDate = (value: string) => z.regexes.date.test(value.slice(0, 10));
export const offsetDateTimeCheck = z.stringFormat('datetime', value => timestamp.test(value) && hasDate(value),
  {error: 'Invalid datetime'});
export const dateTimeCheck = z.stringFormat('datetime', value => value.endsWith('Z') && timestamp.test(value) && hasDate(value),
  {error: 'Invalid datetime'});
const millisecondTimestamp = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d\.\d{3})+Z$/;
const microsecondTimestamp = /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d\.\d{6})+Z$/;
export const preciseDateTimeCheck = (precision: 3 | 6) => {
  const pattern = precision === 3 ? millisecondTimestamp : microsecondTimestamp;
  return z.stringFormat('datetime', value => pattern.test(value) && hasDate(value), {error: 'Invalid datetime'});
};

// Some stored addresses use a scope identifier or a dotted IPv4 tail.
const scopedIpv6 = /^fe80:(?::[0-9a-fA-F]{0,4}){0,4}%[0-9a-zA-Z]+$/;
const mappedIpv6 = /^(?:::(?:ffff(?::0{1,4})?:)?|(?:[0-9a-fA-F]{1,4}:){1,4}:)(?:(?:25[0-5]|(?:2[0-4]|1?[0-9])?[0-9])\.){3}(?:25[0-5]|(?:2[0-4]|1?[0-9])?[0-9])$/;
const isIpv6 = (address: string) => z.regexes.ipv6.test(address) || scopedIpv6.test(address) || mappedIpv6.test(address);
export const ipSchema = z.string().check(z.stringFormat('ip', value => z.regexes.ipv4.test(value) || isIpv6(value),
  {error: 'Invalid ip'}));
export const cidrSchema = z.string().check(z.stringFormat('cidr', value => {
  if (z.regexes.cidrv4.test(value)) return true;
  const slash = value.indexOf('/');
  return slash > 0 && isIpv6(value.slice(0, slash)) && /^(?:12[0-8]|1[01][0-9]|[1-9]?[0-9])$/.test(value.slice(slash + 1));
}, {error: 'Invalid cidr'}));

// PATCH omission leaves the stored value alone. Keep the create default in the documentation.
export const optionalWithoutDefault = <S extends z.ZodType>(schema: z.ZodDefault<S> | z.ZodPrefault<S>) =>
  schema.unwrap().optional().meta({...schema.meta(), default: schema.def.defaultValue});
