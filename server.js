// Rapid Rebuttals -- minimal backend.
// The only job this server has is to keep the Anthropic API key off the client:
// the browser calls POST /api/reply with a prompt, this proxies it to Claude, and
// returns just the reply text. Everything else (game logic, grading, avatars,
// voice) runs entirely in the browser -- see public/index.html.
//
// Otherwise zero npm dependencies on purpose: this uses only Node's built-in `http`,
// `fs`, and `path` modules, plus the global `fetch` that's been built into
// Node since v18 -- the one exception is `pg`, needed to log conversations to
// Postgres (see DATABASE_URL below). `npm install` is now required once before
// `node server.js` (Node >= 18) because of that.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');

const PUBLIC_DIR = path.join(__dirname, 'public');

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;

// Optional conversation logging -- added 2026-12-16 at Martin's request ("is there a way to
// automatically record all conversations all users have with this to help optimize?"). Entirely
// best-effort: if DATABASE_URL isn't set (local dev, or before the Postgres instance is wired up),
// `pool` stays null and every log call below just no-ops instead of erroring, so gameplay never
// depends on logging being configured.
const DATABASE_URL = process.env.DATABASE_URL;
const pool = DATABASE_URL ? new Pool({
  connectionString: DATABASE_URL,
  // Render's managed Postgres uses a cert that isn't in Node's default trust chain. Set PGSSL=false
  // to disable this for a local/non-Render Postgres instance.
  ssl: process.env.PGSSL === 'false' ? false : { rejectUnauthorized: false }
}) : null;

if (pool) {
  pool.query(`
    CREATE TABLE IF NOT EXISTS conversation_logs (
      round_id uuid PRIMARY KEY,
      device_id text,
      objection_key text,
      objection_name text,
      voice text,
      outcome text,
      rep_turns integer,
      transcript text,
      grade_color text,
      grade_text text,
      app_version text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `).then(() => {
    console.log('[log] conversation_logs table ready');
  }).catch((err) => {
    console.error('[log] failed to ensure conversation_logs table exists:', err && err.stack ? err.stack : err);
  });

  pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `).then(() => {
    console.log('[auth] users table ready');
    // Added after the users table already existed in production -- IF NOT EXISTS on the column
    // itself makes this safe to run every boot, same CREATE-TABLE-IF-NOT-EXISTS spirit as the rest
    // of this file. is_admin gates the new admin page/API; nobody is an admin by default.
    return pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false`);
  }).then(() => {
    console.log('[auth] users.is_admin column ready');
    // Links practice logs to a real account instead of leaving them keyed only to an anonymous
    // per-browser device_id -- added 2026-12-16 at Martin's request, groundwork for a future
    // per-user report card (device_id alone can't tell two browsers/devices belong to the same
    // person, or survive a cleared browser). Chained after users is confirmed to exist so the FK
    // can never race a fresh database's table creation. ON DELETE SET NULL, not CASCADE: deleting
    // an account should detach its practice history back to anonymous, never erase it.
    return pool.query(`ALTER TABLE conversation_logs ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL`);
  }).then(() => {
    console.log('[log] conversation_logs.user_id column ready');
    // Email verification, added 2026-12-16. The DEFAULT true on this first ALTER is deliberate and
    // only matters the one time this column doesn't exist yet: Postgres backfills every existing row
    // with whatever the column's default is at the moment it's added, so every account that signed up
    // before this feature existed is grandfathered in as verified -- there's no verification link we
    // could otherwise ever send them for an address they already proved by using it. IF NOT EXISTS
    // makes this whole statement a no-op on every later boot once the column exists, so it can never
    // re-stamp anyone. The second statement then flips the default to false for every signup from here
    // on -- it reruns every boot, but setting the same default twice is harmless.
    return pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT true`);
  }).then(() => {
    return pool.query(`ALTER TABLE users ALTER COLUMN email_verified SET DEFAULT false`);
  }).then(() => {
    console.log('[auth] users.email_verified column ready');
  }).catch((err) => {
    console.error('[auth] failed to ensure users table exists:', err && err.stack ? err.stack : err);
  });

  pool.query(`
    CREATE TABLE IF NOT EXISTS email_verification_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    )
  `).then(() => {
    console.log('[auth] email_verification_tokens table ready');
  }).catch((err) => {
    console.error('[auth] failed to ensure email_verification_tokens table exists:', err && err.stack ? err.stack : err);
  });

  pool.query(`
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL
    )
  `).then(() => {
    console.log('[auth] sessions table ready');
  }).catch((err) => {
    console.error('[auth] failed to ensure sessions table exists:', err && err.stack ? err.stack : err);
  });

  pool.query(`
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ
    )
  `).then(() => {
    console.log('[auth] password_reset_tokens table ready');
  }).catch((err) => {
    console.error('[auth] failed to ensure password_reset_tokens table exists:', err && err.stack ? err.stack : err);
  });
} else {
  console.warn('[log] DATABASE_URL not set -- conversation logging is disabled (gameplay is unaffected).');
}
// Double-check this model id against https://docs.claude.com/en/docs/about-claude/models
// before relying on it long-term -- Anthropic updates model names/snapshots over time.
// Haiku is intentionally the default here: this app sends short roleplay prompts and
// Haiku is dramatically cheaper than Sonnet/Opus for that job. Bump via env var if you
// ever want higher-quality replies at a higher cost.
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const PORT = process.env.PORT || 3000;

// Per Martin, 2026-12-16 (pre-launch review): /api/reply was a wide-open proxy to the Anthropic
// API -- no auth, no rate limit, no origin check, just `{prompt}` straight through on our API key.
// Anyone who finds the endpoint (one devtools network tab away, already live on a public domain)
// could script requests directly to it, skip the app entirely, and either run up real API spend or
// get the model to say arbitrary things attributable to this domain. This is a simple in-memory
// per-IP limiter, no new dependency, sized generously for real gameplay (a full round is maybe
// 8-12 calls) while still shutting down a scripted hammer: 20 calls/minute and 200/hour per IP.
// A restart resets all counts -- acceptable here, this is abuse protection, not metering.
const RATE_LIMIT_PER_MINUTE = 20;
const RATE_LIMIT_PER_HOUR = 200;
// Auth endpoints (signup/login) get their own, stricter bucket -- brute-forcing a password or
// hammering account creation is a different threat than scripted gameplay, and tracking it
// separately means a rep burning through their 20/min gameplay budget never accidentally locks
// themselves out of logging back in, and vice versa.
const AUTH_RATE_LIMIT_PER_MINUTE = 10;
const AUTH_RATE_LIMIT_PER_HOUR = 100;
// The no-login landing-page demo (added 2026-12-16, per the landing-page review) gets its own,
// tighter bucket -- it's reachable by anyone with no account and no rate-limit-resetting login
// wall, so it needs a lower ceiling than real gameplay. Generous enough for a real visitor trying
// the 3-line demo more than once, tight enough that a scripted hammer can't run up the API bill.
const DEMO_RATE_LIMIT_PER_MINUTE = 6;
const DEMO_RATE_LIMIT_PER_HOUR = 30;
const rateLimitState = new Map(); // "ip|bucket" -> {minuteCount, minuteStart, hourCount, hourStart}

function getClientIp(req) {
  // Render (and any reverse proxy) sits in front of this process, so the real client IP is in
  // x-forwarded-for, not the socket -- that'll just be the proxy's own address. The header can be
  // a comma-separated chain (client, proxy1, proxy2, ...); the first entry is the original client.
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) {
    return fwd.split(',')[0].trim();
  }
  return req.socket && req.socket.remoteAddress || 'unknown';
}

// Returns null if the request is allowed, or a number of seconds to wait if it should be rejected.
// `bucket` keys the counters independently per use (gameplay vs. auth) so the two never share a
// budget; `perMinute`/`perHour` default to the original gameplay limits for backward compatibility.
function checkRateLimit(ip, bucket, perMinute, perHour) {
  bucket = bucket || 'reply';
  perMinute = perMinute || RATE_LIMIT_PER_MINUTE;
  perHour = perHour || RATE_LIMIT_PER_HOUR;
  const key = ip + '|' + bucket;
  const now = Date.now();
  let entry = rateLimitState.get(key);
  if (!entry) {
    entry = { minuteCount: 0, minuteStart: now, hourCount: 0, hourStart: now };
    rateLimitState.set(key, entry);
  }
  if (now - entry.minuteStart >= 60 * 1000) { entry.minuteStart = now; entry.minuteCount = 0; }
  if (now - entry.hourStart >= 60 * 60 * 1000) { entry.hourStart = now; entry.hourCount = 0; }

  if (entry.minuteCount >= perMinute) {
    return Math.ceil((entry.minuteStart + 60 * 1000 - now) / 1000);
  }
  if (entry.hourCount >= perHour) {
    return Math.ceil((entry.hourStart + 60 * 60 * 1000 - now) / 1000);
  }
  entry.minuteCount++; entry.hourCount++;
  return null;
}

// Without this, rateLimitState grows forever as new IP|bucket pairs show up over the life of the
// process. Anything that hasn't made a request in 2+ hours is done being tracked -- sweep every
// 30 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of rateLimitState) {
    if (now - entry.hourStart >= 2 * 60 * 60 * 1000) { rateLimitState.delete(key); }
  }
}, 30 * 60 * 1000).unref();

// ---- Auth helpers: password hashing + session tokens ----------------------------------------
// Password hashing uses Node's built-in crypto.scrypt (no new npm dependency, consistent with the
// "zero npm deps on purpose" design above). Stored format is "saltHex:hashHex" so verification
// never needs a separate column for the salt.
const SCRYPT_KEYLEN = 64;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  return salt.toString('hex') + ':' + hash.toString('hex');
}

function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || stored.indexOf(':') === -1) return false;
  const [saltHex, hashHex] = stored.split(':');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(password, salt, SCRYPT_KEYLEN);
  // timingSafeEqual throws if lengths differ -- guard that instead of letting a malformed stored
  // value crash the request.
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

const SESSION_COOKIE_NAME = 'rr_session';
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 days

function generateSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

async function createSession(userId) {
  const token = generateSessionToken();
  await pool.query(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, now() + interval '30 days')`,
    [token, userId]
  );
  return token;
}

