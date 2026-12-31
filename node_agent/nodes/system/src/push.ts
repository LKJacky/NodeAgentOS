// Web Push: the two standards a sender has to speak, written on node:crypto rather than taken from
// a package — the whole of it is about a hundred lines and no dependency to keep an eye on.
//
//   RFC 8292 (VAPID) is who is sending. One long-lived P-256 pair per deployment; its public half is
//   what the browser pinned when it subscribed (`applicationServerKey`), its private half signs a
//   short-lived JWT for the push service in the `Authorization: vapid t=…, k=…` header.
//
//   RFC 8291 on RFC 8188 (`aes128gcm`) is what is sent. The payload is sealed to the browser's own
//   key: an ephemeral ECDH agreement with the subscription's `p256dh`, mixed by HKDF with its `auth`
//   secret into a CEK and a nonce, then AES-128-GCM. The push service in between — FCM, autopush,
//   APNs — forwards bytes it cannot read.
//
// Nothing here knows about tenants, files or HTTP routes: a subscription in, a body out, a status
// back. Who may subscribe and what is sent live one file up (`notifications.ts`).
import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  createSign,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

/** One browser's push subscription, as PushManager.toJSON() hands it over. */
export type PushSubscription = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};

/** A VAPID key pair, raw and base64url: public is the 65-byte point, private the 32-byte scalar. */
export type VapidKeys = { publicKey: string; privateKey: string };

/** What the service worker turns into a Notification. */
export type PushMessage = {
  title?: string;
  body?: string;
  tag?: string;
  url?: string;
};

/** The one thing `sendPush` asks of the network: `fetch`, or a stand-in in a test. */
export type PushFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: Uint8Array },
) => Promise<{ status: number }>;

/** How long the push service keeps a message for a device that is offline. One day: a notification
 *  that arrives after a week is about a moment that is gone. */
const PUSH_TTL = 24 * 60 * 60;

/** The largest payload a single aes128gcm record carries: 4096 minus the record header and the 0x02
 *  delimiter, rounded down to a comfortable ceiling. */
const MAX_PUSH_BYTES = 3800;

/** A fresh P-256 pair. The public half is what the browser pins; the private half never leaves. */
export function newVapid(): VapidKeys {
  const curve = createECDH('prime256v1');
  curve.generateKeys();
  return {
    publicKey: curve.getPublicKey().toString('base64url'),
    privateKey: curve.getPrivateKey().toString('base64url'),
  };
}

/** The private key as node:crypto wants it for signing: a JWK with the public half beside it. */
function signingKey(vapid: VapidKeys) {
  const pub = Buffer.from(vapid.publicKey, 'base64url');
  return createPrivateKey({
    key: {
      kty: 'EC',
      crv: 'P-256',
      x: pub.subarray(1, 33).toString('base64url'),
      y: pub.subarray(33, 65).toString('base64url'),
      d: Buffer.from(vapid.privateKey, 'base64url').toString('base64url'),
    },
    format: 'jwk',
  });
}

/** The `vapid t=…` token for one endpoint (RFC 8292 §2): ES256 over {aud, exp, sub}. `aud` is the
 *  endpoint's origin — the push service's own — and `exp` is at most 24 hours away; twelve is the
 *  usual compromise between a clock that is off and a token that outlives its use. */
export function vapidToken(
  endpoint: string,
  vapid: VapidKeys,
  subject: string,
  now = Date.now(),
): string {
  const header = Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })).toString('base64url');
  const claims = Buffer.from(
    JSON.stringify({
      aud: new URL(endpoint).origin,
      exp: Math.floor(now / 1000) + 12 * 60 * 60,
      sub: subject,
    }),
  ).toString('base64url');
  const input = `${header}.${claims}`;
  const signer = createSign('sha256');
  signer.update(input);
  signer.end();
  // JWS wants R||S (64 bytes), not the DER node signs with by default.
  const signature = signer.sign({ key: signingKey(vapid), dsaEncoding: 'ieee-p1363' });
  return `${input}.${signature.toString('base64url')}`;
}

