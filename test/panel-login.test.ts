import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => vi.unstubAllGlobals());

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