function parseCookies(req) {
  const header = req.headers['cookie'];
  const out = {};
  if (!header) return out;
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  });
  return out;
}

function sessionCookieHeader(token, maxAgeSeconds) {
  // httpOnly so client-side JS (and anything it loads) can never read the token; Secure + SameSite=Lax
  // is the standard baseline for a same-site session cookie served over HTTPS (Render terminates TLS
  // in front of this process).
  return SESSION_COOKIE_NAME + '=' + token + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + maxAgeSeconds;
}

function clearSessionCookieHeader() {
  return SESSION_COOKIE_NAME + '=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0';
}

// Resolves the request's session cookie to {userId, email} or null. Expired/unknown tokens (and
// anything when logging isn't configured, since there's no users/sessions table without a DB)
// resolve to null rather than throwing, so callers can treat "not logged in" uniformly.
async function getSessionUser(req) {
  if (!pool) return null;
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  try {
    const result = await pool.query(
      `SELECT u.id, u.email, u.is_admin FROM sessions s
       JOIN users u ON u.id = s.user_id
       WHERE s.token = $1 AND s.expires_at > now()`,
      [token]
    );
    return result.rows[0]
      ? { id: result.rows[0].id, email: result.rows[0].email, isAdmin: !!result.rows[0].is_admin }
      : null;
  } catch (err) {
    console.error('[auth] session lookup failed:', err && err.stack ? err.stack : err);
    return null;
  }
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---- Password reset -------------------------------------------------------------------------
// Sends mail through Resend's HTTP API (https://resend.com) -- no new npm dependency, same as
// everything else in this file, since it's just a fetch() call. RESEND_API_KEY is a Render env
// var, same pattern as ANTHROPIC_API_KEY and ADMIN_TOKEN. RESEND_FROM_EMAIL lets this go out from
// a verified domain once one exists; defaults to Resend's own shared test domain so this works
// immediately without any DNS setup, though deliverability to real inboxes is better once a real
// domain is verified in the Resend dashboard and RESEND_FROM_EMAIL is set to use it.
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const RESEND_FROM_EMAIL = process.env.RESEND_FROM_EMAIL || 'Rapid Rebuttals <onboarding@resend.dev>';

async function sendEmail(to, subject, html) {
  if (!RESEND_API_KEY) {
    console.warn('[email] RESEND_API_KEY not set -- skipping send to ' + to + ' (subject: ' + subject + ')');
    return { ok: false, skipped: true };
  }
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + RESEND_API_KEY
      },
      body: JSON.stringify({ from: RESEND_FROM_EMAIL, to: [to], subject, html })
    });
    if (!resp.ok) {
      const errBody = await resp.text();
      console.error('[email] Resend API error', resp.status, errBody);
      return { ok: false, status: resp.status };
    }
    return { ok: true };
  } catch (err) {
    console.error('[email] send failed:', err && err.stack ? err.stack : err);
    return { ok: false, error: String(err && err.message || err) };
  }
}

const RESET_TOKEN_TTL_SECONDS = 60 * 60; // 1 hour

async function createPasswordResetToken(userId) {
  const token = generateSessionToken(); // same random-32-bytes-hex generator, no reason to duplicate it
  await pool.query(
    `INSERT INTO password_reset_tokens (token, user_id, expires_at) VALUES ($1, $2, now() + interval '1 hour')`,
    [token, userId]
  );
  return token;
}

function resetEmailHtml(resetUrl) {
  return '<p>Someone (hopefully you) asked to reset the password on your Rapid Rebuttals account.</p>'
    + '<p><a href="' + resetUrl + '">Click here to set a new password</a>. This link works once and expires in 1 hour.</p>'
    + '<p>If you didn\'t request this, you can ignore this email -- your password hasn\'t been changed.</p>';
}

// ---- Email verification ----------------------------------------------------------------------
// Same shape as the password-reset tokens above, deliberately -- a second, separate table rather
// than reusing password_reset_tokens, since the two things being proven (this link works out of
// possessing a 1-hour window / this email address can receive mail at all) are different and
// mixing them would mean handleResetPassword and handleVerifyEmail each have to care about
// WHICH kind of token they were handed. Longer TTL than the password reset (7 days, not 1 hour):
// verifying an email is something people put off, not something they do in the next hour.
const VERIFY_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7;

async function createEmailVerificationToken(userId) {
  const token = generateSessionToken();
  await pool.query(
    `INSERT INTO email_verification_tokens (token, user_id, expires_at) VALUES ($1, $2, now() + interval '7 days')`,
    [token, userId]
  );
  return token;
}

function verificationEmailHtml(verifyUrl) {
  return '<p>Welcome to Rapid Rebuttals! Confirm this is your email address to finish setting up your account.</p>'
    + '<p><a href="' + verifyUrl + '">Click here to verify your email</a>. This link works once and expires in 7 days.</p>'
    + '<p>If you didn\'t sign up for Rapid Rebuttals, you can ignore this email.</p>';
}

