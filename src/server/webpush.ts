/**
 * Cloudflare Worker-safe Web Push (RFC 8291 aes128gcm + VAPID ES256).
 * Uses only Web Crypto API and fetch — no Node crypto / tty dependencies.
 */

export interface PushSubscriptionLike {
  endpoint: string;
  keys?: { p256dh?: string; auth?: string };
}

const textEncoder = new TextEncoder();
const PKCS8_P256_PREFIX = new Uint8Array(
  Buffer.from('3041020100301306072a8648ce3d020106082a8648ce3d030107042730250201010420', 'hex')
);

let vapidSubject = '';
let vapidPublicKey = '';
let vapidPrivateKeyBytes: Uint8Array | null = null;

function fromB64url(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64'));
}

function toB64url(value: Uint8Array | ArrayBuffer | string): string {
  return Buffer.from(value as any).toString('base64url');
}

function buf(value: Uint8Array): BufferSource {
  return value as unknown as BufferSource;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function configureWebPush(subject: string, publicKey: string, privateKey: string): boolean {
  vapidSubject = subject || '';
  vapidPublicKey = publicKey || '';
  try {
    const raw = fromB64url(privateKey);
    vapidPrivateKeyBytes = raw.length === 32 ? concat(PKCS8_P256_PREFIX, raw) : null;
  } catch {
    vapidPrivateKeyBytes = null;
  }
  return isWebPushConfigured();
}

export function isWebPushConfigured(): boolean {
  return !!vapidPublicKey && !!vapidSubject && !!vapidPrivateKeyBytes;
}

export function getVapidPublicKey(): string {
  return vapidPublicKey;
}

async function createVapidAuthHeader(endpoint: string): Promise<string> {
  if (!vapidPrivateKeyBytes) throw new Error('VAPID private key is not configured.');
  const audience = new URL(endpoint).origin;
  const header = toB64url(textEncoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toB64url(textEncoder.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: vapidSubject,
  })));
  const privateKey = await crypto.subtle.importKey(
    'pkcs8', buf(vapidPrivateKeyBytes), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']
  );
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' }, privateKey, buf(textEncoder.encode(`${header}.${payload}`))
  );
  return `vapid t=${header}.${payload}.${toB64url(new Uint8Array(signature))}, k=${vapidPublicKey}`;
}

async function encryptPayload(payload: string, p256dh: string, auth: string): Promise<Uint8Array> {
  const subscriberPublicBytes = fromB64url(p256dh);
  const authSecret = fromB64url(auth);
  const subscriberKey = await crypto.subtle.importKey(
    'raw', buf(subscriberPublicBytes), { name: 'ECDH', namedCurve: 'P-256' }, false, []
  );
  const ecdh = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const localPublic = new Uint8Array(await crypto.subtle.exportKey('raw', ecdh.publicKey));
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: subscriberKey }, ecdh.privateKey, 256)
  );

  // RFC 8291 §3.4: ikm = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public)
  const info = concat(textEncoder.encode('WebPush: info\0'), subscriberPublicBytes, localPublic);
  const sharedKey = await crypto.subtle.importKey('raw', buf(sharedSecret), 'HKDF', false, ['deriveBits']);
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: buf(authSecret), info: buf(info) }, sharedKey, 256)
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikm = await crypto.subtle.importKey('raw', buf(secret), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const aesKey = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(textEncoder.encode('Content-Encoding: aes128gcm\0')) },
    ikm, { name: 'AES-GCM', length: 128 }, false, ['encrypt']
  );
  const nonce = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: buf(salt), info: buf(textEncoder.encode('Content-Encoding: nonce\0')) },
      ikm, 96
    )
  );

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  const header = concat(salt, rs, new Uint8Array([localPublic.length]), localPublic);
  // Final (and only) aes128gcm record ends with the 0x02 padding delimiter.
  const plaintext = concat(textEncoder.encode(payload), new Uint8Array([2]));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: buf(nonce) }, aesKey, buf(plaintext)));
  return concat(header, ciphertext);
}

export async function sendWebPush(
  subscription: PushSubscriptionLike,
  payload: string,
  timeoutMs = 8000
): Promise<number> {
  if (!isWebPushConfigured()) throw new Error('Web push is not configured.');
  const endpoint = String(subscription?.endpoint || '');
  const p256dh = String(subscription?.keys?.p256dh || '');
  const auth = String(subscription?.keys?.auth || '');
  if (!endpoint || !p256dh || !auth) throw new Error('Invalid push subscription.');

  const authorization = await createVapidAuthHeader(endpoint);
  const body = await encryptPayload(payload, p256dh, auth);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: authorization,
        'Content-Encoding': 'aes128gcm',
        'Content-Type': 'application/octet-stream',
        TTL: '120',
        Urgency: 'high',
      },
      body: body as unknown as BodyInit,
      signal: controller.signal,
    });
    if (!response.ok) {
      const error: any = new Error(`Push service returned HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.status;
  } finally {
    clearTimeout(timer);
  }
}