/** Seal one payload for one browser (RFC 8291 §3) and return the complete aes128gcm body: the
 *  record header (salt, size, key id) followed by the ciphertext and its tag. */
export function seal(
  p256dh: string,
  auth: string,
  payload: Buffer,
  options: { salt?: Buffer; privateKey?: Buffer } = {},
): Buffer {
  if (payload.length > MAX_PUSH_BYTES) throw new Error('push payload is too large');
  const uaPublic = Buffer.from(p256dh, 'base64url');
  const authSecret = Buffer.from(auth, 'base64url');

  // The ephemeral key of this one message: its public half travels in the record header.
  const curve = createECDH('prime256v1');
  if (options.privateKey !== undefined) curve.setPrivateKey(options.privateKey);
  else curve.generateKeys();
  const asPublic = curve.getPublicKey();
  const shared = curve.computeSecret(uaPublic);

  // IKM = HKDF(auth_secret, ECDH, "WebPush: info\0" || ua_public || as_public)
  const ikm = Buffer.from(
    hkdfSync(
      'sha256',
      shared,
      authSecret,
      Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]),
      32,
    ),
  );
  const salt = options.salt ?? randomBytes(16);
  // CEK and nonce come from the same IKM and salt under two labels (RFC 8188 §2.2-2.3).
  const cek = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16),
  );
  const nonce = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12),
  );

  // One record, and 0x02 after the payload marks it as the last one (RFC 8188 §2).
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([payload, Buffer.from([2])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  const header = Buffer.concat([salt, size, Buffer.from([asPublic.length]), asPublic]);
  return Buffer.concat([header, ciphertext]);
}

/** A push subscription as a browser sent it, or null when it is not one. Only an https endpoint with
 *  a P-256 p256dh point and an auth secret is accepted: a browser never produces anything else. */
export function readSubscription(value: unknown): PushSubscription | null {
  if (value === null || typeof value !== 'object') return null;
  const { endpoint, keys } = value as { endpoint?: unknown; keys?: unknown };
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.length > 2048) return null;
  try {
    if (new URL(endpoint).protocol !== 'https:') return null;
  } catch {
    return null;
  }
  if (keys === null || typeof keys !== 'object') return null;
  const { p256dh, auth } = keys as { p256dh?: unknown; auth?: unknown };
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return null;
  const point = Buffer.from(p256dh, 'base64url');
  const secret = Buffer.from(auth, 'base64url');
  if (point.length !== 65 || point[0] !== 4) return null;
  if (secret.length < 16 || secret.length > 32) return null;
  return { endpoint, keys: { p256dh, auth } };
}

/** What one send did to one subscription: a status, and whether that status says "forget me". */
export type PushOutcome = { status: number; gone: boolean };

/** Send one message to one subscription. Throws only when the network is; a push service's refusal is
 *  a status. 404 and 410 mean the subscription is gone for good and the caller should forget it. */
export async function sendPush(
  fetcher: PushFetch,
  subscription: PushSubscription,
  message: PushMessage,
  vapid: VapidKeys,
  subject: string,
  options: { ttl?: number; now?: number } = {},
): Promise<PushOutcome> {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  const headers: Record<string, string> = {
    TTL: String(options.ttl ?? PUSH_TTL),
    'Content-Encoding': 'aes128gcm',
    'Content-Type': 'application/octet-stream',
    Authorization: `vapid t=${vapidToken(subscription.endpoint, vapid, subject, options.now)}, k=${vapid.publicKey}`,
  };
  const answer = await fetcher(subscription.endpoint, {
    method: 'POST',
    headers,
    body: seal(subscription.keys.p256dh, subscription.keys.auth, payload),
  });
  return { status: answer.status, gone: answer.status === 404 || answer.status === 410 };
}