// Best-effort: creates a token and sends the email, but never throws -- called right after signup
// and from the resend endpoint, neither of which should ever fail just because Resend had a bad
// moment. Logs failures server-side the same way the password-reset send does.
async function sendVerificationEmail(req, userId, email) {
  try {
    const token = await createEmailVerificationToken(userId);
    const verifyUrl = getBaseUrl(req) + '/api/verify-email?token=' + encodeURIComponent(token);
    const result = await sendEmail(email, 'Verify your Rapid Rebuttals email', verificationEmailHtml(verifyUrl));
    if (!result.ok) {
      console.error('[auth] verification email failed to send to ' + email);
    }
  } catch (err) {
    console.error('[auth] sendVerificationEmail failed:', err && err.stack ? err.stack : err);
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8'
};

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleReply(req, res) {
  // Rate-limit check first, before even reading the body -- a blocked request should cost this
  // server (and the Anthropic API) as little as possible.
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'reply');
  if (retryAfterSeconds !== null) {
    console.warn('[reply] rate limit hit for ' + ip + ', retry after ' + retryAfterSeconds + 's');
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many requests -- please slow down and try again in a few seconds.' });
  }

  // Defense in depth on top of the rate limit above: once accounts exist, this endpoint also
  // requires a logged-in session, same as index.html itself. If pool isn't configured there's no
  // way to check sessions (local dev without Postgres) -- fail open there, same reasoning as
  // serveStatic's gate.
  if (pool) {
    const user = await getSessionUser(req);
    if (!user) {
      return sendJson(res, 401, { error: 'Please log in to use this.' });
    }
  }

  let parsed;
  try {
    const raw = await readBody(req, 200 * 1024); // 200kb limit, matches old express.json limit
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, err.statusCode === 413 ? 413 : 400, { error: 'Invalid JSON request body' });
  }

  const prompt = parsed && parsed.prompt;
  if (!prompt || typeof prompt !== 'string') {
    return sendJson(res, 400, { error: 'Missing "prompt" in request body' });
  }
  if (!ANTHROPIC_API_KEY) {
    return sendJson(res, 500, { error: 'Server is missing ANTHROPIC_API_KEY -- set it in your environment and restart the server' });
  }

  // Changed 2026-12-17 (Martin, quality-check follow-up): a 2026-12-17 live quality check found that
  // this endpoint's three universal "hard rules" -- never quote a price, always end the round on rep
  // capitulation, always end the round on rudeness -- were being missed by the model in every single
  // test (0 for 6 across price-naming, capitulation, and rudeness). The prompt here is large (persona +
  // technique + resolutionGoal + roughly a dozen paragraphs of shared rules + the growing transcript --
  // measured at ~23,600 tokens on a real round), and a safety check buried in a prompt that size is
  // exactly what a fast, no-thinking-space model starts dropping. Turning thinking back on fixed all
  // three, every time, across two effort levels (medium and high) -- a live A/B also showed Sonnet 5
  // without thinking caught only 1 of those 2 failure modes, so this isn't just "pay for a bigger
  // model," reasoning space specifically is what was missing. Cost impact is small: the prompt's own
  // size already dominates per-call cost, and thinking tokens are capped by the effort level, not by
  // prompt length. "medium" is Haiku 5.5's own default effort level, so this isn't pushing it somewhere
  // unusual -- it's just no longer being suppressed. DEFAULT_THINKING_EFFORT below is the new standard
  // behavior for every real call; the admin-only override (ADMIN_TOKEN header, not a session/account,
  // so no account ever needs extra privileges) still exists to A/B a different effort level, a
  // different model, or 'disabled' to go back to the old behavior for comparison.
  // Dropped from 'medium' to 'low' on 2026-12-17 (Martin, same day, after trying the live site and
  // finding replies noticeably slower): measured live, 'medium' averaged ~5.7s/call vs ~1.2s with
  // thinking disabled -- a real ~4-5x hit, not a hiccup. 'low' still averaged ~4.4s -- most of the
  // latency comes from turning thinking on AT ALL, not from the specific effort level above that.
  // Also found and fixed a separate, bigger contributor the same day: a single rep turn can chain
  // several AI calls (garbled-speech check, scheduling-bounce check, fabrication check, etc. -- see
  // public/index.html), and every one of them was paying the same thinking tax even though most are
  // one-word classifiers with no hard-rule content to reason about. Those 11 call sites now send
  // {wantsThinking:false} and are honored below, independent of this default.
  //
  // Turned off entirely on 2026-12-17 (Martin, after 'low' still felt too slow): there is no effort
  // level that's both fast and doing real reasoning -- every level above 'disabled' pays a genuine
  // latency cost because the model is actually thinking before it answers, and Martin weighed that
  // against the protection and chose speed. Back to '2026-12-17 evening' numbers going forward is on
  // purpose. What this does NOT undo: price-naming, capitulation, and overt rudeness/profanity are
  // still guaranteed by the code-level regex checks in public/index.html (CAPITULATION_RE,
  // PRICE_QUOTE_RE, RUDENESS_RE) regardless of this setting -- those were never model-dependent to
  // begin with. What this DOES give up: the model catching SUBTLE rudeness (condescension, sarcasm,
  // talking down to her with no slur or trigger word) -- that was the one thing thinking was actually
  // buying on top of the code-level guards, and it goes back to sometimes slipping through. The
  // admin-only override (ADMIN_TOKEN header) still exists to re-enable thinking for testing.
  const DEFAULT_THINKING_EFFORT = 'disabled';
  const VALID_EFFORT_LEVELS = ['disabled', 'low', 'medium', 'high', 'xhigh', 'max'];
  let modelOverride;
  let thinkingEffort = DEFAULT_THINKING_EFFORT;
  // Added 2026-12-17: the real reason the site got SLOWER after thinking went on by default wasn't
  // the effort level -- it's that this one endpoint serves every AI call this app makes, including a
  // dozen-plus tiny one-word classifier calls in public/index.html (garbled check, bounce/fabrication/
  // lock/repeat/self-schedule/etc. semantic checks) that have no hard-rule content to reason about at
  // all, and a single rep turn can chain several of these sequentially before or after the real reply.
  // Those call sites now send {wantsThinking:false}; honor it here before the default/admin-override
  // logic below, so the calls that gain nothing from thinking stop paying for it, while every call
  // that doesn't explicitly opt out (including the real per-turn reply and its corrective retries,
  // which still carry the full persona + hard-rule prompt) keeps the protected default.
  if (parsed && parsed.wantsThinking === false) {
    thinkingEffort = 'disabled';
  }
  if (isAuthorizedAdmin(req)) {
    if (typeof parsed.testModel === 'string' && parsed.testModel.trim()) {
      modelOverride = parsed.testModel.trim();
    }
    if (typeof parsed.testThinkingEffort === 'string' && VALID_EFFORT_LEVELS.includes(parsed.testThinkingEffort)) {
      thinkingEffort = parsed.testThinkingEffort;
    }
  }

  // Found live 2026-12-16 (Martin, via his fiancee's own use of the site): the end-of-round grade
  // writeup was visibly cutting off mid-sentence. Every call through this one endpoint -- a single
  // short roleplay line and the much longer 7-section grade writeup alike -- shared this same fixed
  // 500-token ceiling, which is plenty for a line but not for a full grade. The client can now ask for
  // more room via an optional "maxTokens" field (see the grading call in public/index.html); clamped to
  // a sane range server-side so a request still can't demand something absurd or free.
  const DEFAULT_MAX_TOKENS = 500;
  const MAX_ALLOWED_TOKENS = 1200;
  const MIN_ALLOWED_TOKENS = 100;
  let maxTokens = DEFAULT_MAX_TOKENS;
  if (parsed && parsed.maxTokens !== undefined) {
    const requested = Number(parsed.maxTokens);
    if (Number.isFinite(requested)) {
      maxTokens = Math.max(MIN_ALLOWED_TOKENS, Math.min(MAX_ALLOWED_TOKENS, Math.round(requested)));
    }
  }
  // max_tokens is a hard cap on thinking + visible response combined (billing follows actual tokens
  // used, not this cap), so with thinking on by default the ceiling needs real room beyond the normal
  // MAX_ALLOWED_TOKENS clamp above or the model can burn the whole cap thinking and never reply.
  if (thinkingEffort !== 'disabled') {
    maxTokens = Math.max(maxTokens, 2000);
  }

  console.log('[reply] incoming prompt, ' + prompt.length + ' chars, max_tokens=' + maxTokens
    + ', thinking_effort=' + thinkingEffort
    + (modelOverride ? ', model_override=' + modelOverride : ''));

  try {
    const text = await callAnthropic(prompt, maxTokens, '[reply]', { model: modelOverride, thinkingEffort });
    sendJson(res, 200, { text });
  } catch (err) {
    if (err && err.upstreamStatus) {
      return sendJson(res, 502, { error: 'Upstream API error (status ' + err.upstreamStatus + ')' });
    }
    console.error('[reply] proxy failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error reaching the AI provider' });
  }
}

