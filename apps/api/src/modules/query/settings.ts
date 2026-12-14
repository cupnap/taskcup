// PostgreSQL timeouts and Node timers both use signed 32-bit millisecond values.
export function querySetting(name: string, fallback: number, max = 2_147_483_647) {
  const value = Number(process.env[name] ?? fallback);
  return Number.isSafeInteger(value) && value > 0 && value <= max ? value : fallback;
}
