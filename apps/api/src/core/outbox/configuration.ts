export function positiveInteger(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 2147483647)
    throw Error('Invalid ' + name);
  return value;
}

export const timeoutMs = positiveInteger;

export function retentionDays(name: string, fallback: number) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(value) || value < 0) throw Error('Invalid ' + name);
  return value;
}