// Shared by /api/reply and /api/demo-reply -- one place that actually talks to Anthropic, so the
// request shape, the "no thinking tokens" setting, and the "find the first text block" parsing
// (a model can return non-text blocks ahead of the real reply) only exist once. Throws an Error
// with an `upstreamStatus` property on a non-2xx upstream response, so callers can tell a bad
// request/outage apart from a local bug.
async function callAnthropic(prompt, maxTokens, logTag, overrides) {
  logTag = logTag || '[anthropic]';
  overrides = overrides || {};
  // overrides.model: admin-only test hook (see handleReply) for A/B checking a different model.
  // overrides.thinkingEffort: 'disabled', or an effort level (low/medium/high/xhigh/max). handleReply
  // always passes one of these explicitly now (default 'medium' -- see the comment there on why);
  // /api/demo-reply calls this with no overrides at all, which falls through to 'disabled' below, same
  // as always -- the landing-page demo's own separate, much smaller prompt wasn't part of what the
  // 2026-12-17 quality check found broken, so it's untouched here.
  const thinkingOn = overrides.thinkingEffort && overrides.thinkingEffort !== 'disabled';
  const body = {
    model: overrides.model || MODEL,
    max_tokens: maxTokens,
    // This model generation uses "adaptive" thinking plus an output_config.effort level (not the older
    // thinking.type:"enabled" + budget_tokens shape, which this model rejects outright with a 400:
    // "thinking.type.enabled is not supported for this model").
    thinking: thinkingOn ? { type: 'adaptive' } : { type: 'disabled' },
    messages: [{ role: 'user', content: prompt }]
  };
  if (thinkingOn) {
    body.output_config = { effort: overrides.thinkingEffort };
  }
  const upstream = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body)
  });

  if (!upstream.ok) {
    const errBody = await upstream.text();
    console.error(logTag + ' Anthropic API error', upstream.status, errBody);
    const err = new Error('Upstream API error (status ' + upstream.status + ')');
    err.upstreamStatus = upstream.status;
    throw err;
  }

  const data = await upstream.json();
  const blocks = Array.isArray(data.content) ? data.content : [];
  const textBlock = blocks.find((b) => b && b.type === 'text' && typeof b.text === 'string');
  const text = textBlock ? textBlock.text : '';

  if (!text) {
    console.warn(logTag + ' no text block in Anthropic response. stop_reason=' + data.stop_reason + ' blocks=' + JSON.stringify(blocks).slice(0, 500));
  } else {
    console.log(logTag + ' ok, ' + text.length + ' chars: ' + text.slice(0, 120).replace(/\n/g, ' \\n '));
  }
  return text;
}

// ---- No-login landing-page demo --------------------------------------------------------------
// Added 2026-12-16 per the landing-page review ("show the product" was the #1 conversion gap).
// Lets a visitor with no account play up to DEMO_MAX_TURNS lines of one fixed objection against
// the AI homeowner, right on the landing page. Unlike /api/reply, this endpoint owns the persona
// and prompt itself rather than trusting a client-supplied prompt string: it's reachable with no
// account at all, so it must not become a free-form LLM proxy for anyone who finds the endpoint.
// The client only ever sends the transcript so far and the rep's new line.
//
// Changed 2026-12-16 per Martin (real phone use, "not interested" is arguably the hardest
// objection to win, and we want first-time visitors to get the positive winning feeling, not get
// stuck): swapped the demo objection from "Not Interested" to "Already Have a Quote" -- its
// winning move (acknowledge the other quote, no arguing, offer a free no-pressure second look,
// ask for a day/time) is close to instinctive even for a visitor who has never used the app,
// unlike "not interested," which needs a specific local-hook technique to go anywhere.
//
// Also removed the old hard ban on ever resolving ("the realistic best case is softening, not a
// yes") -- that made the demo structurally unwinnable no matter which objection it used or how
// well the rep played it, which directly worked against the whole point of showing a first-time
// visitor a real win. STATUS can now report RESOLVED, gated by the same genuinely-earned bar the
// real objection uses (a specific day/time, asked for without arguing or pressuring), not a freebie.
//
// Changed again 2026-12-17 per Martin: swapped the demo objection a second time, from "Already Have
// a Quote" to "I Can't Afford It Right Now" (cant_afford_it in public/index.html, same voice bucket
// -- "rounded"/Linda -- so no avatar change needed on the landing page). Persona and win bar below
// are adapted straight from that objection's real entry in OBJECTIONS, same as before, just trimmed
// for a 3-line demo.
const DEMO_MAX_TURNS = 3;
const DEMO_MAX_LINE_CHARS = 300;
const DEMO_PERSONA = 'You are playing a homeowner who just opened the front door for a sales rep who knocked ' +
  'unannounced. You genuinely know this project needs to get done, but you are worried about the cost, and you ' +
  'are being upfront about that rather than using it as a brush-off. You are not shopping for a debate on your ' +
  'doorstep, and you are not looking for a reason to shut this down either -- you only get guarded if the rep ' +
  'pushes you toward a financing or purchase decision on the spot, treats a free estimate as if it were the ' +
  'same thing as buying, or guilt-trips you about needing the work, not just because they keep the conversation ' +
  'going. You soften, and can even agree to a specific day and time for a free, no-obligation estimate, if the ' +
  'rep acknowledges the money worry as real without brushing past it, draws a clear line between a free ' +
  'estimate (costs nothing, commits you to nothing) and actually deciding to buy or finance anything today, and ' +
  'asks for a quick, specific day and time to come back and take a look. Keep it realistic and brief: 1-2 ' +
  'sentences, like real doorstep dialogue, never a speech.';
const DEMO_RULES = [
  'Never break character, never mention being an AI, a model, or a demo.',
  'Stay polite and human the whole time, even under repetition -- no insults, no slamming the door.',
  'Only report RESOLVED if the rep has genuinely earned it: a specific day and time for a free, no-obligation ' +
    'estimate, asked for only after acknowledging the money concern as real and drawing a clear line between the ' +
    'free estimate and an actual purchase/financing decision -- without pressuring you to decide anything about ' +
    'money today. A vague offer ("we could maybe swing by sometime"), a pushy or scripted-sounding line, an ask ' +
    'with no actual day/time attached, or a line that just brushes past the money worry and insists it\'s ' +
    'affordable does not earn it -- stay at HOLDING or SOFTENING instead.',
  'Reply in exactly this format and nothing else:\nLINE: <your one spoken line, in character>\nSTATUS: HOLDING or SOFTENING or RESOLVED'
].join('\n\n');

function buildDemoPrompt(transcriptLines) {
  const transcriptText = transcriptLines.length
    ? transcriptLines.join('\n')
    : '(The rep just knocked and you opened the door.)';
  return DEMO_PERSONA + '\n\nConversation so far:\n' + transcriptText + '\n\n' + DEMO_RULES;
}

