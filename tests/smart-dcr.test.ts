import { afterEach, expect, test, vi } from 'vitest';
import { jwtBearerGrant, newKey } from '../src/smart/dcr.ts';

afterEach(() => vi.unstubAllGlobals());

const reply = (body: string, status = 200) => vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status })));

test('a 200 reply without a usable access_token is a clear error, never stored as a token', async () => {
  const { priv } = await newKey();
  reply('<html>maintenance</html>');
  await expect(jwtBearerGrant('https://h.example/token', 'dyn', priv)).rejects.toThrow(/^token response lacks access_token$/);
  reply(JSON.stringify({ token_type: 'Bearer', patient: 'p' }));
  await expect(jwtBearerGrant('https://h.example/token', 'dyn', priv)).rejects.toThrow(/^token response lacks access_token$/);
  reply(JSON.stringify({ access_token: 'at', patient: 'p' }));
  await expect(jwtBearerGrant('https://h.example/token', 'dyn', priv)).resolves.toMatchObject({ access_token: 'at' });
});
