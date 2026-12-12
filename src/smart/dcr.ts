// Epic dynamic client registration (docs/superpowers/spikes/2026-12-11-epic-dcr.md): a per-install RS384 key registered
// with the hospital under the shared app's client id, then the jwt-bearer grant for every later token.
import { randomUUID } from 'node:crypto';
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK } from 'jose';
import type { JWK } from 'jose';
import { GaError } from '../config.ts';

export const JWT_BEARER = 'urn:ietf:params:oauth:grant-type:jwt-bearer';

export async function newKey(): Promise<{ priv: JWK; pub: JWK }> {
  const { publicKey, privateKey } = await generateKeyPair('RS384', { extractable: true });
  const pubBase = await exportJWK(publicKey);
  const meta = { kid: await calculateJwkThumbprint(pubBase), alg: 'RS384', use: 'sig' };
  return { priv: { ...(await exportJWK(privateKey)), ...meta }, pub: { ...pubBase, ...meta } };
}

// Never put a response body in an error: the OAuth error code only.
const failure = async (r: Response, what: string): Promise<GaError> => {
  const code = ((await r.json().catch(() => ({}))) as { error?: unknown }).error;
  return new GaError(typeof code === 'string' ? code : `${what}: HTTP ${r.status}`);
};

// The dynamic client id. `accessToken` is the first (public-client) token, which carries system/DynamicClient.register.
export async function register(endpoint: string, accessToken: string, softwareId: string, pub: JWK): Promise<string> {
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ software_id: softwareId, jwks: { keys: [pub] } }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw await failure(r, 'registration');
  const id = ((await r.json().catch(() => ({}))) as { client_id?: unknown }).client_id;
  if (typeof id !== 'string' || !id) throw new GaError('registration returned no client_id');
  return id;
}

export async function jwtBearerGrant(tokenEndpoint: string, clientId: string, priv: JWK): Promise<Record<string, unknown>> {
  const now = Math.floor(Date.now() / 1000);
  const assertion = await new SignJWT({})
    .setProtectedHeader({ alg: 'RS384', kid: priv.kid, typ: 'JWT' })
    .setIssuer(clientId).setSubject(clientId).setAudience(tokenEndpoint)
    .setJti(randomUUID()).setIssuedAt(now).setNotBefore(now).setExpirationTime(now + 240)
    .sign(await importJWK(priv, 'RS384'));
  const r = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({ grant_type: JWT_BEARER, assertion, client_id: clientId }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!r.ok) throw await failure(r, 'token refresh');
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (typeof j.access_token !== 'string' || !j.access_token) throw new GaError('token response lacks access_token');
  return j;
}