async function handleDemoReply(req, res) {
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'demo', DEMO_RATE_LIMIT_PER_MINUTE, DEMO_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    console.warn('[demo] rate limit hit for ' + ip + ', retry after ' + retryAfterSeconds + 's');
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many requests -- please slow down and try again in a few seconds.' });
  }
  if (!ANTHROPIC_API_KEY) {
    return sendJson(res, 500, { error: 'Server is missing ANTHROPIC_API_KEY -- set it in your environment and restart the server' });
  }

  let parsed;
  try {
    const raw = await readBody(req, 20 * 1024); // small limit -- this body is just a short transcript
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, err.statusCode === 413 ? 413 : 400, { error: 'Invalid JSON request body' });
  }

  const line = parsed && typeof parsed.line === 'string' ? parsed.line.trim().slice(0, DEMO_MAX_LINE_CHARS) : '';
  if (!line) {
    return sendJson(res, 400, { error: 'Missing "line" in request body' });
  }
  const rawTranscript = Array.isArray(parsed.transcript) ? parsed.transcript : [];
  // Cap both how much history the client can send and how long each entry is, so this can't be
  // used to stuff an arbitrarily large prompt through an unauthenticated endpoint.
  const transcriptLines = rawTranscript.slice(0, DEMO_MAX_TURNS * 2).map((entry) => {
    const who = entry && entry.who === 'rep' ? 'REP' : 'HOMEOWNER';
    const text = entry && typeof entry.text === 'string' ? entry.text.slice(0, DEMO_MAX_LINE_CHARS) : '';
    return who + ': ' + text;
  }).filter((l) => l.indexOf(': ') !== l.length - 2);
  transcriptLines.push('REP: ' + line);

  const prompt = buildDemoPrompt(transcriptLines);
  console.log('[demo] incoming line, ' + line.length + ' chars, turn ' + Math.ceil(transcriptLines.length / 2));

  try {
    const text = await callAnthropic(prompt, 200, '[demo]');
    sendJson(res, 200, { text });
  } catch (err) {
    if (err && err.upstreamStatus) {
      return sendJson(res, 502, { error: 'Upstream API error (status ' + err.upstreamStatus + ')' });
    }
    console.error('[demo] proxy failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error reaching the AI provider' });
  }
}

