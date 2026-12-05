import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export function identityProof(token, challenge, runtimeId, instanceId) {
  return createHmac('sha256', token).update(`${challenge}:${runtimeId}:${instanceId}`).digest('hex');
}

// A challenge proves knowledge of the profile secret before it is sent to an
// advertised port. The random challenge is correlation, not an authorization.
export async function verifyEndpointIdentity(endpoint, timeoutMs = 3000) {
  if (!endpoint?.runtimeId || !endpoint?.instanceId || !endpoint?.rpcToken) throw Object.assign(new Error('Local service identity is unavailable.'), { code: 'LOCAL_SERVER_UNAVAILABLE', transportFailure: true });
  const url = new URL(endpoint.url || `http://${endpoint.host}:${endpoint.port}/`);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw Object.assign(new Error('Local service identity is invalid.'), { code: 'LOCAL_SERVER_UNAVAILABLE', transportFailure: true });
  const challenge = randomUUID();
  try {
    const response = await fetch(new URL('/__cospace/identity', url), { headers: { 'x-cospace-challenge': challenge }, signal: AbortSignal.timeout(timeoutMs) });
    const body = await response.json();
    const proof = typeof body.proof === 'string' && /^[0-9a-f]{64}$/.test(body.proof) ? Buffer.from(body.proof, 'hex') : Buffer.alloc(0);
    const expected = Buffer.from(identityProof(endpoint.rpcToken, challenge, endpoint.runtimeId, endpoint.instanceId), 'hex');
    if (!response.ok || body.runtimeId !== endpoint.runtimeId || body.instanceId !== endpoint.instanceId || proof.length !== expected.length || !timingSafeEqual(proof, expected)) throw new Error('Identity mismatch');
  } catch { throw Object.assign(new Error('Local service identity could not be verified.'), { code: 'LOCAL_SERVER_UNAVAILABLE', transportFailure: true }); }
}
