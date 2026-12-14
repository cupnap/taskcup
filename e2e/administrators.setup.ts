import { owner, prepareAdministrators, signIn, test } from './fixtures';

test('the first administrator prepares one administrator for every test before they start', async ({playwright, request, baseURL}) => {
  // Account provisioning grows with the suite and runs while other stands use the host.
  test.setTimeout(240_000);
  await signIn(request, owner, baseURL!);
  const guest = await playwright.request.newContext({baseURL});
  try {
    await prepareAdministrators(request, guest, baseURL!);
  } finally {
    await guest.dispose();
  }
});