// Simple health check -- useful for confirming the server (and API key) are configured
// correctly right after deploying, without having to click through the whole UI.
function handleHealth(req, res) {
  sendJson(res, 200, { ok: true, hasApiKey: !!ANTHROPIC_API_KEY, model: MODEL, loggingEnabled: !!pool });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Read-only access to the logged conversations, for analysis (not for end users -- there's no link
// to this from the app itself). Gated on a long random token in the ADMIN_TOKEN env var, sent as the
// x-admin-token header, so this can stay live indefinitely without being an open data leak: anyone
// without that token just gets 404s, same as if the route didn't exist at all.
const ADMIN_TOKEN = process.env.ADMIN_TOKEN;

function isAuthorizedAdmin(req) {
  if (!ADMIN_TOKEN) return false;
  const given = req.headers['x-admin-token'];
  return typeof given === 'string' && given === ADMIN_TOKEN;
}

// One-time bootstrap for the is_admin flag: the only way to make a user an admin, since the
// is_admin-gated /api/admin/* endpoints obviously can't be used to create the first admin. Gated
// on the same long-random ADMIN_TOKEN as /api/log-query (same 404-on-wrong-token treatment) rather
// than inventing a second credential. The account must already exist (sign up normally first).
async function handlePromoteAdmin(req, res) {
  if (!isAuthorizedAdmin(req)) { res.writeHead(404); return res.end('Not found'); }
  if (!pool) return sendJson(res, 500, { error: 'No DATABASE_URL configured.' });

  let parsed;
  try {
    const raw = await readBody(req, 2 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON request body' });
  }

  const email = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  if (!email) return sendJson(res, 400, { error: 'Missing "email" in request body' });

  try {
    const result = await pool.query('UPDATE users SET is_admin = true WHERE email = $1 RETURNING id, email', [email]);
    if (!result.rows[0]) {
      return sendJson(res, 404, { error: 'No account with that email. Sign up first, then promote.' });
    }
    sendJson(res, 200, { ok: true, email: result.rows[0].email });
  } catch (err) {
    console.error('[admin] promote failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: String(err && err.message || err) });
  }
}

async function handleLogQuery(req, res) {
  // A wrong/missing token gets exactly the same 404 as a nonexistent route -- no hint that this
  // endpoint exists at all to anyone who doesn't already have the token.
  if (!isAuthorizedAdmin(req)) { res.writeHead(404); return res.end('Not found'); }
  if (!pool) return sendJson(res, 200, { ok: true, rows: [], note: 'logging not configured (no DATABASE_URL)' });

  const url = new URL(req.url, 'http://localhost');
  const mode = url.searchParams.get('mode') || 'rows';

  try {
    if (mode === 'summary') {
      const totals = await pool.query(`
        SELECT outcome, count(*)::int AS n
        FROM conversation_logs GROUP BY outcome ORDER BY n DESC
      `);
      const grades = await pool.query(`
        SELECT grade_color, count(*)::int AS n
        FROM conversation_logs WHERE grade_color IS NOT NULL GROUP BY grade_color ORDER BY n DESC
      `);
      const byObjection = await pool.query(`
        SELECT objection_key, objection_name,
               count(*)::int AS total,
               count(*) FILTER (WHERE outcome = 'win')::int AS wins,
               count(*) FILTER (WHERE outcome = 'loss')::int AS losses,
               round(avg(rep_turns), 1) AS avg_rep_turns
        FROM conversation_logs GROUP BY objection_key, objection_name ORDER BY total DESC
      `);
      const devices = await pool.query(`SELECT count(DISTINCT device_id)::int AS n FROM conversation_logs`);
      // Added 2026-12-16 alongside the user_id linkage above -- how much of what's being logged is
      // actually tied to a real account yet, not just an anonymous device_id.
      const users = await pool.query(`SELECT count(DISTINCT user_id)::int AS n FROM conversation_logs WHERE user_id IS NOT NULL`);
      const linked = await pool.query(`SELECT count(*)::int AS n FROM conversation_logs WHERE user_id IS NOT NULL`);
      return sendJson(res, 200, {
        ok: true,
        totalsByOutcome: totals.rows,
        totalsByGrade: grades.rows,
        byObjection: byObjection.rows,
        distinctDevices: devices.rows[0] ? devices.rows[0].n : 0,
        distinctUsers: users.rows[0] ? users.rows[0].n : 0,
        roundsLinkedToAUser: linked.rows[0] ? linked.rows[0].n : 0
      });
    }

    // Default: raw rows, most recent first, with simple optional filters -- capped hard at 500 per
    // call so this can never be used to pull the whole table in one shot by accident. Always left-joins
    // users so each row carries the account email when one is linked (see user_id above), without
    // requiring a separate lookup -- null for rounds logged while signed out, or from before the link
    // existed.
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 50));
    const outcome = url.searchParams.get('outcome');
    const objectionKey = url.searchParams.get('objectionKey');
    const gradeColor = url.searchParams.get('gradeColor');
    const userEmail = url.searchParams.get('userEmail');
    const conditions = [];
    const params = [];
    if (outcome) { params.push(outcome); conditions.push('cl.outcome = $' + params.length); }
    if (objectionKey) { params.push(objectionKey); conditions.push('cl.objection_key = $' + params.length); }
    if (gradeColor) { params.push(gradeColor); conditions.push('cl.grade_color = $' + params.length); }
    if (userEmail) { params.push(userEmail.toLowerCase()); conditions.push('u.email = $' + params.length); }
    params.push(limit);
    const where = conditions.length ? ('WHERE ' + conditions.join(' AND ')) : '';
    const result = await pool.query(
      `SELECT cl.*, u.email AS user_email
       FROM conversation_logs cl
       LEFT JOIN users u ON u.id = cl.user_id
       ${where} ORDER BY cl.created_at DESC LIMIT $${params.length}`,
      params
    );
    sendJson(res, 200, { ok: true, count: result.rows.length, rows: result.rows });
  } catch (err) {
    sendJson(res, 500, { error: String(err && err.message || err) });
  }
}

// Upsert-by-round_id: the client generates one random UUID per practice round (see restartObjection
// in public/index.html) and re-sends this same shape every time something about that round changes
// worth persisting -- the round ending, or a grade coming back -- so this is always "insert if new,
// otherwise update" rather than needing separate create/update endpoints. grade_color/grade_text use
// COALESCE so a later upsert that doesn't include a grade (e.g. the round-end call firing after a
// grade call already landed) never blanks out a grade that was already saved.
async function handleLog(req, res) {
  let parsed;
  try {
    const raw = await readBody(req, 200 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, err.statusCode === 413 ? 413 : 400, { error: 'Invalid JSON request body' });
  }

  if (!pool) {
    // Logging isn't configured yet -- tell the client it wasn't stored, but don't treat this as an
    // error. Nothing about practicing a round should depend on this succeeding.
    return sendJson(res, 200, { ok: true, stored: false });
  }

  const roundId = parsed && parsed.roundId;
  if (!roundId || typeof roundId !== 'string' || !UUID_RE.test(roundId)) {
    return sendJson(res, 400, { error: 'Missing or invalid "roundId" (expected a UUID)' });
  }

  const deviceId = typeof parsed.deviceId === 'string' ? parsed.deviceId.slice(0, 64) : null;
  const objectionKey = typeof parsed.objectionKey === 'string' ? parsed.objectionKey.slice(0, 200) : null;
  const objectionName = typeof parsed.objectionName === 'string' ? parsed.objectionName.slice(0, 200) : null;
  const voice = typeof parsed.voice === 'string' ? parsed.voice.slice(0, 100) : null;
  const outcome = typeof parsed.outcome === 'string' ? parsed.outcome.slice(0, 50) : null;
  const repTurns = Number.isFinite(Number(parsed.repTurns)) ? Math.round(Number(parsed.repTurns)) : null;
  const transcript = typeof parsed.transcript === 'string' ? parsed.transcript.slice(0, 50000) : null;
  const gradeColor = typeof parsed.gradeColor === 'string' ? parsed.gradeColor.slice(0, 20) : null;
  const gradeText = typeof parsed.gradeText === 'string' ? parsed.gradeText.slice(0, 20000) : null;
  const appVersion = typeof parsed.appVersion === 'string' ? parsed.appVersion.slice(0, 50) : null;

  // Added 2026-12-16: every round is logged whether or not the rep happens to be logged in (the
  // route itself has never required auth), so this can't assume a session exists -- sessionUser is
  // simply null for a logged-out round, same as before this column existed. This is the one place
  // a practice round's identity actually gets tied to a real account instead of only device_id.
  const sessionUser = await getSessionUser(req);
  const userId = sessionUser ? sessionUser.id : null;

  try {
    await pool.query(
      `INSERT INTO conversation_logs
        (round_id, device_id, user_id, objection_key, objection_name, voice, outcome, rep_turns, transcript, grade_color, grade_text, app_version, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())
       ON CONFLICT (round_id) DO UPDATE SET
         device_id = EXCLUDED.device_id,
         -- Once a round is attached to a real account, never let a later upsert for the same
         -- round_id null it back out -- COALESCE keeps whichever user_id was captured first.
         user_id = COALESCE(conversation_logs.user_id, EXCLUDED.user_id),
         objection_key = EXCLUDED.objection_key,
         objection_name = EXCLUDED.objection_name,
         voice = EXCLUDED.voice,
         outcome = EXCLUDED.outcome,
         rep_turns = EXCLUDED.rep_turns,
         transcript = EXCLUDED.transcript,
         grade_color = COALESCE(EXCLUDED.grade_color, conversation_logs.grade_color),
         grade_text = COALESCE(EXCLUDED.grade_text, conversation_logs.grade_text),
         app_version = EXCLUDED.app_version,
         updated_at = now()`,
      [roundId, deviceId, userId, objectionKey, objectionName, voice, outcome, repTurns, transcript, gradeColor, gradeText, appVersion]
    );
    sendJson(res, 200, { ok: true, stored: true });
  } catch (err) {
    console.error('[log] insert/update failed:', err && err.stack ? err.stack : err);
    // Logging failures should never surface to the rep mid-practice -- swallow it as a soft failure.
    sendJson(res, 200, { ok: true, stored: false });
  }
}

async function handleSignup(req, res) {
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'auth', AUTH_RATE_LIMIT_PER_MINUTE, AUTH_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many attempts -- please wait a bit and try again.' });
  }
  if (!pool) {
    return sendJson(res, 500, { error: 'Accounts are not configured on this server yet (no DATABASE_URL).' });
  }

  let parsed;
  try {
    const raw = await readBody(req, 10 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON request body' });
  }

  const email = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  const password = typeof parsed.password === 'string' ? parsed.password : '';
  if (!email || !EMAIL_RE.test(email)) {
    return sendJson(res, 400, { error: 'Please enter a valid email address.' });
  }
  if (password.length < 8) {
    return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
  }

  try {
    const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (existing.rows.length) {
      // Same generic message as a login failure would give for a wrong password -- don't let
      // signup be used to enumerate which emails already have accounts.
      return sendJson(res, 400, { error: 'Could not create that account. Try logging in instead.' });
    }
    const passwordHash = hashPassword(password);
    const inserted = await pool.query(
      'INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id',
      [email, passwordHash]
    );
    const token = await createSession(inserted.rows[0].id);
    res.setHeader('Set-Cookie', sessionCookieHeader(token, SESSION_TTL_SECONDS));
    // Fire-and-forget: a slow or failed verification email must never hold up or fail the signup
    // response itself -- the rep can already use the app (see the comment on users.email_verified
    // above; nothing is gated on this yet), and can always ask to resend it from account.html.
    sendVerificationEmail(req, inserted.rows[0].id, email).catch(() => {});
    sendJson(res, 200, { ok: true, email });
  } catch (err) {
    console.error('[auth] signup failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error creating your account.' });
  }
}

async function handleLogin(req, res) {
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'auth', AUTH_RATE_LIMIT_PER_MINUTE, AUTH_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many attempts -- please wait a bit and try again.' });
  }
  if (!pool) {
    return sendJson(res, 500, { error: 'Accounts are not configured on this server yet (no DATABASE_URL).' });
  }

  let parsed;
  try {
    const raw = await readBody(req, 10 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON request body' });
  }

  const email = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  const password = typeof parsed.password === 'string' ? parsed.password : '';
  const GENERIC_ERROR = 'Email or password is incorrect.';
  if (!email || !password) {
    return sendJson(res, 400, { error: GENERIC_ERROR });
  }

  try {
    const result = await pool.query('SELECT id, password_hash FROM users WHERE email = $1', [email]);
    const user = result.rows[0];
    // Same generic error whether the email doesn't exist or the password is wrong -- never reveal
    // which one it was.
    if (!user || !verifyPassword(password, user.password_hash)) {
      return sendJson(res, 400, { error: GENERIC_ERROR });
    }
    const token = await createSession(user.id);
    res.setHeader('Set-Cookie', sessionCookieHeader(token, SESSION_TTL_SECONDS));
    sendJson(res, 200, { ok: true, email });
  } catch (err) {
    console.error('[auth] login failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error logging you in.' });
  }
}

async function handleLogout(req, res) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  if (token && pool) {
    try {
      await pool.query('DELETE FROM sessions WHERE token = $1', [token]);
    } catch (err) {
      console.error('[auth] logout session delete failed:', err && err.stack ? err.stack : err);
    }
  }
  res.setHeader('Set-Cookie', clearSessionCookieHeader());
  sendJson(res, 200, { ok: true });
}

function getBaseUrl(req) {
  const host = req.headers['host'] || 'rapidrebuttals.com';
  const isLocal = host.startsWith('localhost') || host.startsWith('127.0.0.1');
  return (isLocal ? 'http://' : 'https://') + host;
}

