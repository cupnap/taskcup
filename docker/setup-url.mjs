const origin = new URL(process.env.APP_ORIGIN);
const response = await fetch('http://127.0.0.1:3000/api/auth/setup', {signal: AbortSignal.timeout(5_000)})
  .catch(() => undefined);

if (response?.ok) {
  const {required, webSetupEnabled} = await response.json();
  if (required && webSetupEnabled) {
    const setup = new URL('/setup', origin);
    setup.hash = new URLSearchParams({code: process.env.TASKCUP_SETUP_CODE}).toString();
    console.log(`Open this private link to create the first administrator\n${setup.href}`);
  } else {
    console.log(origin.origin);
    if (required) console.log('Web setup is disabled. Run make create-admin, or make env-upgrade to add a missing setup code.');
  }
} else {
  console.log(origin.origin);
}
