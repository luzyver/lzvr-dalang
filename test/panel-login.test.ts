import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

it.each([true, false])('keeps the initial email availability (%s) until the session ends', async email => {
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('localStorage', { getItem: () => null, removeItem() {} });
  const fetch = vi.fn(async () => Response.json({ email, bypass: false }));
  vi.stubGlobal('fetch', fetch);
  const auth = await import('../public/js/session.js' as string);
  auth.session.value = 'checking';
  auth.bootSession();
  await vi.waitFor(() => expect(auth.session.value).toBe('out'));
  expect(auth.loginMethods.value).toMatchObject({ email });
  expect(fetch).toHaveBeenCalledTimes(1);
  auth.showLogin();
  expect(auth.loginMethods.value).toBeNull();
});

it.each([
  [401, 'Wrong token'], [403, 'Wrong token'], [429, 'Too many attempts'],
  [500, 'Could not verify your account'], [503, 'Could not verify your account'],
] as const)('distinguishes a token check returning %i from other login failures', async (status, message) => {
  vi.stubGlobal('innerWidth', 1440);
  vi.stubGlobal('fetch', async () => new Response(null, { status }));
  // @ts-expect-error The panel modules are plain JavaScript.
  const { checkLoginToken } = await import('../public/js/login.js');
  await expect(checkLoginToken('test-token')).rejects.toThrow(message);
});
