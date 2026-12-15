export const demoMode = () => process.env.TASKCUP_DEMO === '1';
export const demoSessionCookie = () => process.env.COOKIE_SECURE === 'false' ? 'taskcup_demo' : '__Host-taskcup_demo';

function boundedInteger(key: string, fallback: number, min: number, max: number) {
  const configured = process.env[key];
  const value = configured === undefined ? fallback : Number(configured);
  if (!Number.isInteger(value) || value < min || value > max)
    throw Error(`${key} must be an integer between ${min} and ${max}`);
  return value;
}

export const demoSettings = () => ({
  capacity: boundedInteger('TASKCUP_DEMO_CAPACITY', 600, 1, 5000),
  idleSeconds: boundedInteger('TASKCUP_DEMO_IDLE_SECONDS', 1800, 1, 43_200),
  lifetimeSeconds: boundedInteger('TASKCUP_DEMO_LIFETIME_SECONDS', 43_200, 1, 43_200),
  perAddress: boundedInteger('TASKCUP_DEMO_PER_ADDRESS', 120, 1, 1000),
  perMinute: boundedInteger('TASKCUP_DEMO_STARTS_PER_MINUTE', 180, 1, 1000),
  writes: boundedInteger('TASKCUP_DEMO_WRITES', 120, 1, 200),
});