async function handleRequestPasswordReset(req, res) {
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'auth', AUTH_RATE_LIMIT_PER_MINUTE, AUTH_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many attempts -- please wait a bit and try again.' });
  }

  // Same generic "ok" response regardless of whether the email exists, matches, or anything fails
  // downstream -- a password reset endpoint is a classic way to enumerate valid accounts if it
  // responds differently for "no such email" vs. "email sent". This always looks identical from
  // the outside.
  const GENERIC_RESPONSE = { ok: true, message: 'If that email has an account, a reset link is on its way.' };

  if (!pool) return sendJson(res, 200, GENERIC_RESPONSE);

  let parsed;
  try {
    const raw = await readBody(req, 10 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, 200, GENERIC_RESPONSE); // still generic even on bad input
  }

  const email = typeof parsed.email === 'string' ? parsed.email.trim().toLowerCase() : '';
  if (!email || !EMAIL_RE.test(email)) {
    return sendJson(res, 200, GENERIC_RESPONSE);
  }

  try {
    const result = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    const user = result.rows[0];
    if (user) {
      const token = await createPasswordResetToken(user.id);
      const resetUrl = getBaseUrl(req) + '/reset-password.html?token=' + encodeURIComponent(token);
      const emailResult = await sendEmail(email, 'Reset your Rapid Rebuttals password', resetEmailHtml(resetUrl));
      if (!emailResult.ok) {
        // Email delivery failing is a real operational problem, but still never reveal that to the
        // caller -- log it server-side so it's visible in Render's logs, not in the response.
        console.error('[auth] password reset email failed to send to ' + email);
      }
    }
  } catch (err) {
    console.error('[auth] request-password-reset failed:', err && err.stack ? err.stack : err);
  }
  sendJson(res, 200, GENERIC_RESPONSE);
}

async function handleResetPassword(req, res) {
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'auth', AUTH_RATE_LIMIT_PER_MINUTE, AUTH_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many attempts -- please wait a bit and try again.' });
  }
  if (!pool) {
    return sendJson(res, 500, { error: 'Accounts are not configured on this server yet (no DATABASE_URL).' });
  }

  let parsed;
  try {
    const raw = await readBody(req, 10 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON request body' });
  }

  const token = typeof parsed.token === 'string' ? parsed.token : '';
  const password = typeof parsed.password === 'string' ? parsed.password : '';
  if (!token) {
    return sendJson(res, 400, { error: 'Missing or invalid reset link.' });
  }
  if (password.length < 8) {
    return sendJson(res, 400, { error: 'Password must be at least 8 characters.' });
  }

  try {
    const result = await pool.query(
      `SELECT user_id FROM password_reset_tokens WHERE token = $1 AND used_at IS NULL AND expires_at > now()`,
      [token]
    );
    const row = result.rows[0];
    if (!row) {
      return sendJson(res, 400, { error: 'That reset link is invalid or has expired. Request a new one.' });
    }
    const passwordHash = hashPassword(password);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, row.user_id]);
    await pool.query('UPDATE password_reset_tokens SET used_at = now() WHERE token = $1', [token]);
    // Resetting a password is exactly the moment to kill every other existing session on the
    // account too -- if someone else had access via a stolen/shared session, this locks them out.
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [row.user_id]);
    sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error('[auth] reset-password failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error resetting your password.' });
  }
}

// ---- Admin (read-only) -----------------------------------------------------------------------
// Gated on a logged-in session belonging to a user with is_admin = true. This is separate from the
// older ADMIN_TOKEN-header-gated /api/log-query endpoint above, which still works unchanged (it's
// handy for one-off curl/fetch queries); this is the one the new admin.html page itself calls.
async function requireAdmin(req, res) {
  const user = await getSessionUser(req);
  if (!user) {
    sendJson(res, 401, { error: 'Please log in.' });
    return null;
  }
  if (!user.isAdmin) {
    sendJson(res, 403, { error: 'Not authorized.' });
    return null;
  }
  return user;
}

async function handleAdminUsers(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  if (!pool) return sendJson(res, 200, { ok: true, users: [] });
  try {
    const result = await pool.query(
      `SELECT id, email, is_admin, created_at,
              (SELECT max(created_at) FROM sessions s WHERE s.user_id = users.id) AS last_login
       FROM users ORDER BY created_at DESC LIMIT 500`
    );
    sendJson(res, 200, { ok: true, users: result.rows });
  } catch (err) {
    console.error('[admin] users query failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: String(err && err.message || err) });
  }
}

async function handleAdminSummary(req, res) {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  if (!pool) return sendJson(res, 200, { ok: true, totalUsers: 0, totalsByOutcome: [], totalsByGrade: [] });
  try {
    const totalUsers = await pool.query('SELECT count(*)::int AS n FROM users');
    const totals = await pool.query(
      `SELECT outcome, count(*)::int AS n FROM conversation_logs GROUP BY outcome ORDER BY n DESC`
    );
    const grades = await pool.query(
      `SELECT grade_color, count(*)::int AS n FROM conversation_logs WHERE grade_color IS NOT NULL GROUP BY grade_color ORDER BY n DESC`
    );
    const recentSignups = await pool.query(
      `SELECT count(*)::int AS n FROM users WHERE created_at > now() - interval '7 days'`
    );
    sendJson(res, 200, {
      ok: true,
      totalUsers: totalUsers.rows[0] ? totalUsers.rows[0].n : 0,
      signupsLast7Days: recentSignups.rows[0] ? recentSignups.rows[0].n : 0,
      totalsByOutcome: totals.rows,
      totalsByGrade: grades.rows
    });
  } catch (err) {
    console.error('[admin] summary query failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: String(err && err.message || err) });
  }
}

// ---- Account self-service (account.html) -----------------------------------------------------
// GET /api/verify-email?token=... -- the link clicked from the email itself, so this is a plain
// GET with no JSON body, and it redirects rather than returning JSON (nothing is ever waiting on
// a fetch() response for this one). Always redirects somewhere sane even on failure -- a broken or
// already-used link should land the rep back in the app with an honest status, never a raw error
// page.
async function handleVerifyEmail(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const token = url.searchParams.get('token') || '';
  function redirect(query) {
    res.writeHead(302, { Location: '/account.html' + query });
    res.end();
  }
  if (!pool || !token) return redirect('?verify=error');
  try {
    const result = await pool.query(
      `SELECT user_id FROM email_verification_tokens WHERE token = $1 AND used_at IS NULL AND expires_at > now()`,
      [token]
    );
    const row = result.rows[0];
    if (!row) return redirect('?verify=error');
    await pool.query('UPDATE users SET email_verified = true WHERE id = $1', [row.user_id]);
    await pool.query('UPDATE email_verification_tokens SET used_at = now() WHERE token = $1', [token]);
    redirect('?verify=success');
  } catch (err) {
    console.error('[auth] verify-email failed:', err && err.stack ? err.stack : err);
    redirect('?verify=error');
  }
}

async function handleResendVerification(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(res, 401, { error: 'Please log in.' });
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'auth', AUTH_RATE_LIMIT_PER_MINUTE, AUTH_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many attempts -- please wait a bit and try again.' });
  }
  try {
    const result = await pool.query('SELECT email_verified FROM users WHERE id = $1', [user.id]);
    if (result.rows[0] && result.rows[0].email_verified) {
      return sendJson(res, 200, { ok: true, alreadyVerified: true });
    }
    await sendVerificationEmail(req, user.id, user.email);
    sendJson(res, 200, { ok: true, alreadyVerified: false });
  } catch (err) {
    console.error('[auth] resend-verification failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error sending that email. Try again in a moment.' });
  }
}

// GET /api/me -- what account.html (and the small "verify your email" banner on the home screen)
// reads to know who's logged in and whether their email is verified yet. Deliberately minimal:
// just what the client needs to render, never password_hash or anything else from the row.
async function handleMe(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(res, 401, { error: 'Please log in.' });
  try {
    const result = await pool.query('SELECT email_verified, created_at FROM users WHERE id = $1', [user.id]);
    const row = result.rows[0] || {};
    sendJson(res, 200, {
      ok: true,
      email: user.email,
      isAdmin: user.isAdmin,
      emailVerified: !!row.email_verified,
      createdAt: row.created_at
    });
  } catch (err) {
    console.error('[auth] /api/me failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error loading your account.' });
  }
}

