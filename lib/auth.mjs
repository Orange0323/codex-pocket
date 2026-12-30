import { randomBytes, scrypt as scryptCallback, scryptSync, timingSafeEqual, createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
export const SESSION_SECONDS = 30 * 24 * 60 * 60;
export const LOGIN_CHALLENGE_SECONDS = 120;
const digest = value => createHash('sha256').update(value).digest('hex');
const scrypt = (password, salt, length) => new Promise((resolve, reject) => {
  scryptCallback(password, salt, length, (error, key) => error ? reject(error) : resolve(key));
});

export class Auth {
  #loginChallengeKey = randomBytes(32);

  constructor(dataDir, password = '', { now = Date.now } = {}) {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, 'auth.json');
    if (!existsSync(file)) {
      const initial = password || randomBytes(24).toString('base64url');
      const salt = randomBytes(32).toString('hex');
      writeFileSync(file, JSON.stringify({ salt, hash: scryptSync(initial, salt, 64).toString('hex') }), { mode: 0o600 });
      if (!password) writeFileSync(join(dataDir, 'access.txt'), initial + '\n', { mode: 0o600 });
    }
    this.record = JSON.parse(readFileSync(file, 'utf8'));
    // An explicit environment password is a startup-only override; never persist it.
    if (password) this.record.hash = scryptSync(password, this.record.salt, 64).toString('hex');
    this.now = now;
    this.sessionFile = join(dataDir, 'sessions.json');
    this.credentialVersion = digest(this.record.salt + ':' + this.record.hash);
    this.sessions = new Map();
    try {
      const saved = JSON.parse(readFileSync(this.sessionFile, 'utf8'));
      if (saved.credentialVersion === this.credentialVersion) for (const [key, session] of (saved.sessions || []).slice(-16)) {
        if (/^[a-f0-9]{64}$/.test(key) && Number.isFinite(session.created) && session.created <= now() && session.expires === session.created + SESSION_SECONDS * 1000 && session.expires > now()) this.sessions.set(key, session);
      }
    } catch { /* First use, expired migration, or damaged cache requires login. */ }
    this.attempts = new Map();
  }
  persist() {
    writeFileSync(this.sessionFile + '.tmp', JSON.stringify({ credentialVersion: this.credentialVersion, sessions: [...this.sessions] }), { mode: 0o600 });
    renameSync(this.sessionFile + '.tmp', this.sessionFile);
  }
  #pruneAttempts(now) {
    for (const [key, value] of this.attempts) {
      if (value.until <= now) this.attempts.delete(key);
    }
    if (this.attempts.size <= 4096) return;
    for (const key of this.attempts.keys()) {
      this.attempts.delete(key);
      if (this.attempts.size <= 4096) break;
    }
  }
  #loginProof(origin, cookie) {
    return createHmac('sha256', this.#loginChallengeKey).update(JSON.stringify([origin, cookie])).digest();
  }
  issueLoginChallenge(origin) {
    const expires = this.now() + LOGIN_CHALLENGE_SECONDS * 1000;
    const cookie = `${expires}.${randomBytes(24).toString('base64url')}`;
    return { cookie, proof: this.#loginProof(origin, cookie).toString('base64url') };
  }
  validLoginChallenge(origin, cookie, proof) {
    if (!/^\d{1,16}\.[A-Za-z0-9_-]{32}$/.test(cookie) || typeof proof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(proof)) return false;
    if (Number(cookie.split('.')[0]) <= this.now()) return false;
    return timingSafeEqual(this.#loginProof(origin, cookie), Buffer.from(proof, 'base64url'));
  }
  async login(password, ip) {
    const now = this.now();
    this.#pruneAttempts(now);
    const key = typeof ip === 'string' && ip ? ip.slice(0, 128) : 'unknown';
    const attempt = this.attempts.get(key);
    if (attempt && attempt.until > now && attempt.count >= 8) throw Object.assign(new Error('尝试次数过多，请一分钟后再试。'), { status: 429 });
    const current = attempt?.until > now ? attempt : { until: now + 60_000, count: 0 };
    current.count++;
    this.attempts.set(key, current);
    const actual = await scrypt(String(password || ''), this.record.salt, 64);
    if (!timingSafeEqual(actual, Buffer.from(this.record.hash, 'hex'))) return null;
    this.attempts.delete(key);
    for (const [key, value] of this.sessions) if (value.expires <= now) this.sessions.delete(key);
    if (this.sessions.size >= 16) this.sessions.delete(this.sessions.keys().next().value);
    const id = randomBytes(32).toString('base64url');
    this.sessions.set(digest(id), { created: now, expires: now + SESSION_SECONDS * 1000 });
    this.persist();
    return id;
  }
  token(req, name = 'pocket_session') {
    const prefix = name + '=';
    return (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith(prefix))?.slice(prefix.length) || '';
  }
  valid(token) {
    if (typeof token !== 'string' || token.length > 256) return false;
    const key = digest(token), session = this.sessions.get(key);
    if (!session || session.expires <= this.now()) { if (this.sessions.delete(key)) this.persist(); return false; }
    return true;
  }
  logout(token) { if (this.sessions.delete(digest(token))) this.persist(); }
}
