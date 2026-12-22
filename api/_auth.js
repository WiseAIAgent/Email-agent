const crypto = require('crypto');
const { Redis } = require('@upstash/redis');
const { createClerkClient, verifyToken } = require('@clerk/backend');

const redis = new Redis({
  url: process.env.UPSTASH_REDIS_REST_URL,
  token: process.env.UPSTASH_REDIS_REST_TOKEN,
});

const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });

// Valid Clerk token, but the user is not registered as a client
const FORBIDDEN = { type: 'forbidden' };
const LOCKED = { type: 'locked' };
// Assigned to a client that the admin has deactivated: no data at all
const DEACTIVATED = { type: 'deactivated' };
const CLIENT_ID_RE = /^client_[\w-]+$/;

const ADMIN_MAX_FAILS = 10;
const ADMIN_LOCK_SECONDS = 15 * 60;

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function clientIp(req) {
  return req.headers['x-real-ip']
    || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
    || req.socket?.remoteAddress
    || 'unknown';
}

async function countHit(key, windowSeconds) {
  const n = await redis.incr(key);
  if (n === 1) await redis.expire(key, windowSeconds);
  return n;
}

// Returns false once `limit` requests from this IP were made within the window
async function rateLimit(req, name, limit, windowSeconds) {
  const n = await countHit(`rl:${name}:${clientIp(req)}`, windowSeconds);
  if (n === limit + 1) await logSecurityEvent('rate_limited', req, { limiter: name });
  return n <= limit;
}

async function logSecurityEvent(type, req, extra = {}) {
  const entry = JSON.stringify({
    ts: new Date().toISOString(),
    type,
    ip: clientIp(req),
    path: req.url,
    ua: String(req.headers['user-agent'] || '').slice(0, 200),
    ...extra,
  });
  console.warn('[security]', entry);
  try {
    await redis.lpush('security_log', entry);
    await redis.ltrim('security_log', 0, 999);
  } catch {}
}

async function checkAdminSecret(req, secret) {
  const failKey = `auth_fail:admin:${clientIp(req)}`;
  const fails = (await redis.get(failKey)) || 0;
  if (fails >= ADMIN_MAX_FAILS) return LOCKED;

  const expected = process.env.ADMIN_SECRET;
  if (expected && safeEqual(secret, expected)) return { type: 'admin', clientId: 'all' };

  const n = await countHit(failKey, ADMIN_LOCK_SECONDS);
  await logSecurityEvent(n >= ADMIN_MAX_FAILS ? 'admin_lockout' : 'admin_login_failed', req, { attempt: n });
  return null;
}

async function getAuthContext(req) {
  const adminSecret = req.headers['x-admin-secret'];
  if (adminSecret) return checkAdminSecret(req, adminSecret);

  const authHeader = req.headers['authorization'];
  if (authHeader?.startsWith('Bearer ')) {
    let payload;
    try {
      payload = await verifyToken(authHeader.slice(7), { secretKey: process.env.CLERK_SECRET_KEY });
    } catch {
      return null;
    }
    // The client is assigned by hand in the Clerk dashboard (public metadata clientId), never by email:
    // anyone can sign up with any address, verified or not. Users cannot change their own public metadata.
    const user = await clerkClient.users.getUser(payload.sub);
    const clientId = user.publicMetadata?.clientId;
    const client = typeof clientId === 'string' && CLIENT_ID_RE.test(clientId)
      ? await redis.get(`client:${clientId}`)
      : null;
    if (!client || client.id !== clientId) {
      await logSecurityEvent('client_not_registered', req, { userId: payload.sub });
      return FORBIDDEN;
    }
    if (client.active === false) return DEACTIVATED;
    return { type: 'client', clientId, userId: payload.sub };
  }

  return null;
}

function sendAuthError(res, auth) {
  if (auth === LOCKED) return res.status(429).json({ error: 'Příliš mnoho neúspěšných pokusů. Zkuste to znovu za 15 minut.' });
  if (auth === DEACTIVATED) {
    return res.status(403).json({ error: 'Váš přístup byl deaktivován. Kontaktujte info@wiseagent.cz', deactivated: true });
  }
  if (auth === FORBIDDEN) return res.status(403).json({ error: 'Forbidden' });
  return res.status(401).json({ error: 'Unauthorized' });
}

// Mailbox passwords must be readable again for IMAP/SMTP, so they are encrypted (AES-256-GCM), not hashed.
// The prefix says which key encrypted a value, so the key can be rotated: v1 = ENCRYPTION_KEY, v2 = ENCRYPTION_KEY_V2.
const KEY_VERSIONS = { 'enc:v1:': 'ENCRYPTION_KEY', 'enc:v2:': 'ENCRYPTION_KEY_V2' };

function keyFromEnv(name) {
  const key = Buffer.from(process.env[name] || '', 'base64');
  if (key.length !== 32) throw new Error(`${name} must be 32 bytes encoded as base64`);
  return key;
}

function currentPrefix() {
  return process.env.ENCRYPTION_KEY_V2 ? 'enc:v2:' : 'enc:v1:';
}

function hasEncryptionKey() {
  return Boolean(process.env.ENCRYPTION_KEY_V2 || process.env.ENCRYPTION_KEY);
}

function encryptSecret(plain) {
  const prefix = currentPrefix();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFromEnv(KEY_VERSIONS[prefix]), iv);
  const ciphertext = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  return prefix + [iv, cipher.getAuthTag(), ciphertext].map(b => b.toString('base64')).join(':');
}

function encryptionPrefix(value) {
  if (typeof value !== 'string') return null;
  return Object.keys(KEY_VERSIONS).find(p => value.startsWith(p)) || null;
}

function isEncrypted(value) {
  return encryptionPrefix(value) !== null;
}

// Encrypted, but with an older key than the one new values get
function needsReencryption(value) {
  const prefix = encryptionPrefix(value);
  return prefix !== null && prefix !== currentPrefix();
}

// Values saved before encryption was introduced are still plaintext and are returned as-is
function decryptSecret(value) {
  const prefix = encryptionPrefix(value);
  if (!prefix) return value;
  const [iv, tag, ciphertext] = value.slice(prefix.length).split(':').map(s => Buffer.from(s, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyFromEnv(KEY_VERSIONS[prefix]), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

module.exports = {
  redis, clerkClient, getAuthContext, sendAuthError, FORBIDDEN, LOCKED,
  clientIp, rateLimit, logSecurityEvent,
  encryptSecret, decryptSecret, isEncrypted, needsReencryption, hasEncryptionKey,
};