async function handleChangePassword(req, res) {
  const user = await getSessionUser(req);
  if (!user) return sendJson(res, 401, { error: 'Please log in.' });
  const ip = getClientIp(req);
  const retryAfterSeconds = checkRateLimit(ip, 'auth', AUTH_RATE_LIMIT_PER_MINUTE, AUTH_RATE_LIMIT_PER_HOUR);
  if (retryAfterSeconds !== null) {
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many attempts -- please wait a bit and try again.' });
  }

  let parsed;
  try {
    const raw = await readBody(req, 10 * 1024);
    parsed = raw ? JSON.parse(raw) : {};
  } catch (err) {
    return sendJson(res, 400, { error: 'Invalid JSON request body' });
  }

  const currentPassword = typeof parsed.currentPassword === 'string' ? parsed.currentPassword : '';
  const newPassword = typeof parsed.newPassword === 'string' ? parsed.newPassword : '';
  if (newPassword.length < 8) {
    return sendJson(res, 400, { error: 'New password must be at least 8 characters.' });
  }

  try {
    const result = await pool.query('SELECT password_hash FROM users WHERE id = $1', [user.id]);
    const row = result.rows[0];
    if (!row || !verifyPassword(currentPassword, row.password_hash)) {
      return sendJson(res, 400, { error: 'Current password is incorrect.' });
    }
    const passwordHash = hashPassword(newPassword);
    await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2', [passwordHash, user.id]);
    // Same reasoning as the forgot-password flow: changing the password is exactly the moment to
    // kill every session on the account, in case access had been shared or compromised. That
    // includes this request's own session -- getSessionUser() never hands back the raw token, so
    // there's no clean way to spare just this one -- simplest and safest is to drop all of them and
    // have the client redirect to login, rather than leave a stale "am I still logged in here?" case.
    await pool.query('DELETE FROM sessions WHERE user_id = $1', [user.id]);
    res.setHeader('Set-Cookie', clearSessionCookieHeader());
    sendJson(res, 200, { ok: true });
  } catch (err) {
    console.error('[auth] change-password failed:', err && err.stack ? err.stack : err);
    sendJson(res, 500, { error: 'Server error changing your password.' });
  }
}

async function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';

  // Gate the real app behind a valid session. This is the actual IP-protection mechanism: the
  // full grading rubric and game logic live in plain JS inside index.html (see the file header),
  // so a login *page* alone means nothing if an unauthenticated request can still just load
  // index.html directly. An anonymous request for '/' or '/index.html' gets the content-free
  // login page instead; only a valid rr_session cookie unlocks the real file. Everything else
  // (avatars, login.html itself) stays ungated. If pool isn't configured (no DATABASE_URL -- e.g.
  // local dev without Postgres wired up) there's no way to check sessions at all, so this fails
  // open rather than locking everyone out of a dev environment that was never going to have auth.
  // Anonymous visitors to "/" (the real homepage) get the marketing landing page, not the bare
  // login form -- per the 2026-12-16 landing-page review, a cold visitor who only ever sees a
  // login box has no reason to sign up. The actual login/signup form now lives at its own
  // /login.html, linked from landing.html's CTA. Logged-in users still get the real app as before.
  if (urlPath === '/index.html' && pool) {
    const user = await getSessionUser(req);
    if (!user) {
      urlPath = '/landing.html';
    }
  }

  // closing.html (the sales closing drill) gets the exact same gate as index.html -- it's a second
  // product sharing this same backend/accounts system (Martin's call, 2026-12-16), not a separate
  // site, so it's gated the same way: no session -> content-free login page instead.
  if (urlPath === '/closing.html' && pool) {
    const user = await getSessionUser(req);
    if (!user) {
      urlPath = '/login.html';
    }
  }

  // account.html (self-service: email verification status/resend, change password) gets the same
  // gate -- there's nothing on it that makes sense to show an anonymous visitor.
  if (urlPath === '/account.html' && pool) {
    const user = await getSessionUser(req);
    if (!user) {
      urlPath = '/login.html';
    }
  }

  // admin.html gets the same treatment, plus an is_admin check: no session -> login page; logged
  // in but not an admin -> a plain 403 (never silently fall back to login.html there, that would
  // look like a bug/loop to a logged-in non-admin who stumbles onto the URL).
  if (urlPath === '/admin.html' && pool) {
    const user = await getSessionUser(req);
    if (!user) {
      urlPath = '/login.html';
    } else if (!user.isAdmin) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not authorized');
    }
  }

  // Resolve against PUBLIC_DIR and make sure we never escape it (no ../ traversal).
  const filePath = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Server error');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/reply') {
    return handleReply(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/demo-reply') {
    return handleDemoReply(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/health') {
    return handleHealth(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/log') {
    return handleLog(req, res);
  }
  if (req.method === 'GET' && req.url.startsWith('/api/log-query')) {
    return handleLogQuery(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/signup') {
    return handleSignup(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/login') {
    return handleLogin(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/logout') {
    return handleLogout(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/request-password-reset') {
    return handleRequestPasswordReset(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/reset-password') {
    return handleResetPassword(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/admin/users') {
    return handleAdminUsers(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/admin/summary') {
    return handleAdminSummary(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/admin/promote') {
    return handlePromoteAdmin(req, res);
  }
  if (req.method === 'GET' && req.url.startsWith('/api/verify-email')) {
    return handleVerifyEmail(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/resend-verification') {
    return handleResendVerification(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/me') {
    return handleMe(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/change-password') {
    return handleChangePassword(req, res);
  }
  // Found live 2026-12-17 (Martin, checking why Google hadn't indexed the site yet): this only ever
  // matched GET, so a HEAD request to ANY path -- including '/' itself -- fell through to the plain
  // 404 below instead of serving the page. HEAD is exactly what a lot of crawlers, SEO checkers, and
  // uptime/link-preview tools send first to see if a URL is even alive before bothering to GET it --
  // a 404 there reads as "this page doesn't exist" regardless of what a real GET would have returned.
  // serveStatic() itself doesn't care which method got it here, so just let HEAD through the same
  // door as GET; it ends up sending a full body on a HEAD response, which is a minor departure from
  // strict HTTP semantics but is what plenty of simple servers do and is harmless to any real client.
  if (req.method === 'GET' || req.method === 'HEAD') {
    return serveStatic(req, res).catch((err) => {
      console.error('[static] serveStatic failed:', err && err.stack ? err.stack : err);
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Server error');
      }
    });
  }
  res.writeHead(404);
  res.end('Not found');
});

server.listen(PORT, () => {
  console.log('Rapid Rebuttals server listening on port ' + PORT);
  if (!ANTHROPIC_API_KEY) {
    console.warn('WARNING: ANTHROPIC_API_KEY is not set -- live replies will fail until it is.');
  }
});

// Graceful shutdown on deploy cutover. Render's free tier does a hard stop/start on deploy -- without
// this, a request that's already in flight (most importantly a live /api/reply or /api/demo-reply call
// out to Anthropic, which can easily take a few seconds) gets yanked out from under it the instant the
// new process takes over, which surfaces to the rep as a bare "fetch failed" / 500. Found live
// 2026-12-16: a d2cb67d deploy went live at 10:18am, and Martin's fiancee hit exactly that error at
// 10:18:12am while mid-round. On SIGTERM, stop accepting new connections and let whatever's already in
// flight finish on its own before the process actually exits, instead of exiting immediately.
function gracefulShutdown(signal) {
  console.log('[shutdown] received ' + signal + ', draining in-flight requests before exit...');
  server.close(() => {
    console.log('[shutdown] all connections closed, exiting.');
    process.exit(0);
  });
  // Render sends SIGTERM and then waits a bounded amount of time before SIGKILL-ing the process
  // regardless -- cap how long we wait for in-flight requests so a request that somehow never
  // finishes can't hang the shutdown forever; 25s comfortably covers even a slow Anthropic call.
  setTimeout(() => {
    console.warn('[shutdown] timed out waiting for in-flight requests, forcing exit.');
    process.exit(1);
  }, 25000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
