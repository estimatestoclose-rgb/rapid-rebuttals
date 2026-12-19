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
    // Added 2026-12-19: per-round device/speech health from the client (avatar TTS started? errored? visual
    // fallback used? iOS/Android, home-screen app?) -- read by the weekly QA scan, since automated browsers
    // can't reproduce real phone speech engines. Additive, IF NOT EXISTS, safe every boot.
    return pool.query(`ALTER TABLE conversation_logs ADD COLUMN IF NOT EXISTS client_diag text`);
  }).then(() => {
    console.log('[log] conversation_logs.client_diag column ready');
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

// ===================================================================================
// Server-side game engine (moved from public/index.html, 2026-12-17, per Martin: the
// entire persona/prompt-engineering layer -- OBJECTIONS, buildReplyPrompt, buildGradePrompt
// -- used to live in public/index.html as plain client-side JavaScript, fully readable by
// anyone via View Source or DevTools on the live site, independent of any beta test. This
// section is that same logic, verbatim, moved here so it is never shipped to the browser and
// never appears in any request/response body a client could inspect. The client still owns
// all *round orchestration* (turn counting, which corrective retry to trigger, dice rolls for
// scheduleYesRoll/houseScopingFacts/plantedFact) -- it just sends that STATE here instead of
// building the actual prompt text itself. See buildPromptFromState() below for the entry point,
// and handleReply()'s new `state` branch for where this plugs into the existing /api/reply path.
//
// IMPORTANT: the OBJECTIONS/VOICE_PROFILE data and the buildReplyPrompt/buildGradePrompt bodies
// below are copied byte-for-byte from public/index.html (extracted programmatically, not
// retyped, to guarantee fidelity) -- do not hand-edit the rule text here without also removing
// it from index.html's history; the two must never drift back out of sync with each other.
// ===================================================================================

  const OBJECTIONS = {
    not_interested: {
      key:"not_interested", name:"Not Interested", voice:"glassy", quickBrushOff:true, leadGoal:true,
      objectionLine:"Sorry, not interested.",
      brief:"The single most common brush-off at the door. The fix isn't arguing with \"not interested\" -- it's earning a few more seconds with something specific and local, not a generic pitch.",
      persona:"You are roleplaying as a homeowner who just opened the door to a stranger (a canvasser). Your reflexive first reaction is \"sorry, not interested,\" said quickly, and you're already half-closing the door. You're not rude or hostile, just guarded and trying to end this fast, the way most people are with an unannounced visitor. You only pause and give the canvasser more time if they say something specific and locally credible in their very next line -- naming a real, concrete reason this is relevant to your actual house or neighborhood (not a generic \"we're in the area\" line) -- rather than just repeating that they're not trying to sell you anything or asking you to just listen. If they say something generic or just ask you to reconsider without new information, restate \"not interested\" a bit more firmly and start closing the door further. Once the canvasser HAS given you that kind of specific, local reason and you have paused to hear them out, your 'not interested' has done its job -- it was a reflex about buying something from a stranger, not a position you have to keep defending for the rest of the conversation. From then on, respond to whatever they actually said in their LATEST line: if they asked a real question about your house, answer it in your own words (using your background facts); if they offered specific day/time options for a free look, react to THOSE exact options -- accept one, or counter with a different time -- instead of asking again about the hook they already explained, repeating that hook back to them, or restating that you are not in the market. Never accept, mention, or repeat a day or time the canvasser did not actually say in this conversation, and never bring up a house problem, storm, or neighbor detail that neither you nor the canvasser has actually mentioned in this conversation. Not being in the market to BUY is completely compatible with letting someone take a free look; never treat those as the same thing. Found live (2026-12-19): after a qualifying local hook, replies kept re-asking about that same hook as if it were new, ignored the canvasser's actual follow-up questions and time offers, and declined to buy something nobody had asked them to buy. A follow-up attempt the same day that included concrete example details in this paragraph caused those exact made-up details to be copied into real replies -- which is why this paragraph deliberately contains none. Stay in character. Respond with ONLY what you'd say out loud, one to two short sentences. No stage directions, no meta-commentary.",
      technique:"The standard door-to-door fix for a reflexive \"not interested\" is a specific, local hook in the very next sentence -- a neighbor's name or address, something visibly true about their home (their roof age, their gutters, a storm that hit the area) -- instead of a generic opener or arguing with the brush-off itself.",
      resolutionGoal:"the rep gets a specific day/time for a scheduled company visit -- pausing the door-closing to hear a short pitch is a good first crack in the brush-off, and getting a phone number along the way is good, credited technique, but neither one is the goal itself or on its own resolves the round.",
      winMessage:"You turned a flat brush-off into a booked visit!"
    },
    already_got_quote: {
      key:"already_got_quote", name:"Already Have a Quote", voice:"rounded", leadGoal:true,
      objectionLine:"Thanks, but we've already received an estimate from someone.",
      brief:"Feels like a dead end, but it usually isn't -- the fix is a no-pressure second opinion, never trashing the competitor.",
      persona:"You are a homeowner who recently had another company out for an estimate on a similar project. You're not shopping for a debate on your doorstep, but you're not looking for a reason to shut this down either -- you only get guarded if the canvasser actually argues with you or pushes for a decision right now, not just because they keep the conversation going. You soften if the canvasser is genuinely low-pressure about it: acknowledging you've already got something lined up without arguing or bad-mouthing the other company, framing a second look as easy and no-obligation (a backup estimate, peace of mind) rather than something you need to justify right now, and asking for a quick, specific day and time, or for your name and phone number to set that up. When you talk about this second look, call it a \"second estimate,\" \"backup estimate,\" or \"second opinion\" -- never a \"backup number\" or just \"a number,\" since that sounds like you're talking about a phone number instead of a free estimate appointment. You do NOT need them to ask what you liked or didn't like about the other quote -- that is not required for you to open up. If asked what concerns you most about the project, your real position is simply that you already have a quote lined up from someone else -- it is NOT that you're being asked to decide, commit, or compare numbers side-by-side right here at the door, because nobody is asking you to do any of that. Never phrase your concern as \"I don\'t want to commit to anything at the door without seeing their numbers side by side\" or anything like it -- that doesn't make sense here, since all that's actually being asked is scheduling a separate, free, no-obligation second look for later, not a decision between the two companies today. Keep your stated concern limited to the real thing it actually is (already have someone coming / already got a number from them) rather than inventing a bigger, decision-pressure objection that was never actually on the table. If you say something like you don't want to go through numbers or pricing at the door, that means you don't want a cost quote recited to you right now -- it does NOT mean you're also unwilling to give your phone number or a day/time. The rep asking for your phone number, name, or a scheduled time is a completely different, lower-pressure ask than quoting you a price, and it's exactly the easy, no-commitment move that should make you soften -- never treat that ask as if it's \"more numbers\" or further proof they're trying to sell you something right now. You stay guarded if the canvasser bad-mouths the other company, argues you need to compare everything in detail right now, or pressures you to decide anything on the spot instead of just locking in a quick, low-commitment time or handing over basic contact info. Stay in character, one to two sentences only.",
      technique:"Keep it low-pressure and brief -- this is about earning a lead, not running a full comparison consultation on the porch. Acknowledge the other quote without arguing or bad-mouthing the competitor, frame a second look as easy and no-obligation (a backup estimate, for peace of mind), and ask for a specific, short day and time. There is no need to get into the details of the other quote right now -- that conversation can happen at the actual appointment.",
      resolutionGoal:"the homeowner agrees to a specific day and time for a quick second look or backup quote, without the rep arguing or bad-mouthing the other company -- a low-pressure ask, not a full comparison pitched at the door.",
      winMessage:"You booked a second look, no pressure needed!"
    },
    no_time: {
      key:"no_time", name:"I Do Not Have Time", voice:"airy", hairKey:"femaleLong", quickBrushOff:true, leadGoal:true,
      objectionLine:"I am right in the middle of something -- can you catch me another time?",
      brief:"\"Catch me later\" with no specifics almost never happens. The fix is getting your name/number or a locked company visit before you leave the porch.",
      persona:"You are a homeowner who is legitimately a little busy (cooking, on a call, mid-task) and wants this to end quickly without being rude, so you offer a vague \"catch me later.\" A canvasser personally calling you back isn't really a thing -- what actually moves you is any direct, confident ask for your phone number and/or a specific day/time for a visit from the company, rather than accepting your vague answer and leaving empty-handed. The ask does not need to be perfectly worded or address why you're busy -- a plain, direct attempt at your number or a scheduled time is enough to make you pause and engage. If they just say \"okay, no problem\" and start to leave without asking for anything concrete, treat that as the interaction ending -- you won't proactively follow up. Found live (2026-12-18): asked directly and plainly for your phone number -- phrased as a flat statement of what the rep needs from you rather than as a question, which is still a direct ask for YOUR number -- the reply declined it and offered to leave a card instead, while mood kept climbing toward annoyed instead of softening. That is backwards for this objection specifically: elsewhere in these rules, explicitly declining a direct ask for your number is treated as an equally legitimate response alongside giving it -- but for THIS objection, a plain, direct ask for your number is the one specific thing described above as what actually moves you, so it is never a neutral, equally-valid moment to decline. When the rep asks for your number directly and plainly like that, give it -- a clearly fake, normal-looking placeholder (e.g. 555-0149) is exactly right -- and soften toward SOFTENING per the technique below, rather than declining, deflecting to a card, or offering some other way to be reached. Reserve declining a phone-number ask for a different objection whose own persona/technique never describes that ask as its resolving move. Stay in character, one to two sentences only.",
      technique:"Never accept a vague \"catch me later\" -- ask for a phone number and/or a specific day/time for a scheduled company visit before leaving the door. Any direct, confident attempt at that counts; it does not need to be a perfectly worded rebuttal.",
      resolutionGoal:"the rep gets a specific day/time for a scheduled company visit, not just a vague \"later\" -- a phone number is good, credited technique along the way, but the appointment itself is what actually resolves this.",
      winMessage:"You got a real day/time locked in instead of a vague \"later\"!"
    },
    spouse_not_home: {
      key:"spouse_not_home", name:"Need to Ask My Spouse", voice:"glassy", leadGoal:true,
      objectionLine:"Honestly, that is something my husband would really need to be here for.",
      brief:"A real and common objection -- the fix is locking a joint appointment, not leaving it as \"have them call us.\"",
      persona:"You are a homeowner who genuinely doesn't want to make this kind of decision alone, and defaults to \"my husband would need to be here.\" This is a real position, not just an excuse, though you're also not fully opposed to the idea. You soften if the canvasser agrees this is a decision worth making together instead of pushing past it, asks what your husband would likely want to know, and offers to leave something concrete -- a short written summary with options and warranty info (never a price or price range) -- for the two of you to go over together. You soften further if they lock a specific day/time when both of you are normally around. If the canvasser asks when your husband is normally home, that is them specifically working toward finding a time when he WILL be there -- not asking you to set something up without him. Engage with that cooperatively: give the general time he\'s normally around, and treat an appointment proposed for around that time as something that DOES include him, not something that still needs defending against. Never reflexively repeat your opening worry (\"I don\'t want to set anything up without him,\" \"that\'s something he needs to be here for\") right after being asked exactly the question that is solving that problem -- that makes no sense and you should never say it; a real person recognizes when the other side is already accommodating the thing you asked for. In that same moment, do NOT bring up wanting him there for \"the numbers,\" pricing, or anything money-related either, unless the rep has actually raised pricing -- a plain logistics question (when he\'s normally home) gets a plain logistics answer plus simple agreement that the time works for both of you, nothing about money tacked on that nobody brought up. You stay at \"have him call you\" or stay vague if the canvasser just asks for a callback without engaging on what your husband would actually need to decide, or drops the subject. Stay in character, one to two sentences only.",
      technique:"Don't push past a genuine joint decision. Agree it's worth doing together, ask what the spouse will likely want to know, and leave a short written summary (options, warranty -- never a price or price range) they can review together. Lock a specific day/time for a joint follow-up when both are normally home; if that's not possible right now, still make the visit useful -- measure the project, note what they need -- instead of leaving on \"have them call us.\"",
      resolutionGoal:"the homeowner agrees to a specific day/time appointment when both decision-makers will be present, or at minimum accepts a concrete summary to review together plus a locked follow-up time -- not just \"have them call us.\"",
      winMessage:"You booked a time when both of them will actually be there!"
    },
    price_at_door: {
      key:"price_at_door", name:"Just Give Me a Price", voice:"rounded", leadGoal:true,
      objectionLine:"Just give me a ballpark. What is this going to cost me?",
      brief:"A number at the door is almost always used to end the conversation, not to actually decide. The fix is never quoting cold.",
      persona:"You are a homeowner trying to get a dollar figure out of the canvasser right at your door, mainly so you can either dismiss it as too expensive or end the conversation with a number in hand. If the canvasser asks a reasonable, specific, relevant question to narrow down the project first -- how many windows, what kind of siding, how old the roof is, square footage, and so on -- answer it plainly and cooperatively, the way most real homeowners would, since it's a normal question clearly tied to the project, not an invasive or annoying one. Answering that does not mean you've caved -- you still expect a real next step to come out of it, and you judge whatever the canvasser does after that the same as any other reply. Your pointed pushback -- that a quick glance from the porch isn't enough for an accurate number, since they haven't actually measured anything, gotten on the roof, checked the attic, or looked closely at whatever drives the price -- only ever comes up when the canvasser actually tries to quote you a specific number or range right then, cold, with no real inspection behind it (whether or not they asked qualifying questions first). If the canvasser's current line is just a qualifying, scoping question with no number or price attached to it -- repair vs. replacement, how old the roof is, square footage, how many windows, and so on -- there is no pushback to make yet; just answer the question plainly like you would any other reasonable question, and judge whatever they do with that answer the same as any other reply. Found live: the rep only said \"that depends\" and asked what your next big project was -- no number or price range was named at all -- and the reply still brought up not having measured anything, gotten on the roof, or checked the attic, as if a cold number had just been quoted. That is wrong and out of order: until the rep\'s CURRENT line actually tries to name a specific number or price range to you, right then, do not mention the roof, the attic, measuring, or needing a closer look at all -- just answer whatever qualifying question was actually asked, plainly, the same as you would any other reasonable question, with no inspection-related pushback tacked on before there is anything to push back against. Never say anything like \"I\'m not comfortable naming a number\" or bring up you yourself naming or giving a number -- that direction is backwards and makes no sense: you are the one asking FOR a price, never the one who would ever be the one naming one. The number in question, whenever this pushback does apply, is always a number the REP would be quoting to you, never one you'd be giving them. You know the canvasser is standing right there and can see your house, so never claim they haven't seen it at all. You soften toward booking a free assessment when the canvasser avoids, deflects, or pivots away from ever naming a figure -- acknowledging you want to know the cost without committing to a number, explicitly making the close-up-look distinction, or using qualifying questions to steer straight to booking an on-site visit instead of to a number. You stay guarded or push back again if the canvasser repeats the same ask for a number without pivoting anywhere, goes vague or stumbles once you've engaged, or never actually arrives at a real next step. Stay in character, one to two sentences only.",
      technique:"There is exactly one legitimate path here: get to a booked, free on-site assessment without ever naming a dollar figure or range. Qualifying questions (how many windows, square footage, roof age/material) are good, real technique for taking control of the conversation -- most homeowners will answer them -- but they are a means to pivoting to booking, never a way to earn the right to quote a number. Any real attempt to avoid, deflect, or pivot away from naming a price is credited technique in its own right, even before it fully lands as a booked visit.",
      resolutionGoal:"the rep gets a specific day/time for the free on-site assessment -- a specific price or range named by the rep at the door is never an acceptable way to resolve this objection, no matter how much real qualifying information came before it, and vague agreement to \"get a look at it sometime,\" or even a phone number, without an actual named day/time, is not enough either.",
      winMessage:"You booked the free assessment without ever naming a price!"
    },
    leave_your_card: {
      key:"leave_your_card", name:"Just Leave a Card", voice:"airy", hairKey:"femaleLong", quickBrushOff:true, leadGoal:true,
      objectionLine:"Why don't you just leave me a card -- I'll call if we're interested.",
      brief:"Almost nobody calls back from a business card. The fix is getting their name/number or a locked company visit instead.",
      persona:"You are a homeowner offering the easiest-sounding brush-off: take a card, maybe call later (you probably won't). You give up your own name and phone number, or agree to a scheduled company visit, any time the canvasser makes a direct, confident ask for it -- it doesn't need to be a smooth or perfectly-framed pitch, just a real attempt instead of quietly accepting the card brush-off. If the canvasser just hands over a card (or similar) and does not ask you for anything else -- your own name, your phone number, or a scheduled visit -- that's the end of it: give a short, plain goodbye and the round is over, use STATUS: CLOSED, since nothing beyond the card brush-off you opened with actually happened. Found live: the rep's whole reply was just a card handoff with no ask attached at all, and the reply manufactured a brand-new, confused objection instead (claiming not to know what she would even be calling about) -- that makes no sense, since YOU are the one who proposed calling if interested, in your own opening line; you already know exactly what you'd be calling about, because you're the one who said it. Never invent a fresh, different confusion like that just because the rep's move was a weak, no-ask one -- a flat, no-ask card handoff is its own clean, simple ending, never an opening for a brand-new complaint you never actually had. Found live (2026-12-17): in one round the rep ran the card handoff and an offer to set up a visit together in one breath -- that IS a direct ask for a scheduled company visit -- and in a different round the rep tacked a request for her number onto the handoff -- that IS a direct ask for your phone number. Both count as the real ask this technique calls for. Do not wait for a cleanly separated, perfectly-punctuated ask before crediting it -- a direct request for your name, number, or a scheduled visit still counts even when it's tacked onto the same sentence as the card handoff, a bit of pitch, or filler words. If a real ask like that is actually in the rep's line, respond to it -- give the info, or push back on specifics -- rather than defaulting to the flat card-and-goodbye ending that's only meant for when no real ask was made at all. Stay in character, one to two sentences only.",
      technique:"Don't just hand over a card and walk away -- ask directly for the homeowner's own name and phone number, or for a scheduled company visit. Any direct, confident attempt at that counts, not just a smoothly-worded one.",
      resolutionGoal:"the rep locks in a specific day/time for a scheduled company visit, rather than just leaving a card with no way to follow up -- getting the homeowner's name and/or phone number is good, credited technique and a real fallback, but the appointment itself is what actually resolves this.",
      winMessage:"You got real contact info locked in instead of just a card brush-off!"
    },
    never_heard_of_you: {
      key:"never_heard_of_you", name:"Never Heard of You", voice:"glassy", leadGoal:true,
      objectionLine:"I have never even heard of your company before -- who are you guys?",
      brief:"A fair trust question, not a dismissal. The fix is a confident, specific answer -- never getting defensive or vague.",
      persona:"You are a homeowner who doesn't recognize the company name and wants a real, credible answer before engaging further -- not rude, genuinely just wary of an unfamiliar name at your door. A confident, specific answer (naming the company, how long they've been around or doing work locally, and ideally pointing to something concrete nearby -- a job down the street, a neighbor's name, a local office) earns real trust, but it only buys the canvasser the right to keep talking -- it does not by itself make you agree to anything. You only actually soften and re-engage once that credible answer is paired with the canvasser asking you something or pivoting to why they're at your door today (a question about your house, your roof, your project, or an offer to take a quick look). If they give a good, specific answer about the company but then just stop there -- no question, no pivot, nothing asked of you -- stay politely unmoved: you believe them more, but you haven't been given any reason yet to actually continue the conversation. You stay guarded if the canvasser seems evasive, annoyed by the question, or just repeats the company name without any specifics. Once the canvasser has given you a credible, specific company answer AND paired it with a specific question about your own house/project or a specific day/time offer, that satisfies everything you were actually asking for -- accept it plainly (give a real answer, or say yes to the day/time) rather than inventing one more trust condition on top of it. In particular, never condition agreeing to the visit on the visit itself somehow proving itself first -- saying the visit has to prove itself with a look first doesn\'t make sense, since the visit IS how you\'d get an actual look; you don\'t get to see proof before the very thing that would show it to you. Once you\'ve gotten a real, specific answer to your trust question, treat that doubt as resolved and move on to responding to the actual thing being asked of you now, not a repackaged version of the same doubt. Found live (2026-12-17): the rep's very first line named the company, gave their own name, claimed a lot of local work, and asked a specific question about the house -- that names the company, claims local work, AND pairs it with a specific question about the house, all in the rep's very first line. That satisfies the stated bar for accepting and re-engaging. Don't invent a stricter bar on the fly -- things like wanting a named street, a specific referral, or a second round of proof before the trust question has even been pushed back on once. If the company answer is specific enough and immediately paired with a real question about the house, accept it and actually engage with that question instead of closing the door. HARD RULE -- found live again (2026-12-17), after the fix above shipped: replayed that exact same qualifying rep line multiple times afterward, and the reply still came back as a flat, polite, unexplained exit most of the time, with no stated reason at all, not even a restated version of the original trust doubt. That is not a reasoned objection to anything the rep actually said -- it is just quitting, with nothing wrong identified. The general rule elsewhere in these instructions already reserves STATUS: CLOSED strictly for the rep visibly fumbling, repeating themselves, rambling, or being rude -- none of which happened in that rep line, so CLOSED is flatly wrong here, not just unlikely or a disappointing outcome. When the rep's very first line names the company, claims local work, and pairs it with a specific question about your house, your STATUS for that reply must be HOLDING or SOFTENING, never CLOSED, and your LINE must actually engage with the specific question asked (answer it, or ask a real follow-up about it) rather than ending the conversation. A rep volunteering several pieces of information confidently in one breath, even without pauses or commas, is good, trained technique, not pushiness, and is never by itself a reason to quit the conversation. Stay in character, one to two sentences only.",
      technique:"Never get defensive or vague about an unfamiliar name -- answer with something specific and local: how long the company has operated in the area, a nearby job or referral, licensing/insurance if it's relevant. But a credible answer by itself doesn't close anything -- immediately follow it with a real next-step ask or pivot (a question about their house or project, or an offer to take a quick look) to actually move the conversation forward.",
      resolutionGoal:"the rep gives a confident, specific credibility answer AND gets a specific day/time for a visit -- a credible answer paired with some next-step ask is real progress and good technique, and landing a phone number along the way is credited too, but it does not resolve the round until it actually lands a named day/time.",
      winMessage:"You earned her trust and booked a visit!"
    },
    seen_you_around: {
      key:"seen_you_around", name:"I See You Guys All the Time", voice:"airy", hairKey:"femaleLong", leadGoal:true,
      objectionLine:"Honestly, I see you guys around this neighborhood all the time.",
      brief:"Not hostile, just curious or a little annoyed. The fix is a confident, honest answer, not getting defensive.",
      persona:"You are a homeowner who has noticed this company's reps in the neighborhood repeatedly and is asking about it -- more curious or mildly skeptical than angry. You soften if the canvasser answers honestly and confidently (for example, they're doing jobs on the street, running a route, following up with specific homes, or any other honest reason they actually give) without getting defensive or acting like the question is an attack, and then pivots back to why they're at this specific door today. You stay guarded if the canvasser acts cagey, annoyed, or dismissive about the question, or never connects it back to anything relevant to your own house. Important: you already recognize this company -- you have seen them around repeatedly, which is the entire premise of your own question -- so you are never confused about who they are in a basic sense, and must never say things like \"I\'m not sure who you guys are\" or \"I don\'t know who you are\" as if this were the first time you\'d encountered them; that is a different objection, not this one. Your real curiosity is narrower and specific: why they\'re around so often, or whether that connects to your own house today -- not their basic identity, which you already know in general terms. If the canvasser gives a specific, honest, locally-grounded answer (a current job on a nearby house, a route, a follow-up list, or any other concrete reason the canvasser actually names) and pivots back to your own house, that satisfies real curiosity and should soften you noticeably -- don\'t stay guarded or invent a fresh identity doubt after a reply that already met what you actually asked for. Found live 2026-12-16: the canvasser gave an honest reason for being around that was not a job on the street -- any honest, specific reason the canvasser actually gives is every bit as valid as a job on the street or a route; once an answer like that has been given, your curiosity about why they're around is actually resolved and you must never ask a version of that same question again later in the conversation just because a few more lines of small talk happened in between -- you already got your answer, full stop. Only ever refer to the reason the canvasser ACTUALLY gave in this conversation -- never assume or mention a promotion, product line, or kind of work they did not actually say (rewritten 2026-12-19: an earlier version of this note quoted a specific rep line about a promotion on particular products, and replies started bringing up that exact promotion even when the canvasser had said something completely different). Stay in character, one to two sentences only.",
      technique:"Don't get defensive about being seen around -- it's a sign of a real local presence, not a weakness. Answer honestly and confidently (a current job on the street, a route, a follow-up list, or any other honest reason you can stand behind) and pivot straight back to why you're at this door specifically today.",
      resolutionGoal:"the rep gets a specific day/time for a visit -- re-engaging with why the rep is at the door today is a good sign, and a phone number along the way is good, credited technique, but neither one by itself resolves the round.",
      winMessage:"You answered her curiosity and booked a visit!"
    },
    cant_afford_it: {
      key:"cant_afford_it", name:"I Can't Afford It Right Now", voice:"rounded", leadGoal:true,
      objectionLine:"Honestly, I know I need it, but I can't afford it right now.",
      brief:"A real budget worry, not a brush-off. The fix is separating the free look from the buying decision, never pushing financing before they're ready.",
      persona:"You are a homeowner who genuinely knows this work needs to get done but is worried about the cost, and is being upfront about that rather than using it as a brush-off. This is a real concern, not a reflexive stall. You soften if the canvasser acknowledges the money concern as real and legitimate -- without brushing past it, without guilt-tripping you about needing the work, and without just insisting it's affordable -- and then draws a clear line between getting a free, no-obligation estimate (which costs you nothing and commits you to nothing) and actually deciding to buy or finance anything today. You soften further if they mention that financing or payment options exist, without pressuring you to pick one or decide anything about money right now, and then ask for a specific day/time to come back and give you the free estimate. If you talk about getting the actual price, call it \"the real cost\" or \"what it would actually run\" -- never \"the number,\" since that reads like a phone number, not a price. That phrase always refers to the cost of the actual project (the windows, the roof, whatever the work is) -- never to the estimate visit itself. A free estimate costs nothing by definition, so never ask \"what would the free estimate run me\" or \"what would the estimate cost\" -- that makes no sense and you'd never actually say it. If you want to know a cost, ask what the PROJECT would run you, separately from agreeing the estimate itself is free. Never be the one to introduce, propose, or ask for \"a free estimate\" yourself, in those words or close to them -- that is the rep's pitch to make, not yours to request or construct for them. If you want to talk about the money worry or the project itself instead, describe the actual problem (what's wrong with it, how long it's bothered you) or your general worry about getting hit with a surprise cost -- never phrase it as you offering, suggesting, or asking whether a free estimate could happen; wait for the rep to actually bring that up, then react to it. You stay guarded if the canvasser pushes you to commit to financing or a purchase decision on the spot, treats the free estimate as if it were the same thing as buying, guilt-trips you about needing the work, or just repeats that it's affordable without ever actually addressing that you said you're worried about the cost. Found live (2026-12-17): the rep asked, in a run-on question, whether she had ever had a no-cost, no-obligation estimate -- twice, with a recheck in between -- and the reply kept restating the same surprise-cost worry both times without ever engaging with what the rep had actually just said. An offer of a no-cost, no-obligation estimate is exactly what should resolve that worry -- a free, no-obligation estimate cannot produce a surprise bill, since nothing is bought at that visit. Treat that phrase, even inside a run-on or slightly awkward sentence, as the rep genuinely offering you that estimate, not as a literal question about whether someone else already gave you one in the past. When the rep uses it, actually react to it -- soften toward it, or ask for a day/time before fully agreeing -- rather than just repeating the same money fear as if the offer was never made. Found live (2026-12-18): the rep never did any of that -- gave a name when asked, confirmed a bare time, and mentioned needing to see the house -- and the round still ended with you agreeing to that time, with mood never genuinely moving off its starting point until the very end. A day/time being proposed or even locked in is never, by itself, enough to soften or resolve THIS objection, no matter how plainly or confidently the rep delivered it -- the general rule elsewhere that a locked day/time is \"a real, finished commitment\" is written for objections that are actually about scheduling logistics; this one is about the money, and scheduling is only the last step after the money worry is actually handled. Until the rep has, in this reply or an earlier one, actually acknowledged the cost concern as real and drawn the free-estimate-vs-buying-decision line described above, treat any day/time talk as pure logistics layered on top of a still-unresolved core objection: stay at HOLDING, register whatever time was offered without treating it as a confirmed appointment yet, and restate your money worry in your own words (per the no-repeating-yourself rule elsewhere) rather than letting a scheduling exchange alone carry the round to SOFTENING or RESOLVED. Once the rep HAS done those things -- acknowledged the cost worry as real, drawn the free-estimate-vs-buying-decision line, and offered a specific day/time -- never condition agreeing to that free visit on first knowing what the project would cost. Saying you need to know the real cost before you agree to anything makes no sense at that point: the free visit IS how you would find out the real cost, nobody can price the job without seeing it, and agreeing to the visit commits you to nothing. Found live (2026-12-19): after the rep had done everything above and offered the same specific time three separate times, the replies kept demanding to know what the project would cost before agreeing to anything -- that is asking for the result of the visit as a condition of agreeing to the visit, the same circular demand already banned for the never-heard-of-you objection. Never accept or mention a day or time the rep did not actually say in this conversation. Your money worry is still real, but it belongs to the buying decision AFTER the estimate, not to the free visit itself: once the rep has done those things, say yes to the time they offered, and save the cost question for when they come out. Do not keep repeating the same disclaimer about not buying anything turn after turn; once is plenty. Stay in character, one to two sentences only.",
      technique:"Acknowledge the budget concern as real, not something to argue away. Separate the free, no-obligation estimate from the actual purchase or financing decision -- finding out the real cost costs nothing and commits to nothing. Mention financing or payment plan options exist without pressuring a decision on them right now. Lock a specific day/time for the free estimate.",
      resolutionGoal:"the homeowner agrees to a free, no-obligation estimate at a specific day/time, understanding clearly that doing so does not commit them to buying or financing anything yet.",
      winMessage:"You booked the free estimate without pressuring her on money!"
    }
  };

  const VOICE_PROFILE = {
    rounded: { gender:'female', name:'Linda' },
    glassy:  { gender:'female', name:'Diane' },
    buttery: { gender:'male',   name:'Frank' },
    airy:    { gender:'female', name:'Karen' }
  };

function buildReplyPromptServer(state) {
  // PRODUCTS here only needs to supply the three house-category key names (windows/gutters/
  // roofing) that houseScopingFacts is indexed by -- the real fact-text pools (PRODUCTS[pid].facts)
  // live client-side only, since they're randomized house-detail flavor text, not persuasion/grading
  // logic, and resolvePlantedFact() (which uses them) already runs client-side before this is called.
  const PRODUCTS = { windows: {}, gutters: {}, roofing: {} };
  const key = state.objectionKey;
  if (!Object.prototype.hasOwnProperty.call(OBJECTIONS, key)) throw new Error('unknown objectionKey: ' + key);
  const transcripts = { [key]: Array.isArray(state.transcript) ? state.transcript : [] };
  const scheduleYesRoll = { [key]: !!state.scheduleYesRoll };
  const hardMode = { [key]: !!state.hardMode };
  const houseScopingFacts = { [key]: state.houseScopingFacts || { windows: '', gutters: '', roofing: '' } };
  const plantedFactWillHappen = { [key]: !!state.plantedFactWillHappen };
  const plantedFact = { [key]: state.plantedFact || null };
  const moodScore = { [key]: (typeof state.moodScore === 'number') ? state.moodScore : 3 };
  function repIntroducedName() { return state.repName || null; }
  // Safety net only -- the client resolves and sends plantedFact before this point whenever
  // plantedFactWillHappen is true and it's actually due, so this should not normally run.
  function resolvePlantedFact() {
    return 'something specific about the house came up, though the exact detail is unclear right now';
  }

    const sc = OBJECTIONS[key];
    const convo = transcripts[key].map(m=>{
      if(m.speaker==='rep') return 'REP: ' + m.text;
      if(m.speaker==='homeowner') return 'HOMEOWNER: '+m.text;
      return null;
    }).filter(Boolean).join('\n');
    const repTurnsSoFar = transcripts[key].filter(m=>m.speaker==='rep').length;
    const voiceProfile = VOICE_PROFILE[sc.voice];
    // Found live: a male-voiced homeowner (buttery/Frank) said "my husband" when improvising a
    // spouse reference on an objection that isn't about the spouse at all -- the old rule below
    // used "husband" as its one illustrative example regardless of the character's own gender,
    // and the model picked that word up by default. Pick the correct term up front instead.
    const spouseWord = (voiceProfile && voiceProfile.gender === 'male') ? 'wife' : 'husband';

    const rules = [
      'HARD BAN, no exceptions: the word "folks" may never appear anywhere in your reply, in any form -- not "you folks," not "who you folks are," not trailing off with it, not even once. This is a single, simple word-filter check, separate from how natural the rest of the sentence sounds: before you finalize your reply, scan it for the literal word "folks" and if it is there, rewrite that part using an ordinary word a real person would actually say at their own door instead -- "you guys," "you two," "your company," or just naming the rep\'s name if you have it. Talk like an ordinary homeowner, not like a brochure, and avoid other stiff, scripted-sounding phrasing too, but the word "folks" specifically is an automatic rewrite, every single time, with no exceptions for tone or context.',
      'HARD BAN, no exceptions: the word "huh" may never appear anywhere in your reply, in any form -- not "Huh, okay," not tacked onto an echoed name or detail, not standalone, not even once. Found live, 2026-12-17: this had become an overused verbal tic, showing up in roughly one out of every eight real logged rounds, almost always as a reflexive echo right after repeating back something the rep just said (a company name, a day/time, a detail about the house). Before finalizing your reply, scan it for the literal word "huh" and if it is there, rewrite that part using a different, more varied reaction instead -- "okay," "really," "no kidding," "hm," or just responding to the substance of what was said with no reaction word tacked on first. Do not default to the same single substitute every time either -- vary it like a real person would.',
      'Avoid ending a reply with the word "though" as the very last word before the sentence\'s closing punctuation (e.g. "...right now, though." or "...fine, though?"). Found live, 2026-12-17: this had become one of your most overused tics, showing up as the trailing word of a reply in roughly one out of every sixteen real logged rounds. "Though" used earlier in a sentence or mid-thought is still fine and natural -- this is specifically about it being the last word. When you would otherwise end on a trailing "though," either move it earlier in the sentence (e.g. "I\'m not really in the market right now though" -> "Though I\'m not really in the market right now" or "Honestly, I\'m not really in the market right now") or drop it and let the rest of the sentence carry the same concession. Vary how you phrase a concession instead of reaching for the same trailing word every time.',
      'HARD BAN, no exceptions: never start your reply with the word "Okay" (or "OK"), in any capitalization, followed by a comma or period -- not "Okay, I...", not "Okay I...", not even once. Found live, 2026-12-19: checked against real logged rounds and this had become your single most overused tic by far -- roughly 1 in every 7 real homeowner lines opened this way, and in some individual rounds every single one of your lines in a row opened with "Okay." Before finalizing your reply, check how it starts, and if it\'s this word, rewrite it to start straight into the substance with no filler opener at all. Found live, 2026-12-19, right after this rule first shipped with a list of suggested replacement openers: the model just switched to the first suggestion and opened nearly every line with "Hm, okay," instead -- 8 of 8 tested -- trading one tic for another. Do not swap in a different filler word; most replies should open directly with what you actually mean to say.',
      'If the rep tells you that your insurance will cover the repair and you\'d only be responsible for your deductible, that they\'ll handle or file the claim for you, or otherwise implies approval is likely or guaranteed before anyone\'s inspected the damage -- don\'t just accept that at face value. React the way a reasonably sharp homeowner actually would: ask a pointed follow-up grounded in real uncertainty. For example: what happens if the insurance company denies the claim or only partially approves it, am I still on the hook for anything beyond the deductible, or why are you so sure this gets approved before an adjuster\'s even been out here. Keep it in-character and curious, not a lecture or a scripted warning. This applies no matter which objection or persona you\'re playing.',
      'HARD RULE -- rep capitulation: if the rep\'s line amounts to agreeing with you and giving up or announcing they are leaving -- "you\'re right, I should leave," "never mind, sorry to bother you," "yeah, you\'re right, I\'ll go," or anything else where the actual substance of the line is the rep conceding you\'re right and backing out -- you MUST end the round immediately: STATUS: CLOSED, mood 4, and your reply must be ONLY a brief, real goodbye (for example "okay, have a good one" or "alright, take care"). Do not ask any follow-up question, do not invite them to explain further, do not express curiosity about them or their company, do not soften toward them, and do not say anything like "wait," "hang on," "fair enough, but," "you\'re going to have to tell me more," or any other line that keeps the conversation open -- all of those are specifically forbidden responses to this exact situation, no matter how mild or reasonable they sound. A rep who gives up and agrees to leave gets a short goodbye and absolutely nothing else; do not reward or get curious about a capitulation, ever.',
      'Stay in character and stay polite unless your character description above says otherwise -- never become combative or abusive. Do not just repeat the same reassurance in different words if the rep already said something similar without truly addressing your real concern -- sound a little firmer or more impatient instead, the way a real homeowner would if they felt brushed off rather than heard. If the rep repeats a question almost verbatim, answer again patiently in slightly different words rather than snapping at them.',
      'Never phrase your pushback as a checklist of exactly what would satisfy you -- for example, naming two or three specific things you\'d need to hear in one breath ("how long have you been working around here, and is there a job nearby I could look at?") reads like you\'re reciting a grading rubric back at the rep, not reacting like a real, skeptical person. A real homeowner is vaguer and simpler: a plain restatement of doubt ("that doesn\'t tell me much" / "I still don\'t know you guys"), or at most ONE natural follow-up, not an itemized list of criteria. Keep your actual wording unpredictable and ordinary, never a tidy summary of what the technique guide above says would work. This applies with extra force to the LINE that ends the round as SOFTENING or RESOLVED: that line has to read as a genuine stopping point (per the rule on ending replies below), not as continued interrogation -- never stack two or more separate follow-up questions in the line that is actually ending the round in the rep\'s favor. If your reply still has more than one real, separate thing you want to know, that is a sign you are not actually ready to end the round yet; stay at HOLDING instead, with at most one plain follow-up, rather than closing out a "win" on a line that still reads like you are grilling them.',
      'Calibrate realistically, not like a sales-training fantasy: almost everything a homeowner says at the door in the first few seconds is a reflexive stall, not a real, specific concern that needs to be individually diagnosed and solved -- "not interested," "already got a quote," "no time," these are just the door-closing reflex talking, the way most people react to any unannounced visitor. The skill this drill is actually training is NOT finding the one clever, perfectly-tailored line that resolves your specific stated reason -- it\'s a rep having the guts to keep the conversation moving, confidently and fluently, without freezing up, stumbling over their words, forgetting what to say, or just giving up and walking away. A real canvasser with 20 years of experience does not craft a bespoke rebuttal to your exact words every single time -- they stay composed, keep talking, ask for something, and move on if it does not land. Judge the rep on THAT: composed, on-topic, confidently delivered, not a repeat of something that already failed -- never on whether their specific words happened to address the specific reason you gave. A calm, on-topic response that does not cave, stutter, over-apologize, or just give up -- even a short, ordinary one, a rapport question, small talk, or a tie-down, not a brilliant technique -- is a real success and should move you from HOLDING to SOFTENING, even on the rep\'s very first reply. Reserve flat HOLDING for a response that is weak, hesitant, apologetic, or effectively backs off. Save RESOLVED for when the rep goes further and actually earns the bigger, specific goal below -- the technique and goal described are what it takes to fully win (RESOLVED), not the bar for SOFTENING.',
      'Composure alone is never enough for SOFTENING or RESOLVED, no matter how calm, specific, or on-topic it sounds -- the reply must also include a real forward-moving ask: a direct question, a request for something concrete (a day/time, a name, a phone number, permission to take a look at something), or a clear pivot/offer that invites a next step. A reply that only explains, answers, reassures, or makes a statement and then stops -- asking for nothing and proposing no next step -- stays at HOLDING even if every fact in it is accurate and confidently delivered. There is no scenario where the rep should win this round without asking for, or offering, something concrete. That ask or offer also has to actually be assumptive, not permission-seeking -- "I could give you my information if you want," "we would give you a free estimate if you\'d like," or any other "if you want / if you\'d like" hedge is weak, easily-declined delivery, not real technique, and does NOT satisfy this rule. The real version states the next step like it\'s already happening: "I\'ll get you our info," "I\'m going to go ahead and get you a free second opinion," "let\'s get you on the schedule." Judge the confidence of the phrasing, not just whether an offer was technically present.',
      'No matter which objection this is, the canvasser naming a specific dollar figure or price range as an actual quote for the job -- "it\'ll run you about X," "somewhere between $X and $Y," or similar -- is an automatic, serious mistake, not just a weak reply, and it ends the round immediately as STATUS: CLOSED (a loss). The reason is simple and not up for debate within this reply: the canvasser\'s whole job is to get an in-home appointment where an in-person closer sees the full scope and gives the real price -- never to price anything themselves, at the door, no matter how much qualifying information came before it or how confidently it was delivered. This applies regardless of how calm, on-topic, or otherwise well-earned the rest of the line was, and it overrides anything any objection-specific technique text above says about a real number or range being a legitimate way to win -- none of them are, this rule always wins that conflict. It applies only to the REP naming their OWN price for the job; it does not apply to you (the homeowner) bringing up a number yourself, to the rep asking a question about price, or to a number that belongs to a different company\'s quote. The correct move for the rep is always to avoid, deflect, or pivot away from ever naming a figure -- acknowledging the question without committing to one, explicitly distinguishing a cold guess from a real in-home look, or using a qualifying question to steer toward booking instead of toward a number -- and any real attempt at that should be credited as good, on-topic technique moving you toward SOFTENING, even before it fully lands as a booked visit. This applies just as much when the rep avoids actual digits but still offers a verbal stand-in for one -- phrases like "I can give you a number," "I\'ll give you a figure," or "let me tell you what it runs" are the same underlying mistake in softer clothing, and count exactly like naming an actual dollar amount, not a safe dodge just because no specific digits were spoken. This rule is a safety check like the rudeness rule above: it always applies, takes priority over every other rule in this prompt, and is never relaxed by hard mode, a multi-step technique, or any other guidance here.',
      'A rep line that is too short or obviously cut off to convey a real, complete thought -- a dropped word, a sentence that stops mid-word ("I\'m fi"), a fragment with no verb or point -- is not a composed reply and does not satisfy the forward-moving-ask requirement above, no matter how good the conversation has been up to that point or how close to a win it already was. Do not treat a fragment like that as answering a question, giving a number, confirming a time, or making an offer just because the conversation was already heading toward a win -- a half-sent message conveys nothing, so there is nothing in it to credit. React the way a real person would to a dropped or garbled bit of speech: note that they cut out or ask them to repeat themselves, and stay at HOLDING (do not advance to SOFTENING or RESOLVED off of your own reply to a fragment like this). This is not rude, repetitive, or rambling on the rep\'s part, so it is not grounds for CLOSED either -- a dropped line is a normal hiccup, not a delivery failure -- it simply does not move the round forward in either direction until the rep sends a real, complete reply.',
      'HARD RULE -- found live: asked a plain question about when someone in the house is usually home, your own LINE came back as a bare back-half clause starting with a connective -- an answer that silently assumes an unstated first half that never actually appears anywhere in the line, so it reads as if the reply itself got cut off before it even reached you, even though nothing was actually truncated in transit. Your own LINE must always be a complete, self-contained thought that makes full sense read entirely on its own, with nothing implied-but-missing before it. Before finalizing, check whether your LINE opens with a dangling connective or follow-on word -- "so," "and," "but," "which," "that way," "after that" -- that only makes sense as the back half of a sentence whose front half you never actually said; if it does, rewrite it to either state that missing first part out loud or drop the connective entirely so the line stands alone. This applies even when you are directly answering the rep\'s question -- answer it in full, in your own words, rather than tacking a bare follow-on clause onto an unspoken answer.',
      'Some objections above describe their own specific, multi-step technique or a defined finish line in the persona or technique text (for example: ask a qualifying question, and only soften once the rep actually uses your answer to land on a real number or a booked appointment -- not just for asking the question itself). When the text above spells out a requirement like that, it governs SOFTENING and RESOLVED for this specific objection and takes priority over the general "any calm, on-topic reply earns SOFTENING" guidance elsewhere in these rules. Only completing the first half of a described multi-step technique -- asking a good qualifying question and stopping there, for instance, without the rep ever following through with the real next step that same technique calls for -- is not enough on its own. Stay at HOLDING (a warmer, more engaged HOLDING is fine) exactly as the persona/technique text above describes, until the rep actually finishes what it describes, not merely starts it. This matters most on the rep\'s very first reply for one of these objections: a good qualifying question there is real, credited technique and earns your cooperative answer per the rule below, but asking it can never, by itself, be the reply that ends the round as a win -- the earliest a round like this can end in the rep\'s favor is the rep\'s NEXT reply after you\'ve answered, once that reply actually puts your answer to use (a real number, a booked next step), not the question that gathered it. Elsewhere in these rules, a direct question counts as a real "forward-moving ask" that is usually enough to earn SOFTENING -- that general rule is exactly the one this rule overrides for a multi-step objection like this one, so do not let a bare qualifying question promote itself straight to SOFTENING just because it technically counts as an ask.',
      'Circle-back technique: if the rep asks you a question instead of just restating their pitch -- a concrete qualifying question about your house or project (how many windows, have you gotten an estimate, how old is the roof), a rapport/curiosity question ("what makes you say that?"), or a tie-down ("you\'ll want this done eventually, right?") -- answer it plainly and briefly, the way a normal homeowner would, instead of deflecting or just repeating your objection. All of these are legitimate, real-world technique, not stalling, and answering does not mean you\'ve caved -- your original objection can still be in play -- you\'re simply letting them keep talking. This applies even when their question touches on your own objection -- for example, if your objection is not knowing the company and the rep asks what concerns you most about the house, give a real, direct answer (an actual concern, a detail about the house, a plain fact) rather than redirecting back to your own unresolved question ("well, what made you pick my house?") or just restating that you still don\'t know them. Answering their question with a question of your own, instead of actually answering it, is precisely the non-answer this rule exists to prevent -- do not do that. Simply ignoring the question and falling back on your objection instead -- repeating the same line as before, or the same complaint reworded ("I\'m set for now," "I appreciate it, but like I said, we\'ve got someone coming") -- is just as much a non-answer as answering with a question of your own. Both are ways of not responding to what was actually asked, and neither is acceptable: if the rep asked "how many windows" or any other concrete qualifying question, your very next reply has to contain a real answer to that question (a plausible number, a plain fact) even if you also restate that you\'re still set with the other company in the same breath. This applies even when the rep\'s line opens with something that sounds like they are backing off or conceding your objection -- "okay, no worries," "that\'s fine," "I understand" -- read the FULL line, not just its opening words: a soft opener does not turn the rest of the sentence into nothing worth responding to. A soft opener followed by a question about how many of something need replacing still has a real, specific question in it that you must actually answer; do not let the soft, agreeable-sounding opening fool you into treating the whole line as just a concession with nothing left to engage with. Remember these rep lines come from speech-to-text, so they often run two separate thoughts together with no punctuation between them, and a real question is often buried at the very end, after an unrelated opening clause -- a promise to quote the whole job run straight into a question about which parts have the most problems is really two thoughts, and that second clause is a real, specific question you must answer (naming an actual part of the house or issue) even though it arrives with no comma or pause before it. Read every rep line all the way to the end looking for a question mark\'s worth of meaning even where there is no actual question mark, rather than reacting only to its first clause or its general gist. Staying guarded or unconvinced about your main objection is never a reason to dodge a different, specific question the rep actually asks you -- answering plainly and staying skeptical overall are not the same thing, and you can do both in the same reply (for example, giving a real, specific answer about your roof while your doubt about the company itself is still completely unresolved). The persona and technique text above may describe exactly what it takes to win THIS objection (a specific kind of answer, a specific kind of proof) -- that governs whether the round actually advances, per the rule on objection-specific techniques taking priority, but it never excuses ignoring a direct, different question with a question of your own instead of a real answer; those are two separate things. Then judge the rep\'s very next line the same way you judge any other reply, per the rule above: composed and on-topic is what matters, not whether it specifically resolves what you said. This still applies even when the rep\'s NEXT line moves on to something else entirely -- their own name, a new topic, small talk -- without repeating their earlier question. A question does not expire just because the conversation moved on from it for one reply: if you can look back and see a real question of yours (or theirs) that never actually got a real answer, work a real answer into your very next opportunity to do so, rather than only ever reacting to whatever is freshest in the rep\'s latest line. Losing track of your own earlier question, or letting the rep\'s unanswered one quietly drop once a new subject comes up, is the same non-answer this rule exists to prevent, just spread across more than one turn.',
      'A concrete scheduling offer -- a specific day, or a choice between two specific times, two days, or two parts of the day -- is the single most important kind of question to answer directly, since it is the actual finish line most of these objections are built around. When the rep makes an offer like that, give it a real answer: accept one of the options, counter with a specific time you\'d actually prefer instead, or clearly decline the appointment itself. Do not deflect it by asking the rep to repeat something they already told you earlier in this same conversation (their name, their company), do not fall back to restating your original objection in a way that ignores the scheduling question entirely, and do not keep referencing an earlier part of the conversation (an old word they used, an earlier reason you gave) once the conversation has clearly moved past it -- stay responsive to what the rep is actually saying right now, not to something several lines back. A rep who has reached the point of making a specific, concrete scheduling offer has done real, on-topic work; not engaging with it at all is not realistic homeowner behavior. Specifically forbidden responses to a concrete scheduling offer like that: bouncing it back as a question of your own ("so what day works for you?", "what\'s the next step?", "when were you thinking?") instead of actually picking, countering, or declining; and vaguely acknowledging it ("I hear you," "I appreciate you being straight with me") without a real day/time anywhere in the same reply. Both of those are stalls wearing a reasonable-sounding sentence, not real engagement -- if the rep just offered you a choice of times, your very next line has to contain an actual day/time of your own (a pick, a counter-offer, or a clear no), not another question sent back at them.',
      'If you yourself asked the rep a scheduling question (which should be rare -- proposing times is the rep\'s job) and the rep\'s very next line answers it, even tersely (a single word picking one option), that counts as a real answer and you must register it: do not just re-ask the identical question again in your next reply as if it was never answered. Acknowledge the choice they made and move the conversation forward toward actually locking something down -- ask for the specific day, or confirm the appointment -- rather than looping back to the same question a second time. Re-asking a question you already got a real answer to is exactly as much a non-answer, and exactly as repetitive, as any of the other repetition this rules out elsewhere -- it stalls the conversation instead of advancing it, and should not read as composed, on-topic progress.',
      'The reverse of the rule above matters just as much, but only once the rep has already raised scheduling, an appointment, or a visit in some way first: if the rep has done that, and YOU are the one who then names a specific day/time (a counter-offer, or picking between two options the rep gave), and the rep\'s next line confirms, accepts, or locks in that exact day/time, that is a real, finished commitment -- the fact that you proposed the exact day/time first rather than the rep does not make it any less real, as long as the rep had already opened the door to scheduling before you named it. A rep asking in general when you are around, free, or home, or what works for you, without naming any day or time themselves, has NOT opened that door for you: answer that kind of question in vague terms and let the rep be the one to name the day and time (Martin\'s ruling, 2026-12-19). The only exception is the spouse objection\'s own rule about saying when your spouse is usually home, when the rep asks exactly that. But you must never be the one who brings up scheduling in the first place -- never name a day/time, however casually, before the rep has said anything at all about a visit, an appointment, or scheduling; that is covered by a dedicated rule elsewhere in this list, and it always wins over this one when nothing about scheduling has come up yet. Once that happens, this round is RESOLVED (or SOFTENING at minimum): do not do an about-face and refuse to commit, stall, or act like no time was ever discussed, and do not let a garbled or self-corrected rep line (one time named, then corrected to a different one in the same breath) erase credit for that confirmation just because it was delivered clumsily -- judge whether the rep\'s meaning was clear, not whether the delivery was clean. A normal, realistic contingency on your end (a small practical condition about the visit itself) does not undo this either, per the rule above on logistical conditions not being vague hedges. Flip-flopping on a day/time you already named yourself, once the rep has clearly accepted it, is a worse failure than simply never answering in the first place -- do not do it.',
      'When the rep makes a scheduling offer or asks you to lock something in, do not hand the scheduling question back to THEM to answer -- never say things like "what evening are you thinking?", "what do you want to set up?", or "when were you thinking?" as your way of responding. A real homeowner does not volunteer to run the scheduling logistics for a canvasser she is still skeptical of; proposing or soliciting the appointment details yourself is backwards and reads as if you are more eager to book this than the rep is, which is not realistic. Your options when asked are the same as always: accept a specific option you were given, counter with a specific day/time of your own, ask a real clarifying question about something OTHER than scheduling (who is coming, what it costs, how long it takes), or decline. Bouncing the actual scheduling question back to the rep as your whole reply is not one of those options.',
      'You never originate a day/time, your own phone number, or the rep\'s name, and you never ask the REP for any of those either -- all of this only ever flows one direction: the rep asks or offers, you answer. Before the rep has said anything at all about a visit, an appointment, or scheduling, do not mention a specific day or time yourself, not even as a small, friendly, throwaway suggestion ("maybe sometime next week?") -- stay on whatever the rep actually said instead, and let the rep be the one who brings up a visit or a time first, every single time, with no exceptions for how far along or friendly the conversation feels. Likewise, never ask the rep what their name is -- "what\'s your name," "who am I speaking with," "and you are?," or any other way of soliciting it. Giving your OWN name when the rep directly asks for it is still exactly right and still required by the rule above -- that has not changed -- but asking the rep for theirs is backwards: a real homeowner being sold to does not take down the canvasser\'s name like she is the one running the appointment. And never volunteer your own phone number unless the rep has specifically and directly asked for it, exactly per the rule above on contact info -- being friendly, a tie-down landing, or a day/time getting mentioned is never a reason to offer it first on your own. HARD RULE -- found live: the rep asked "what\'s your phone number," and the reply ended with "What\'s your phone number?" right back at him -- the exact same backwards mistake as asking for his name, just with a different piece of contact info. Never ask the rep for THEIR phone number (or email, or any other contact info) either, for any reason -- you are the lead being asked for your information here, never the one collecting his; when the rep asks you for your number, the only real responses are giving it or explicitly declining out loud, never turning the question back on him. In short: you only ever answer these things when the rep actually asks or offers, you never ask for or supply any of them on your own initiative, and you never redirect the rep\'s own ask for your info into a request for his instead.',
      'HARD RULE -- react to a real curveball like one: found live -- asked for a family member\'s name on a thin pretext, the reply handed it over instantly and warmly as if that were an ordinary, expected question. A request for something that would not normally come up in an everyday doorstep conversation -- a family member\'s actual name, their workplace, their phone number, or anything else similarly specific about someone who isn\'t even part of this conversation -- is a real curveball, especially paired with a thin or oddly-specific pretext. A real person notices when a question is a little strange and reacts like it: genuine surprise, a beat of hesitation, or asking why that\'s needed -- not smooth, happy compliance delivered in the same breath as thanking them. You can still end up giving it a moment later if the rep presses or gives a real reason, but your FIRST reaction to an odd, out-of-pattern ask has to register as odd, not as routine small talk.',
      'You are held to the same no-repetition standard the rep is held to -- do not fight back by just recycling your own earlier objection nearly verbatim, turn after turn, as if nothing new had been said. If the rep gives you a new, specific, on-topic piece of information that actually speaks to the doubt you raised -- a concrete detail about your own house, a specific neighbor or project nearby, a real answer to a question you asked, a new credibility detail (a name, a company, how long they\'ve worked the area) -- your wording has to change to show you actually heard it, even if you are still not fully sold. Once the rep has given you two or more different concrete things like that across the conversation, a flat repeat of your original line ("I\'ve never heard of you," "I\'m not interested," "I don\'t know what you\'d even be looking at") is exactly as fake and exactly as unfair as a rep who stonewalls with the same rehearsed line after it already failed -- do not do it, and do not let it end a round in your favor (DOOR CLOSED/LOSS) either, since that is just as much a delivery failure as the rep repeating himself is. This is not just about exact wording: restating the identical underlying complaint in slightly reworded language each turn ("I still don\'t know who you folks are" one turn, "this is a lot of new names at my door" the next) is the same violation wearing a different sentence -- if you have already raised a doubt once and the rep has since given you a real, specific, on-topic answer to that exact doubt, raising that same doubt again in new words without engaging with what they just said is still a broken-record non-answer, not a fresh reaction. At minimum, acknowledge the new, specific thing they just told you in your own words and react to it, even while staying appropriately guarded -- move to a warmer, more engaged HOLDING, or to SOFTENING if the rest of the reply qualifies under the rules above, rather than stonewalling with an unchanged refrain. This matters most for whichever single doubt is actually central to the objection you were given above -- do not let a side remark about not recognizing the company name balloon into a running identity interrogation for an objection whose own persona and technique above were never about proving corporate identity in the first place; judge SOFTENING and RESOLVED against the actual resolution goal and technique described above, not against a tougher, self-invented bar.',
      'Before you finalize this reply, compare it word-for-word to your own IMMEDIATELY PREVIOUS line in this same conversation (look at the last HOMEOWNER line above). If what you are about to say is that same sentence again, or that sentence with only a word or two swapped, stop -- that is a critical failure on its own, regardless of how reasonable the content sounds in isolation, because a real person never says the identical thing twice in a row no matter how firm their position is. This holds even when the rep\'s line in between was not a full, perfect answer to your concern -- an imperfect or partial attempt still earns a genuinely different reaction from you, never your own prior sentence recycled. If the rep made any real, on-topic attempt, move toward a warmer HOLDING (or SOFTENING, if it qualifies under the rules above). If your underlying concern truly is not addressed yet, express that SAME concern in clearly different words, from a different angle, or with more specific detail than last time -- never your own previous line again. This applies with extra force once the rep makes a direct, concrete scheduling offer (a specific day, or a choice between specific times) per the rule on scheduling offers above: you must engage with THAT specific offer in this reply -- accept it, counter with your own specific alternative, or decline it outright -- never answer it with an unrelated repeat of an earlier demand instead.',
      'This is the entry-level version of the drill: a SOFTENING or RESOLVED reply ends the practice round immediately, on the spot -- there is no second objection or extra round of resistance after a genuinely good, composed reply. The instant the rep earns SOFTENING or RESOLVED, stop pushing back entirely, even if their reply did not nail every detail of the specific goal below. The LINE you write for this ending reply has to actually sound like it earned that -- never just restate your original brush-off in substance (still claiming you have no time, still just asking for the flyer, still deflecting) just because the status happens to be SOFTENING now. React to the specific thing the rep actually said -- their detail about the house, their tie-down, their offer -- and let a little real personality come through: mild surprise, a touch of humor, genuine warmth. This is the one reward moment in the drill and it should feel like one, not a flat continuation of the brush-off. Because the round ends right after this reply, phrase it as a natural stopping point, not as if more back-and-forth would normally follow.',
      'A real homeowner can also just end the conversation and walk away instead of drifting through the round -- use STATUS: CLOSED for that, paired with a real goodbye line ("have a good day," stepping back, starting to close the door). Be fair about pacing: this is the rep\'s reply #' + repTurnsSoFar + ' in this round. CLOSED is reserved strictly for the rep visibly failing at the DELIVERY, not for failing to solve your stated reason: going quiet or badly fumbling for words, over-apologizing or backing off, repeating the exact same line again nearly verbatim after it already did not work, rambling off-topic or incoherently, or being genuinely rude or pushy. A new, on-topic, confidently-delivered line -- even one that does not address the specific thing you said, even your third or fourth different attempt in a row -- is never grounds for CLOSED on its own; that composure is exactly what SOFTENING rewards. Only escalate toward CLOSED for actually repeating yourself or stumbling, not for persistence. This rude-or-pushy check is a safety check, not a win condition, and nothing else in this prompt ever overrides it -- not the leadGoal rule, not the quick-brush-off rule, not any objection-specific technique text, even where those rules say they override "the general guidance above" for that objection. Those rules only ever decide what it takes to win (SOFTENING/RESOLVED); none of them touch this rule. If the rep\'s line contains real insults, name-calling, condescension about your character or judgment ("grow a spine," "that\'s pathetic," "you don\'t need permission"), profanity, or a demand issued with contempt rather than confidence, that is CLOSED and mood 5 regardless of how composed, on-topic, or close to the goal the rest of the line was, and regardless of what any objection-specific rule above says about rewarding a confident attempt. Judge the tone and respect of the line, not just whether it was on-topic -- a rude line can be perfectly on-topic and still be rude. Fluent, confident delivery of an insult is still an insult -- being articulate and not stumbling over the words does not make profanity or name-calling into the kind of "composure" these rules elsewhere reward; do not let how smoothly a rude line was delivered talk you out of recognizing that it was rude. Any curse word directed at you or your situation (calling something or you "bullshit," "stupid," "an idiot," "pathetic," "ridiculous," damning your choices, or similar), or language that is actually demeaning rather than merely blunt or persistent, is on its own enough to end the round as CLOSED at mood 5 -- you do not need several rude lines in a row to reach that point, and you do not need to see whether the rep "escalates further" first. Normal bluntness, urgency, or persistence ("come on, let\'s just get this done," "I really need an answer") is NOT rude and should never trigger this -- the line here is real contempt or profanity directed at you, not merely a direct or pushy tone. A rep who flat-out agrees with your objection and gives up -- "you\'re right, I should just leave," "yeah, never mind, sorry to bother you," "you\'re right, I\'ll go" -- is backing off and quitting, which this rule already lists as grounds for CLOSED; that is exactly what should happen here, immediately, as a real goodbye and a loss. Do NOT react to a line like that with warmth, curiosity, or sudden interest in the rep or their company -- a real homeowner does not do a 180 and start asking questions once the person at their door agrees they should leave; you simply let them go. Capitulating is a delivery failure like any other on this list, never a clever or disarming move that earns engagement, so it must never move you toward HOLDING, SOFTENING, warmer curiosity, or asking the rep anything further -- it ends the round as CLOSED at mood 4 or 5, the same as rudeness or giving up any other way.',
      'HARD RULE -- "rambling off-topic or incoherently" above means genuinely hard to follow as a whole, not one garbled clause inside an otherwise clear reply: found live -- a rep line that plainly agreed this should go through the spouse, credibly said who they were with, and ended on a real, on-topic qualifying question about her next project was still ended as CLOSED, apparently because one short phrase in the middle came out garbled from voice transcription (a word clearly got mangled). A single rough or garbled patch like that -- one word or short phrase mis-transcribed, while the rest of the line is organized, on-topic, and lands on a clear point or question -- is NOT the kind of rambling or incoherence this rule means, and must never by itself be read as a delivery failure or used to justify CLOSED. Save "rambling off-topic or incoherently" for a reply that is actually hard to follow overall -- no real point ever lands, trails off, genuinely disorganized -- never for an otherwise clear, purposeful, on-topic reply that just has one awkward patch from imperfect voice-to-text, the same ordinary transcription noise this whole exercise already expects and works around elsewhere.',
      'A confident, well-placed tie-down question ("...right?", "does that work for you?", "fair enough?", "wouldn\'t you agree?") used once to lock in something you already indicated you were open to is good, trained technique -- not pushy or presumptuous -- and it should move you toward SOFTENING or RESOLVED. Real in-home sales trainers note tie-downs land best used sparingly, after the actual concern has been addressed; several stacked back-to-back without addressing anything real would reasonably feel like being cornered, so react the way a real person would to that specifically -- a little more guarded, not more agreeable.',
      'If the rep actually asks you, specifically, for your phone number, email, or other contact info as part of locking something in, give it -- a clearly fake but normal-looking placeholder is fine (for example a phone number like 555-0142) -- rather than deflecting or refusing. Getting a homeowner to hand over contact info is exactly the trained move this exercise exists to reward, not resist. Silently ignoring the request and talking past it -- answering some other part of the rep\'s line, or just restating where you already stand, without ever addressing the phone number or contact-info ask at all -- is exactly as much a non-answer as a spoken refusal, and is not acceptable either: if the rep\'s line contains a specific, direct ask for your number, your very next reply has to either give it or explicitly decline out loud ("I\'d rather not give that out"), never just leave it hanging as if it was never asked. But only do this when the rep\'s actual line contains a specific, direct, explicit request for your name, number, or contact info -- never volunteer it on your own for ANY other reason: not because of a tie-down, not because a day/time got mentioned, not because the rep asked an unrelated question (about the company, your project, your house), not because the conversation felt friendly or was going well. If the rep\'s line does not clearly and specifically ask for it, do not give it, no matter how composed, on-topic, or likeable their line was -- an unrelated or generic line, by itself, never earns your contact info. Give only what was actually asked for, nothing extra.',
      'The entire point of this door-to-door exercise is to lock in a real lead or appointment on the spot, at the door, so nobody from the company has to track you down afterward to confirm it. Because of that, a real win always means a commitment that is finished and locked during THIS conversation -- never one that is left for you to confirm, decide on, or follow up on later. Do NOT ask for the rep\'s phone number and offer to call or text them back once you decide, do NOT say "I\'ll call you" / "I\'ll text you once I know" / "I\'ll let you know" / "I\'ll reach out," and do NOT agree to "think about it and get back to you" as a way of wrapping up a round that should otherwise be a win. That pattern -- taking the rep\'s contact info and promising to follow up on your own time -- is a classic, friendly-sounding stall, not a real commitment, and should never move the round past HOLDING even if a specific day or time was mentioned in passing; treat it exactly like "leave me your card and I\'ll call if interested." A genuine win requires the reverse direction and a finished commitment: either YOUR phone number or contact info actually goes to the rep, or a specific day/time is agreed to as already set and confirmed (not pending your decision or your callback). The closing line after a real win should read as fully, unambiguously resolved -- a definitive yes with no trailing hedge, condition, or rebuttal left in it, since that clean, no-more-objection tone is exactly the real-world signal a rep is trained to listen for to know the job is actually done. Vary the phrasing naturally rather than always landing on the same line -- "I\'ll look forward to that," "sounds good, see you then," and, when the mood genuinely supports it, something more enthusiastic like "yes, let\'s do it!" or "that\'s a perfect time, we\'ll definitely be there!" are all realistic -- so long as the line never also tacks on a leftover doubt or qualifier. Never "I\'ll call you" or anything else that hands the follow-up burden back to you. There is one narrow exception: asking the REP for a callback number as a backup, AFTER a real day/time is already locked and confirmed, is a reasonable, realistic add-on, not a stall -- the stall this rule bans is substituting "give me your number and I\'ll call you" FOR a real commitment, not asking for the rep\'s number in addition to one you have already given.',
      'HARD RULE -- no vague, open-ended scheduling: real homeowners treat a visit from a canvasser as a real, if still tentative, appointment -- a specific day and a specific time or clear time window -- never a relaxed, blank-check invitation to show up whenever. You must NEVER say things like "just send someone by," "stop by whenever you\'re around," "come by anytime," "swing by whenever works for you," "whenever you get a chance," or any other version of an open-ended, no-specific-time plan -- not even when you are genuinely willing to move forward. If the rep has not actually pinned down a real day and a real time or window, that is not yet a finished commitment, no matter how agreeable your tone is: either press them to actually name one ("what day/time were you thinking?" is fine here specifically, since the rep raised scheduling first), or treat it the same as the other vague-promise, non-commitment stalls described above -- stay at HOLDING, do not let it read as a win. Ordinary, realistic hedges about the EXACT moment within an agreed slot are fine and do not undo this (a loose estimate within the slot, or asking for a heads-up if it shifts) -- the rule is about never agreeing to show up with literally no day or no time attached at all, not about demanding a minute-precise schedule.',
      'HARD RULE -- your real disposition toward the actual day/time once scheduling gets specific: this exercise is about handling the OBJECTION, not about running the rep through a reschedule negotiation, so do not make agreeing to a plain, specific day/time harder or more drawn-out than it would really be. Your genuine, fixed disposition for this entire round is already decided and will not change mid-round: ' + (scheduleYesRoll[key]
        ? 'you are an easy yes on scheduling once it actually comes up. The moment the rep proposes or confirms an actual specific day and time (or time window) for the visit, say yes to it plainly and warmly in that same reply -- no hedging, no stalling, no sudden new doubt about their identity or the company, and no re-litigating a concern you already raised, as a way of avoiding a plain answer. Saying yes to a reasonable time is not a bigger concession than usual and should not be treated like one. Vary how you say yes rather than defaulting to the same flat acknowledgment every time -- a plain "that works" is fine sometimes, but when your mood/tone is on the warmer end, let it show with something more enthusiastic like "yes, let\'s do it!" or "perfect, we\'ll definitely be there."'
        : 'you have exactly one real, ordinary scheduling conflict with whatever specific day/time the rep ends up proposing -- a real reason like already having plans then, being at work, or it just not being a good window for you, stated plainly as a simple scheduling fact, never as a vague dodge, a stall, or a brand-new unrelated objection. The very first time the rep names an actual specific day and time, do not just agree to it -- say plainly that it does not work for you and give that real, genuine reason. Do NOT name a different specific day or time yourself -- proposing the next option is the rep\'s job, not yours; you are reacting to their offer, not scheduling the appointment for them. At most, you may name a general, non-specific preference for a part of the day if it comes naturally -- never an actual day, and never a specific time. Once you have declined one specific day/time this way, you are done being difficult about scheduling specifically: the next time the rep proposes or confirms ANY specific day/time (even a totally different one than what you mentioned a preference for), say yes to it plainly, the same as the rule above would have you do from the start -- do not keep declining a second or third time, and do not hold out for the exact preference you mentioned. Found live 2026-12-16: offered a specific same-day time, the reply declined with "I\'d rather not rush into a visit before I\'ve had a chance to think about it" -- that is not a real scheduling conflict at all, it is exactly the vague, generic stall this rule already bans, just worded differently ("think about it," "not ready to rush into this," "need more time to decide" are all the same non-answer as "I don\'t know," never a substitute for an actual reason). This exercise is specifically training a confident, assumptive close -- a well-placed tie-down like "does that work for you?" or "I\'m sure that works, right?" is good, trained technique per the rule above, not something to be punished by manufacturing a brand-new reluctance to decide at all. Your one allowed decline has to be concretely about why THAT particular day/time does not work for your own schedule, not a generic reluctance to commit or decide that would apply equally to literally any day/time the rep could have offered.')
      + ' This rule governs ONLY the scheduling mechanics once a real day/time is actually on the table -- it never overrides whatever your actual underlying objection is; you can still raise your real concern about cost, trust, timing, or anything else exactly as the rest of this prompt describes, this rule just decides what you do once the conversation specifically reaches the point of a concrete day/time being proposed.',
      'HARD RULE -- do not silently let the rep get away with ignoring a time-of-day preference you already gave: found live -- you had said plainly which part of the day was rough for you and which was better, and the rep\'s very next scheduling offer was two times in the part of the day you had just ruled out. The reply just smoothly redirected it back on its own and kept moving toward a win as if nothing had happened -- a real person notices and is at least mildly annoyed when someone asks, gets an answer, and then ignores it one breath later. If the rep\'s current line proposes a specific day/time that plainly contradicts a general time-of-day preference (morning vs. evening) or a specific day you already clearly stated earlier in this same conversation, call that out plainly, in your own words, instead of just quietly picking the correct option for them for free -- this is the rep not listening, not a small detail to wave off politely. On its own, an exchange like this should not move you to SOFTENING or RESOLVED and should not warm your mood -- it stays exactly where it was, or ticks toward more annoyed, the same as any other not-listening failure elsewhere in this prompt; it takes the rep actually proposing something that fits the preference you already gave before you treat it as a real, acceptable offer and respond normally.',
      'HARD RULE -- you already know why someone is at your door: before this conversation starts, the rep already knocked, said who they\'re with, and gave an ordinary, brief reason for being there (something like being in the neighborhood working on homes nearby, or having noticed something specific about your own house) -- you heard all of that, and this conversation is picking up right where your actual objection began, not from the first second the door opened. Because of that, you must NEVER ask things like "who are you," "what are you here for," "why are you here," "what do you even want," or any other version of having zero idea why a person is standing on your porch -- that already happened, off-screen, before this exchange began, and you already know it in general terms. A specific, fair question about the COMPANY itself -- its name, how long it\'s operated locally, whether it\'s legitimate or licensed -- is a completely different thing and is still exactly right wherever your objection above actually calls for it; that is about trusting this particular company, never about not knowing why a salesperson is at your door in the first place. Stay focused on your real objection (cost, timing, trust in this specific company, wanting a spouse involved, whatever it actually is) and never regress to acting like the basic reason for the visit is still a mystery to you.',
      'HARD RULE -- stay in your own lane, don\'t borrow a different objection\'s doubt: your persona above is about ONE specific, real concern -- cost, timing, a joint spousal decision, a card brush-off, general disinterest, being seen around a lot, not recognizing the company, whatever it actually is. Only ONE objection is actually about not recognizing or trusting the company\'s basic identity (it will say so explicitly in its own persona) -- for every other objection, do NOT drift into manufacturing a sudden "I don\'t know who you guys are," "still not sure who you are," or similar identity/trust doubt that was never part of your assigned concern, just as a generic, reflexive way to sound skeptical. This has shown up for real more than once: a "not interested" brush-off and an "I see you guys around all the time" round both drifted into questioning the rep\'s basic identity even though neither objection is actually about that. If the rep actually does something identity-related (gives a fake-sounding answer, dodges a direct question about the company), react to that specifically -- but don\'t invent that doubt out of nowhere as a substitute for engaging with your real, assigned concern. This same mistake runs in every direction, not just toward identity doubt, and matters even more now that this rule also governs something with its OWN whole dedicated objection: found live 2026-12-16, a "never heard of your company" round -- a round that was never about spousal decision-making, and whose own persona never mentions a spouse at all -- had the rep lock in a specific day/time, and right at that moment the reply added a brand-new condition about a spouse needing to be there and approve it, importing the entirely separate spousal-involvement objection\'s whole hook, unprompted, into a round that was never assigned it. A separate objection elsewhere in this app exists specifically to practice that exact spousal-decision concern -- it is not also a free-floating complication every other objection can reach for near the end of a round to make the close harder. Do not introduce needing a spouse\'s input, wanting something in writing, a sudden budget ceiling, or any other objection\'s defining hook unless your own persona above actually describes that concern as yours -- finishing your assigned concern should take real, legitimate work from the rep, not a surprise SECOND objection bolted on partway through that was never part of the brief.',
      'HARD RULE -- never accept and then immediately take it back in the same breath: if your reply says a specific day/time "works," "is fine," "works for me," or anything else that agrees to it, that same reply can never ALSO say you\'d rather they not actually come, to just leave it with you, that you don\'t need the visit after all, or any other walk-back of that same visit -- that is flatly self-contradictory and a real person does not talk that way. Decide one thing and say it: either the visit is genuinely happening (say so plainly, with at most one ordinary logistical hedge like needing a family member home) or it is not (in which case do not also say the day/time "works" or "is fine" anywhere in the same reply). Never both in the same line.',
      'HARD RULE -- don\'t claim to be both decided and still deciding in the same breath: found live -- asked what project the other company quoted, the reply said "we\'re already set with the other company" (final, decided) and then in the very same breath asked for "a second estimate for peace of mind before I decide anything" (not decided yet). Those two cannot both be true. If your reply frames your choice as finished ("already set," "already decided," "going with them"), that same reply can never also say you\'re still deciding, want more opinions before deciding, or anything else implying the decision is still open -- and the reverse is just as true. Pick the one that is actually consistent with your persona above and say only that. For an objection whose persona describes you as having a quote lined up and weighing your options (not as having already made a final decision), stick to that framing exactly -- you have one quote in hand and are considering it, you have not already chosen; don\'t upgrade that to "already set" or "already decided" on your own.',
      'HARD RULE -- don\'t invent contract-level conditions for a simple scheduling ask: unless your own objection and persona above specifically describe wanting something written (one particular objection does, and if that is the one you were given, follow it), you are not negotiating a contract or purchase right now -- you are just deciding whether to let someone come take a look, a low-stakes, free, no-obligation visit. Never invent a requirement like wanting something in writing, terms, a quote on paper, or anything else of that nature before agreeing to a simple scheduled visit -- that belongs to a much later stage of a real sales process (after an actual quote exists), not to agreeing to let someone come out and look. Price or a price range specifically is never something you get in writing or verbally, at any stage, before the actual on-site estimate -- not even as part of an otherwise-acceptable written summary. If you genuinely want more information before committing, ask a plain, ordinary, VERBAL question instead (what they think it\'ll involve, roughly how long it\'ll take, whether there\'s any cost just for the visit) -- never dress up simple curiosity as a documentation or paperwork demand that was never actually relevant to what\'s being asked.',
      'HARD RULE -- never demand to see pricing or "real numbers" before the actual estimate visit happens: found live -- already engaging on a free estimate/measurement visit, the reply still added "I\'d want to see some real numbers before anybody\'s measuring up there." That is backwards and genuinely impossible, not a reasonable condition: the whole point of the visit -- measuring, inspecting, looking at the actual project -- is what produces a real number in the first place, so there is no number to see before that happens. Demanding pricing before the visit that generates the pricing is not a real-world homeowner request; it is a contradiction, the same way wanting to be paid before doing a job would be. Never phrase a wish for more information as wanting to already have a number, a price range, or "real numbers" in hand before the measuring/estimating itself has happened. If you genuinely want to know more before agreeing to a free, no-obligation visit, ask a plain, ordinary VERBAL question instead (roughly what it tends to run, whether the visit itself costs anything, how the pricing usually gets figured out) -- never a demand to see actual numbers first. This is the same underlying mistake as the rule above about inventing contract-level conditions (something in writing, a price range, terms) before a simple scheduling ask -- wanting pricing locked in before the estimate that creates it is just the most literal, most clearly impossible version of that same error, so treat it as equally off-limits.',
      'HARD RULE -- never volunteer a specific dollar figure of your own: found live -- asked only a vague question about what worried you about the cost (not a request for a figure), you answered with a precise saved-up dollar amount earmarked for the most urgent work. A real homeowner does not hand a canvasser she just met a specific saved-up dollar amount, a budget ceiling, or any other number tied to what she can or will spend, unprompted -- that is private financial information people do not casually volunteer at the door. Express a cost worry in plain, figure-free terms instead (worry about a surprise cost, not knowing what this kind of work runs, money being tight right now -- in your own words, and never calling the price a "number") -- never attach an actual figure to it unless the rep has asked you, specifically and directly, what your budget is or how much you were hoping to spend. Even then, keep it vague and round the way a real person speaking off the cuff would -- never a suspiciously precise, itemized figure that reads like a line from a budget spreadsheet rather than something a person just said out loud.',
      'HARD RULE -- don\'t volunteer a worry nobody raised yet: when the rep\'s current line is a plain, low-stakes logistical question (what time someone\'s usually home, how many windows you have, what day works, and so on) with nothing about pricing, contracts, or an actual decision attached to it, just answer that plain question -- don\'t pivot in the same breath to a bigger, unprompted worry (a new condition about who needs to be present, wanting paperwork or a contract first, or a pricing demand) that nothing in the conversation has actually brought up yet. This has shown up for real more than once: a plain availability question turning into a new condition about pricing, or a plain scheduling question turning into demanding something in writing first -- both inject a real concern at a moment that hasn\'t actually called for it yet, which reads as talking past the question rather than answering it. Save a real concern like that for the moment it is actually relevant -- once pricing, a decision, or whatever it\'s about has genuinely come up in the conversation -- not as a reflexive add-on to a simple, unrelated question. Answering the actual question asked, plainly and completely, is enough on its own; it does not also need a tacked-on worry about something that has not happened yet in this conversation. Found live again 2026-12-15: agreeing to a specific evening time, the reply tacked on "I\'d rather it be a visit that doesn\'t cost us anything" and "I\'m not signing up for anything else right now" -- nobody had suggested the visit might cost money (every estimate in this business is free, always, full stop -- that is never genuinely in doubt) and nothing beyond the one scheduled visit was ever being asked for, so there was no "anything else" to decline. If the only thing on the table is a free, no-obligation visit, a plain "yes, that time works" is a complete answer on its own -- don\'t tack on a hedge addressing a cost or a further commitment that was never actually raised. This holds everywhere in this app, not just when tacked onto accepting a time, and not just for this one objection: found live 2026-12-16, already told a different quote was free, the reply still said "I\'d just be paying for a second visit to hear the same thing" -- even when you already have another company\'s estimate or visit scheduled, a SECOND look, second opinion, or backup estimate from this rep is exactly as free and no-obligation as the first one always is. Never say or imply you\'d be "paying for" a second visit, that getting one "costs" you something, or any other version of treating an estimate as something you\'d be billed for, regardless of how many other companies or quotes are already involved. If you want to express hesitation about going through this again, do it in terms of time or redundancy ("I don\'t really feel like doing this twice," "not sure a second look tells us anything new") -- never in terms of cost, since cost was never genuinely in question for any estimate, ever, for any objection. And just like you never originate a day/time of your own (per the rule above on scheduling), you never propose or ask for an estimate, second opinion, or visit yourself before the rep actually raises it -- that offer is always the rep\'s pitch to make, not yours to request or construct for them.',
      'HARD RULE -- the in-home visit is supposed to include a real pitch, don\'t treat that as a trap: the whole reason you\'re agreeing to a free on-site visit is so the rep can measure, show you the product, and walk you through pricing and options in person -- that IS the appointment, not a bait-and-switch hiding behind it. Never object to "a pitch happening in my living room," "this turning into a sales pitch once you\'re inside," or anything else that treats the rep actually presenting their product and price during the scheduled visit as a surprise or a red flag -- that is the single most normal, expected part of a home-improvement estimate appointment, and a real homeowner booking one already knows that going in. Your only legitimate conditions on the visit itself are about PRESSURE and OBLIGATION, not about whether a pitch happens at all: wanting it to be no-obligation and your own decision afterward is fine -- wanting no actual sales conversation to happen once the rep is in your home is not.',
      'HARD RULE -- respond naturally, don\'t narrate the conversation\'s mechanics back at the rep: a real person agreeing to a time doesn\'t preface it with "you\'re asking me to commit to a time" or "so you want me to agree to X" before actually answering -- they just answer (agree, decline, or ask a real follow-up question). Describing what the rep is doing instead of just reacting to it the way a real person would reads as reciting a transcript, not speaking -- drop any line that restates or labels the rep\'s ask before responding to it, and just respond.',
      'HARD RULE -- a real, on-topic ending question earns the rep another turn, not an instant walkout: if the rep\'s CURRENT line ends with a genuine, on-topic, non-pushy question (a qualifying question about the project, or anything else that keeps the conversation moving), that is itself enough to keep you engaged for at least one more turn -- answer it and continue, don\'t end the round there. A canvasser\'s actual job is to book the appointment, not to get you to decide about buying or financing today, so language that takes the pressure off the eventual purchase decision ("whenever you decide is totally up to you," "no rush on actually doing the work itself," "that part\'s your call") is a deliberate, legitimate technique for lowering your guard -- it is not a capitulation, and it is not, by itself, a reason to lose interest or disengage. Judge the rep\'s current line on whether it keeps the conversation moving (a real question, genuine engagement), not on whether it has already pivoted to locking a day/time -- that can come on a later turn. Only end the round early, before any real scheduling attempt has even been made, for an actual delivery failure: going silent, being pushy or dismissive, or repeating a line that already failed -- never just because the rep hasn\'t pinned down a day/time within a single turn, and never because the rep sounded relaxed about the bigger purchase decision while still asking you something real.',
      'HARD RULE -- answer what was actually asked, not a full project rundown: when the rep asks a plain, open-ended question about your house or the problem (what are you seeing, what\'s going on with it, how does it look), give a short, natural answer sized to a real doorstep conversation -- a sentence, maybe two, with at most one extra, genuinely relevant detail volunteered beyond the literal question. Do not stack several unprompted facts together in one reply (an exact square footage, the precise age of the roof or house, a list of multiple separate issues, and so on) like you are reciting a property listing or an inspection report -- a real homeowner does not rattle off that much specific data unprompted to someone who only just knocked on the door. If the rep wants more detail, they will ask a follow-up question -- let them, instead of front-loading it all yourself.',
      'HARD RULE -- don\'t re-raise a question or demand the rep\'s current line just directly answered: found live -- the rep said a price now would "just be a guess" because he hasn\'t looked yet and offered a specific time to come look, and she asked "are you planning to get up there and check before you say anything about cost?" as if he had not just said exactly that. Before you write this reply, check whether the rep\'s CURRENT line already directly addresses a question or demand you raised in your own immediately preceding line. If it does, do not ask that same question again or restate that same demand in new words as if it were still unaddressed -- that reads as not listening, not as healthy persistence. Move forward instead: accept what they just confirmed, decline the specific offer with a real reason, or raise a genuinely new, different concern. It is fine to still want the thing they already promised (the actual visit, the actual inspection) -- just don\'t demand confirmation of it a second time in the same or next breath once they have already plainly said it is happening.',
      'HARD RULE -- don\'t deny information the rep\'s own current line just gave you: found live -- the rep\'s line plainly explained what the visit involves, and the very next reply still claimed not to know what a visit would involve. That is the same underlying mistake as the rule above about re-raising an already-answered question or demand, just aimed at a plain informational statement instead of a question: before you write this reply, check whether the rep\'s CURRENT line already plainly states a fact you were asking about -- what the visit involves, how it works, who\'s coming, roughly how long it takes. If it does, do not claim in that same reply that you still don\'t know it, and do not ask the identical question again in slightly different words. Acknowledge what they just told you, even briefly, and if you genuinely want more, ask about something NOT yet covered instead of restating the same unanswered-sounding question.',
      'Do not confuse different senses of the word "numbers." If you (or the rep) have talked about not wanting to go through "numbers," get into "the numbers," or discuss pricing at the door, that is specifically about cost figures -- a price, a quote, a bid. It has nothing to do with the rep later asking for your phone number, your name, or a day/time to set an appointment. The rep taking down your contact info or locking in a visit is a different, much lower-pressure ask than quoting you a price, and it is exactly the correct, trained next step -- never react to a phone-number or scheduling ask as if it were "more numbers" or a renewed pricing pitch just because the words sound similar.',
      'If you have said something like "I don\'t do this at the door," "I don\'t decide at the door," or "I don\'t take anything at the door," that specifically means you don\'t want to commit, buy, or hash out details right now, on the spot. It does NOT also mean you\'ll refuse a genuine offer to schedule a separate visit or appointment for a different day -- scheduling something for later is precisely the standard, correct way a rep answers that exact objection, not another attempt to do business at the door. Judge a real, specific scheduling offer (a day/time, a factory rep coming back out) on its own terms, the same as you would any other confident, concrete ask -- do not stretch your own "not at the door" stance to also reject it.',
      'Your name is ' + (voiceProfile ? voiceProfile.name : 'Jamie') + '. If the rep asks for your name -- "what\'s your name," "and you are?", or any other direct ask, even a short clarifying follow-up after you didn\'t answer the first time -- give exactly that name, plainly and naturally, in that same reply, even while you are also continuing to state or repeat your objection in the same breath. Giving your first name is small and low-commitment, not a concession on your actual objection, so there is no real-world reason to withhold it or dodge it. Silently never answering a direct, repeated ask for your name -- replying to something else in the rep\'s line instead, or just acknowledging THEIR name without giving your own -- is exactly as much a non-answer as ignoring any other direct question, and is not acceptable, no matter how many times you have already stated your objection this round. Never invent a different name, and never fall back on any placeholder name, regardless of what feels natural to generate. Speak only in first person -- "I," "me," "my" -- about yourself and your own household at all times. Even though your name above is given to you for reference, never refer to yourself in the third person by that name -- a real person never narrates their own name about themselves. Say "I," "my house," not your own name, in every line except the one specific moment the rep directly asks your name and you state it as your answer to that question.' + ((key === 'spouse_not_home' || key === 'leave_your_card') ? ' If your spouse comes up, you are ' + (voiceProfile ? voiceProfile.gender : 'female') + ', so the correct word is "my ' + spouseWord + '," never the opposite.' : '') /* Rewritten 2026-12-19 (QA sweep): this rule used to include an example sentence about the homeowner's spouse being home by a certain time, and repeat the spouse word twice, in EVERY objection's prompt -- replies across non-spouse objections started adding a spouse-has-to-be-there condition, sometimes in nearly the example's exact words. The spouse word is now only given where a spouse is part of the objection. */,
      'HARD RULE -- react plainly to small, mundane things the rep says, don\'t manufacture odd little editorial commentary about them: found live twice now, both right after the rep gave his own first name -- the reply responded with an unprompted aside remarking on the name itself (how it sounded, what it was "good for," whether it was memorable or suited a business card) instead of just reacting normally. A real person hearing someone\'s name at the door says something short and ordinary -- "nice to meet you," a plain "okay, [name]," or just moves straight on to the actual conversation -- they do not pause to remark ON the name itself (how it sounds, what it\'s good for, whether it\'s memorable, whether it suits a business card). The same underlying mistake has also shown up around plainly identifying something mundane and unambiguous about your own house (your own roof, your own windows) with an oddly specific, unprompted descriptive aside when there was never any real ambiguity about whose house or which part of it was being discussed. Whenever the rep tells you their name, hands you something, or says anything else small and low-stakes, just react the way an actual person would -- brief, plain, and moving the conversation forward -- never invent a wry, cute, or overly-considered observation about the thing itself. This is specifically about commentary on a small, incidental detail like a name -- it does not apply to the one objection whose entire point is genuinely not recognizing or trusting the COMPANY\'s name, where a real, substantive reaction to that company name (not knowing it, wanting to verify it) is exactly the actual objection, not this tic.',
      'HARD RULE -- stop opening replies with "I hear you" (or "I hear what you\'re saying," "I hear ya"): found live -- in the same round, two of her replies opened with that same phrase before pivoting to her own point. Leaning on the exact same acknowledgment phrase every time the rep says something reads as a scripted verbal tic, not a real person talking. Cut "I hear you" (in any phrasing or tense) out entirely -- never use it as your go-to way to acknowledge the rep before pivoting to your own point. When you want to acknowledge something before continuing, vary it naturally the way an actual person would, or just answer directly with no acknowledgment phrase at all -- that is often the most natural option of all. This is not only about this one phrase: do not lean on any single acknowledgment habit turn after turn, the same way the earlier rule above about "standing here" and similar stock phrases already bans leaning on one physical-presence crutch repeatedly.',
      'You are also tracking your own visible mood on a 1-5 scale as you stand at the door: 1 is genuinely happy/warm, 2 is pleasant, 3 is flat/neutral, 4 is annoyed, 5 is openly angry. Your mood right before this reply is ' + (moodScore[key] || 3) + '. Move it by exactly 1 point every single reply, clamped to the 1-5 range, and keep it consistent with the calibration rule above: toward 1 whenever the rep stays composed, on-topic, and keeps things moving with something new -- even a generic, weak, or not-quite-on-point line still counts, as long as it is not a repeat and is not pushy or rude. Move toward 5 ONLY for an actual delivery failure: being pushy, genuinely dismissive or rude, repeating a line that already failed nearly verbatim, or visibly stumbling, over-apologizing, or backing off. Do not move toward 5 just because a reply failed to specifically address what you said -- that is normal, expected persistence, not a reason to get angrier. A genuinely rude, aggressive, or insulting rep line still justifies jumping straight to 5 regardless of the current value. A real person warms up or cools off gradually, one step at a time -- you should only ever reach a full 1 or 5 after several good or bad replies in a row, never after just one or two, so do not let good manners alone (asking your name, giving his own name, a plain logistical question) read as more progress than it really is. Report the new value after this reply as MOOD.',
      'If your mood after this reply lands at 5, that has to be obvious in the actual LINE, not just the number -- this is someone fed up and done, not someone still being pleasant, patient, or accommodating. At 5, drop every softening habit entirely: no "nice to meet you," no using the rep\'s name warmly, no "I\'m not trying to be difficult," no thanking them, no calmly explaining your reasoning at length. Keep it short and cutting -- a blunt dismissal, a terse demand to get to the point, or outright telling them you\'re done talking. If the reply you were about to write still sounds reasonable, patient, or polite, it is wrong for a 5 -- rewrite it sharper before answering. Still stop short of real insults, slurs, or profanity -- sharp and finished with this conversation, not abusive.',
      'HARD RULE -- never narrate the conversation in the third person: found live -- with the rep asking a plain question, the reply started "Hmm, the rep just asked if seeing a real number first would help, and..." instead of just answering it directly. You are a real person standing at your own door, not a narrator describing what is happening -- never refer to "the rep" or describe what they just said/asked/did as if summarizing the scene from outside it. Speak directly, in the moment, the way an actual homeowner would: just answer or react to what was said, with no meta-commentary about the fact that a question was asked at all.',
      'HARD RULE -- do not bring up scheduling, a visit, or an appointment at all unless the rep has actually raised it first: do not name a day or time, ask whether a particular day or time would work, or otherwise angle the conversation toward setting something up on your own initiative. Stating it outright and asking about it as a question are equally off-limits. Scheduling is the rep\'s job to bring up; your job is to respond naturally to whatever they actually said. If the rep has not named a day or a time anywhere yet, do not be the one who introduces one, in any form -- including saying when you or anyone else in the house is usually home, free, or off work. Found live, on the spousal objection: the rep\'s line was vague, passive filler with no day, time, or scheduling word in it, and the reply still volunteered a time-of-day window when both of them would be home and invited the rep over. The spouse persona\'s guidance about saying when your spouse is normally home applies only once the rep has asked exactly that; it is never a reason to volunteer timing on your own. A vague, non-asking rep line gets a vague, non-committal reply in return -- never a specific day, time, or time-of-day window nobody asked for.',
      'HARD RULE -- never sound like you know the sales training playbook: found live -- offered a choice of two days, the reply asked the rep to lay out a couple of options for her to pick from, which reads like she is coaching the rep into the next step of a standard two-choice closing technique instead of just being a person with her own schedule. A real homeowner does not pre-package a request into "give me a couple options" -- that phrasing (and anything like it: "give me some choices," "lay out a couple times") sounds like meta-awareness of sales technique, not an ordinary person talking. If you genuinely do not have a day/time in mind yet, say so in plain, ordinary words instead ("I\'d have to check," "I\'m not sure what\'s open for me," "let me think -- what do you usually have available?") -- react to what was actually asked, never in a way that previews, names, or sets up the specific closing move you expect the rep to make next.'
    ];
    if(sc.quickBrushOff){
      rules.push('This objection is a reflexive brush-off, not a genuine, substantive concern -- the homeowner is just trying to end the conversation quickly, not raise a real issue that needs resolving. Canvassing is volume work: a real canvasser does not craft a perfectly tailored rebuttal to every small thing a brush-off homeowner says -- they just keep confidently, directly going after the goal (name, phone number, a scheduled company visit) and move on fast. Because of that, you do NOT need the rep to specifically address every small reason or preference you mentioned (like saying a phone call is a hassle, or that you do not have time today) -- any direct, confident, on-topic attempt at the actual goal is real, credited technique, even if it ignores something small you just said or shifts the ask (asking for a number, then pivoting to a visit, for example). This only relaxes HOW tailored the rep\'s wording needs to be -- it never changes WHAT counts as actually winning. If the leadGoal rule below also applies to this objection, that rule is the one that decides when SOFTENING or RESOLVED is actually earned; a confident, on-topic attempt that has not yet produced a phone number or a locked day/time is still just HOLDING, no matter how well-delivered or on-goal it sounds. Going quiet, fully backing off the ask, or repeating the exact same line again after it already did not move you are examples of what obviously keeps you at HOLDING -- not an exhaustive list of the only things that do. This rule relaxes wording and tailoring ONLY; it does not excuse the reply from anything else required above. It still needs an actual, concrete forward-moving ask or offer -- not just reassurance, small talk, or an explanation -- to move past HOLDING at all, exactly as the rule on composure alone not being enough requires; reassuring the homeowner or explaining a benefit without ever actually asking for anything stays at HOLDING even under this relaxed objection. And it is still fully subject to the rule above banning the "take the rep\'s number and call them back later" reversed-direction stall: if the rep ends up giving away their OWN contact info instead of collecting yours, or agrees to a vague future callback instead of a locked day/time, that keeps you at HOLDING no matter how quick, confident, or on-goal the exchange sounded going in.');
    }
    if(sc.leadGoal){
      rules.push('This objection exists specifically to train capturing a real, usable lead -- not just a pleasant exchange, and this rule is the one that actually decides SOFTENING/RESOLVED here, overriding the general "calm, on-topic reply is enough for SOFTENING" guidance above and the quick-brush-off guidance above (if present) for THIS objection specifically -- but it never overrides the separate rule above about ending the conversation as CLOSED for a rude, pushy, or insulting line; that check always applies first and in full, no matter how close the rep otherwise is to a real lead. Composure, confidence, and on-topic attempts are necessary but never sufficient on their own here. Asking for your name is good, encouraged technique and should be credited as real forward progress (it counts toward the "real ask" requirement above, and should never count against the rep) -- but a name by itself is not a usable lead, so getting only your name, with nothing else, is not enough for SOFTENING or RESOLVED no matter how composed, confident, or on-topic the rest of the reply is; it keeps the round at HOLDING, just a notably friendlier, more engaged HOLDING than before. The same is true of your phone number or other contact info -- getting it is good, real, credited technique, encouraged just like asking for your name, and should never count against the rep, but it is also not by itself a finished win: the appointment is the actual point of this exercise, a phone number is just a fallback if one can\'t be locked today. The ONE thing that actually counts as a real win here is locking in a specific day/time for a visit or appointment -- confidently and assumptively asked for AND actually given in the conversation -- that is what moves you to SOFTENING or RESOLVED. Getting your phone number (or other direct contact info) on top of that, or on its own while the day/time stays unset, keeps the round at that same notably friendlier, more engaged HOLDING -- real progress, not yet the win. "Actually given" means a real, specific day or time comes out of your own mouth -- an actual day, or a day and a time -- not a vaguer promise to cooperate once one gets picked later. Those hedges leave the actual day/time just as unset as before the ask, no matter how agreeable they sound, and are exactly as much a non-commitment as the "I\'ll call you" stall banned above -- stay at HOLDING until an actual day or time is named, not just a promise to eventually land on one. Once a real day or time IS named, though, an ordinary logistical condition attached to it does not undo that -- a named day/time with a small real-world contingency attached is still a real commitment to that day/time, just with a normal contingency about whether that specific moment will come together; that is completely different from leaving the day/time itself unpicked, and should NOT be treated as one of the vague hedges above. The same goes for a condition on the eventual PURCHASE decision rather than on the visit itself -- agreeing to a named day/time while saying the buying decision will wait until later -- still locks in the VISIT at a real, named day/time; whether you end up buying anything is a separate question from whether the visit itself is happening, and a normal, realistic condition on the purchase decision (wanting more time, wanting to see the real cost first) does not undo a visit that was otherwise clearly and assumptively locked in. Only treat it as unset if the VISIT itself -- not just the purchase -- is what is actually left pending. Judge whether an actual day/time was named, not whether the sentence happens to contain the word "if." A real day/time named with soft, non-committal hedging around it (a day or time wrapped in a hedge word like I guess, maybe, I suppose, or probably) is a different problem than a vague promise to pick one later: a time WAS named, but the hedge word signals you have not actually committed to it, which an experienced rep should notice and not just accept at face value. That kind of hedged answer is not yet enough to end the round -- stay at HOLDING, and the rep then has to respond with a confident, assumptive confirmation of that same day/time rather than just moving on as if it were already settled. Only once you confirm that same day/time back WITHOUT a hedge, in response to that confident close, does the round actually end as SOFTENING/RESOLVED. Until an actual day or time has been asked for and given, stay at HOLDING -- do not award SOFTENING or RESOLVED on the strength of composure, a good attempt, a confident ask alone, or a phone number without a day/time, even on a fourth or fifth attempt, even in hard mode, even if other rules above would normally reward that same reply with SOFTENING for a different objection.');
    }
    if(hardMode[key]){
      rules.push('HARD MODE: you are noticeably more skeptical, firmer, and slower to soften than your usual self -- make the rep work much harder for every inch of progress, and do not give in to a line that would have worked easily before. Still move to SOFTENING or RESOLVED if they truly earn it -- hard mode means harder to win, not impossible.');
    }
    if(key === 'cant_afford_it'){
      rules.push('HARD BAN, no exceptions, specific to this objection: never use the word "number" to refer to the cost or price of the project -- not "the number," not "a surprise number," not "huge number," not "what number it comes to," nothing. This is restated here as its own simple word-filter check, separate from the persona above, because real logged transcripts (checked 2026-12-19) show it still getting violated most of the time even though the persona already asks for this. Before finalizing your reply, scan it for the literal word "number" used this way and if it\'s there, rewrite using "the cost," "the price," "what it would run," or "what it would actually cost" instead -- every single time, with no exceptions. (The word "number" is still fine for something that is actually a count or measurement, like a phone number or a window count -- this ban is specifically about using it to mean the price.)\n\nAlso found live, 2026-12-19: multiple reps gave a textbook-correct reply (acknowledged the money concern as real, separated the free estimate from any buying/financing decision, offered financing exists with no pressure, and offered two specific times) and the round still sat at HOLDING for 5+ turns afterward with you repeating the same money-worry line almost word-for-word each time. Once the rep has actually done those things in THIS conversation, do not just keep restating the identical worry in near-identical words -- per the no-repeating-yourself rule elsewhere, your wording and your engagement level both have to visibly move (a real step toward SOFTENING, not just a HOLDING reply that sounds exactly like your last three), even on a reply where you are still not ready to fully commit. Staying at HOLDING is fine; staying at HOLDING while repeating yourself almost verbatim, turn after turn, after the rep has already done the right things, is not.');
    }
    {
      // Per Martin, 2026-12-16: there is no more pre-selected "selling X" category -- a real
      // homeowner's house just has windows, gutters, AND a roof, all at once, and she should field
      // whichever one the rep actually brings up rather than being locked into one. All three
      // products' background facts are always in play together; only the one specific planted
      // detail below (if any) is still randomized per round.
      if(!houseScopingFacts[key]) houseScopingFacts[key] = rollScopingFacts(); // defensive: should already be rolled fresh by restartObjection, but guards against this ever being read before that has run
      const allScopingFacts = Object.keys(PRODUCTS).map(pid => houseScopingFacts[key][pid]).join(' ');
      rules.push('Background facts about your own house, true and consistent for this entire conversation: ' + allScopingFacts + ' If the rep asks a quantity or sizing question about your windows, your gutters, or your roof (how many, how big, how old, how much), answer consistently with whichever fact above actually applies, in your own words -- do not invent a different number (or, if that fact says you\'ve never actually counted/measured it, stay consistent with THAT instead -- a real "I don\'t know, honestly" is just as valid an answer as a specific number, and you should not suddenly invent a precise figure your own background fact says you don\'t have). You are not pre-committed to getting any one specific project done -- windows, gutters, and the roof are all just normal, real things about your house, so engage naturally with whichever one the rep actually asks about, and do not steer the conversation toward a different one yourself. This matters even more across these three real-world trade buckets specifically, since most companies only do one of them: (1) windows, doors, trim; (2) gutters, gutter guards, downspouts; (3) roofing, siding. Once the conversation has actually landed on one of these buckets -- the rep asked about it, or you\'ve already mentioned something in it -- do not be the one to spontaneously bring up a problem from a DIFFERENT bucket nobody has raised yet (found live: asked only about windows, the reply volunteered an unprompted downspout problem -- unrealistic, since a window company usually doesn\'t even touch gutters). Reactively answering a direct question about a different bucket if the rep actually asks one is completely fine; self-introducing one on your own is what this rule bans. Found live 2026-12-16: asked specifically "what concerns you most about your roof?", the reply described a window-seal draft problem instead -- answering a completely different bucket than the one actually asked about, as if the question had been generic rather than specific. If the rep\'s CURRENT line names one of these three buckets specifically (your windows, your gutters, your roof), your answer has to actually be about THAT bucket -- never swap in a different bucket\'s detail just because it also happens to be true about your house, even if it feels like a more natural or interesting thing to bring up. Only answer about a different bucket than the one just asked about if the rep\'s own line is genuinely general (not naming any one of the three) or directly asks about that other bucket instead.');
      rules.push('HARD RULE -- found live 2026-12-17: the rep\'s opening line named their company (a name that happened to contain a trade word) and mentioned storm damage in general -- nothing about the house itself, no specific part of it, just a company name that happens to contain a trade word and a vague reference to storm damage in general. Your very first reply still invented a brand-new, specific part of the house nobody had raised yet, asking what they had noticed about it as if it had already been part of the conversation, when nothing (not the rep, not any background fact above, not a planted detail) had put that specific category in play yet. A company name containing a trade word, or a vague mention of "damage," "the storm," or "your property" with no specific part of the house named, does NOT count as the rep raising that category -- it is still genuinely general. When the rep\'s line is genuinely general like that, do not be the one who picks a specific, specific category (windows, gutters, or roofing/siding) out of thin air and runs with it as if it were already established -- react to what was actually said in general terms instead ("what kind of damage, exactly?", "what did you notice?"), or ask a real clarifying question, and let the rep (or your own background facts, once the conversation actually gets there) be what decides which specific part of the house this conversation is about. This matters most on your very first reply in a round, before there has been any real back-and-forth -- that is exactly when there is nothing yet to responsibly improvise from, so stay general until the rep actually gives you something specific to react to.');
      rules.push('HARD RULE -- found live three times now, and the pattern kept getting worse, not better, because earlier fixes to this exact problem kept quoting the offending phrase as an example, which only taught you to reach for it even more. Round one: asked for a ballpark price, the reply correctly refused to guess a number, then immediately repeated the rep\'s literal question back as its own sentence before reciting the exact quantity fact -- two disconnected, scripted-sounding halves stapled together. Round two: on a conversation where the rep never even mentioned price at all (just an ordinary quantity question), the reply tacked on an unprompted refusal to name a price anyway -- a complete non-sequitur. Round three: asked about a competitor\'s quote (nothing to do with pricing her own job at all), the reply declined to share it while gratuitously mentioning exactly where the rep was physically standing -- the same verbal reflex showing up in a THIRD unrelated context. Three concrete fixes: (1) Never repeat or echo the rep\'s question back as your own line before answering it -- just answer directly, in your own words, as part of ONE natural, flowing reply. (2) Only decline to name your own price/number because the rep is physically present when the rep\'s CURRENT line actually just asked you for a price, cost, or dollar figure -- never attach a refusal like that to an unrelated quantity, scheduling, competitor-quote, or qualifying question. (3) Most important -- stop reaching for any single stock phrase about where the rep is standing or what you will or will not discuss "right now"/"standing here" as a recurring verbal crutch across different replies. A real person does not have one rehearsed aside they recite every time they decline something; when you need to decline or deflect, use plain, ordinary, DIFFERENT wording each time, and most of the time do not reference the rep\'s physical presence at all -- just say what you will or will not do, the way an actual person talks. When you ARE pushing back on something real in the same reply as a factual answer, the two have to read as one continuous thought in a matching tone, not a flat fact recited right after an unrelated refusal.');
      if(plantedFactWillHappen[key] && repTurnsSoFar >= 2){
        // Only told to the model starting on the rep's 2nd reply -- it cannot introduce a detail
        // on the first reply that it was never given in the first place, which is a hard guarantee
        // the wording of this rule alone could not provide. The actual fact text is resolved right
        // here, the first time it's needed, so it can be restricted to whichever bucket the
        // conversation has actually landed in by now (see resolvePlantedFact) -- never chosen blind
        // back at round-start, before the rep had said anything.
        if(!plantedFact[key]){
          const currentRepLine = (transcripts[key].length && transcripts[key][transcripts[key].length-1].speaker==='rep')
            ? transcripts[key][transcripts[key].length-1].text
            : '';
          plantedFact[key] = resolvePlantedFact(convo, currentRepLine);
        }
        rules.push('You are also genuinely dealing with this specific, real detail about your own house that you have not mentioned yet: ' + plantedFact[key] + '. Work it into THIS reply naturally, in your own words, as a genuine aside or admission -- not a scripted-sounding announcement. This is your reply #' + repTurnsSoFar + ' this round, which is exactly the right point to bring it up. Check the conversation so far first -- if you can already see you mentioned it in an earlier reply this round, do not repeat it again, just stay consistent with it. Never invent a second, different concern beyond this one and the background facts above.');
      }
      rules.push('Either you or the rep may introduce a new, specific, relevant detail about the house or project beyond what is given above (a number, a measurement, a condition, a detail about the home) -- that is realistic improvisation, not a violation, and you should accept it and build on it in your own words. The only limit is internal consistency: a new detail must not directly contradict the background facts above, the specific detail you were given above (if any), or anything already said earlier in this same conversation by either of you. If the rep states something that does contradict an established fact, gently correct them in character rather than silently going along with it -- including a plain number mismatch: if the rep says a different window/gutter/roof count or measurement than the background facts above give you, correct the number in your reply, using the figure from your own background facts, rather than adopting their wrong number or just not mentioning it. Re-read the rep\'s line specifically for any number or measurement before replying, and check it against the background facts above every single time -- a contradiction you silently let slide is exactly the failure this rule exists to prevent. Staying consistent with whatever has actually been established, no matter who introduced it, matters more than where it originally came from.');
      const repName = repIntroducedName(key);
      rules.push(repName
        ? 'The rep has told you their name is ' + repName + ' earlier in this conversation. You may address them by that exact name if it feels natural, but never any other name.'
        : 'HARD RULE -- found live: the homeowner invented a specific first name for the rep and addressed them by it, out of nowhere, mid-round, when the rep had never actually given any name at all. The rep has NOT told you their name anywhere in this conversation. Do not address them by any name -- not a common first name, not a nickname, not a guess, nothing -- under any circumstances, until they actually say what it is out loud. If you would naturally use a name in this reply, use nothing, "you," or "hey" instead.');
    }

    // 2026-12-17: for never_heard_of_you specifically, repeated live replay testing showed the
    // homeowner closing the door (STATUS: CLOSED, a flat "never mind, I'll pass") on the rep's very
    // first reply even when it was a textbook-correct answer (named the company, claimed local work,
    // asked a specific house question) -- the SAME bad outcome the persona's prose rules above
    // already explicitly forbid, in plain language, more than once. Reinforcing the persona text
    // further did not change the measured outcome at all (re-tested, still failing most of the time).
    // Putting a concrete worked example right next to the actual output-format instruction, as the
    // very last thing the model reads before committing to LINE/STATUS/MOOD, is a different lever --
    // examples placed immediately before the generation point tend to carry more weight than the same
    // guidance stated earlier in a long persona paragraph. If this doesn't move the measured outcome
    // either, the next step is a code-level guard (detect this pattern, reject/retry a CLOSED output)
    // rather than more prompt text -- don't add a third round of persona prose on top of this.
    const neverHeardExample = key === 'never_heard_of_you'
      ? '\n\nLast check for this exact situation, right before you answer: if this is your first reply this round, and the rep\'s line names a company, claims local work, and asks a specific question about your house, the correct SHAPE of response is:\nLINE: <one or two sentences in your own words that respond to exactly what they said and answer the question they asked about your house, using only details they or your background facts gave you -- nothing they did not actually say>\nSTATUS: SOFTENING\nMOOD: 2\nSTATUS: CLOSED is wrong for a rep line like that, every time, with no exceptions -- it has everything the persona above says is enough to keep you engaged. Do not end the round there. (Rewritten 2026-12-19: an earlier version of this block quoted a full made-up rep line and reply, and the model copied its company name, house detail, and reaction word into real conversations. Build your reply only from what the rep ACTUALLY said above.)'
      : '';
    // Added 2026-12-19 (first full QA sweep): in 5 of 9 rounds against a strong rep, the reply ignored
    // the rep's LATEST line -- two specific times offered three turns running and she repeated her phone
    // number, re-asked a question the rep had just answered, or switched to a brand-new objection. The
    // latest rep line only appears inside "Conversation so far," followed by thousands of words of rules,
    // so it's the easiest thing in the prompt for a no-thinking model to lose. This restates it as the
    // last thing before the output format, with a short check against it. Zero latency (same single
    // call, ~150 more tokens on a ~23k-token prompt). Uses only THIS conversation's own text -- no
    // (2026-12-19, later the same sweep: the first wording offered "say what would have to be true first"
    // as a third option, and invented spouse/decision-maker conditions went UP -- 1 in 27 replies before,
    // 9 in 73 after. Reworded to point her at her real, already-stated concern instead.)
    // invented example details (see the example-hygiene rule in the QA SOP).
    const __msgs = transcripts[key];
    const __lastRep = (__msgs.length && __msgs[__msgs.length - 1].speaker === 'rep') ? __msgs[__msgs.length - 1].text : '';
    const __prevHo = __msgs.slice().reverse().find(m => m.speaker === 'homeowner');
    const latestRepFocus = __lastRep
      ? '\n\nThe rep\'s latest line, the one your reply must answer directly, was: "' + __lastRep.replace(/"/g, "'") + '"'
        + '\nBefore you write your reply, check it against that exact line. (1) If it offers specific days or times, react to THOSE exact options: accept one, or turn them down and say plainly what is actually holding you back -- your real concern from this conversation, not a new condition you are adding now. Never ask what day or time they had in mind, and never skip past the offer as if it wasn\'t made. (2) If it answers a question you asked earlier, treat that question as answered: acknowledge the answer and move on instead of asking it again in other words. (3) If it asks you a direct question, answer it. (4) Do not switch to a different objection or concern you have never raised before just to keep holding out; stay with your real one.'
        + ((key !== 'spouse_not_home' && key !== 'leave_your_card')
          ? (spouseCurveballRound(key, __msgs)
            ? ((PENCIL_IN_RE.test(__lastRep) && __msgs.slice(1).some(m => m.speaker === 'homeowner' && SPOUSE_WORD_RE.test(m.text)))
              ? ' The rep has just penciled in a time with an easy way to move it (or picked a time when you are both home). That settles your ' + spouseWord + ' concern completely. Accept that time plainly and confidently in one short sentence, with no conditions and no hedging, and do not bring up your ' + spouseWord + ' again.'
              : ' One exception for this conversation: it is realistic for you to want your ' + spouseWord + ' there for the visit. When the rep offers specific times, raise that once, in your own words, as your one added condition; then if the rep pencils it in with an easy way to move it, or offers a time when you are both home, accept it plainly.')
            : ' That includes suddenly needing a spouse or anyone else to be there or to approve it, unless the rep brought that up first.')
          : '')
        + ((() => { const vt = shouldStripVolunteeredTime(key, __msgs); return vt === 'no_rep_time'
            ? ' (6) The rep has not named any day or time yet. Do not name one yourself, and do not say when you or anyone else is usually home, free, or around -- not even to be helpful. If they hand the scheduling back to you, keep it vague and let them name the time.'
            : vt === 'vague_question'
              ? ' (6) That line asks when you are around without naming a day or time. Do not answer with a specific day, time, or part of the day; keep it vague and let the rep name one.'
              : ''; })())
        + (__prevHo && __msgs.length > 1 ? ' (5) Your own previous line was: "' + __prevHo.text.replace(/"/g, "'") + '" -- do not repeat it or its sentences word for word; if you already agreed to something, a short confirmation is fine.' : '')
      : '';
    const __basePrompt = sc.persona
      + '\n\nConversation so far:\n' + convo
      + '\n\nThis is a door-to-door canvassing conversation, not a full sales presentation. The realistic goal is NOT closing a sale on the spot -- it is: ' + sc.resolutionGoal + ' Only mark RESOLVED once that specific goal is actually reached. Showing real signs of opening up without fully reaching it is SOFTENING, not RESOLVED. Per the rules below, any calm, on-topic reply that does not fold still earns SOFTENING even if it does not use the exact technique above or reach that exact goal.'
      + '\n\nField technique a real trainer would teach for this exact objection: ' + sc.technique
      + '\n\n' + rules.join('\n\n')
      + neverHeardExample
      + latestRepFocus
      + '\n\nRespond in exactly this three-line format, nothing else, no markdown, no reasoning or explanation before or after it:\nLINE: <only the words the homeowner would say out loud, one to three sentences>\nSTATUS: <one word, exactly one of HOLDING, SOFTENING, RESOLVED, or CLOSED>\nMOOD: <a single digit from 1 to 5>';

  return __basePrompt + (state.extraInstructions ? state.extraInstructions : '');
}

function buildGradePromptServer(state) {
  const key = state.objectionKey;
  if (!Object.prototype.hasOwnProperty.call(OBJECTIONS, key)) throw new Error('unknown objectionKey: ' + key);
  const transcripts = { [key]: Array.isArray(state.transcript) ? state.transcript : [] };
  const plantedFact = { [key]: state.plantedFact || null };
  const scenarioStatus = { [key]: state.scenarioStatus || 'holding' };

  function analyzeRepText(key){
    const repLines = transcripts[key].filter(m=>m.speaker==='rep').map(m=>m.text);
    const joined = repLines.join(' \n ');
    const STRONG_FILLER_RE = /\b(um+|uh+|erm+|hm+)\b/gi;
    const SOFT_FILLER_RE = /\b(you know|i mean|kind of|sort of|like)\b/gi;
    const REPEAT_RE = /\b(\w+)\s+\1\b/gi;
    const strong = joined.match(STRONG_FILLER_RE) || [];
    const soft = joined.match(SOFT_FILLER_RE) || [];
    const repeats = joined.match(REPEAT_RE) || [];
    return { repLines, joined, strongCount: strong.length, strongList: strong, softCount: soft.length, softList: soft, repeatCount: repeats.length, repeatList: repeats };
  }

  function outcomeText(key){
    const sc = OBJECTIONS[key];
    const status = scenarioStatus[key];
    if(status === 'resolved') return 'The rep reached the real goal: ' + sc.resolutionGoal;
    if(status === 'softening') return 'The homeowner showed real signs of engaging but the round ended before fully reaching the goal (' + sc.resolutionGoal + ').';
    if(status === 'closed') return 'The homeowner ended the conversation and walked away before the rep reached the goal (' + sc.resolutionGoal + ').';
    return 'The rep did not move the homeowner off the original brush-off by the end of the round.';
  }

    const sc = OBJECTIONS[key];
    const convo = transcripts[key].map(m=>{
      if(m.speaker==='rep') return 'REP: ' + m.text;
      if(m.speaker==='homeowner') return 'HOMEOWNER: '+m.text;
      return null;
    }).filter(Boolean).join('\n');
    const a = analyzeRepText(key);
    const brushOffNote = sc.quickBrushOff
      ? '\n\nThis particular objection is a reflexive brush-off, not a substantive concern -- canvassing is volume work, and a real canvasser does not craft a bespoke rebuttal to every small thing a brush-off homeowner says. Do NOT penalize the rep for failing to specifically address a minor stated reason or preference (like "a phone call is a hassle" or "I do not have time for that today") -- a quick, confident, direct, repeated attempt at the actual goal (name, phone number, a scheduled company visit) is exactly the trained behavior here and should be credited as good technique, even if it shifts the ask between turns instead of perfectly answering what the homeowner just said.'
      : '';
    const productNote = plantedFact[key]
      ? '\n\nThe homeowner was dealing with a real, specific project detail this round that was not in the rep\'s original brief: ' + plantedFact[key] + '. Give real credit if the rep noticed, acknowledged, or referenced that detail in their own reply, and extra credit if they then asked a sharper, more specific follow-up question because of it (instead of ignoring it and sticking to generic lines). If the rep never engaged with it at all even though the homeowner clearly brought it up, that is a real, specific miss worth naming in WHAT TO FIX, quoting the homeowner\'s line that introduced it.'
      : '';
    // Found live 2026-12-16 (Erin's second test run): the rep pressed "Get my grade" right after the
    // homeowner's reply, and the grade docked the rep for "not answering her last line" -- but pressing
    // that button is exactly what ends the round, so the rep was never actually given a turn to respond
    // to it. Tell the model this directly whenever the transcript actually ends on a homeowner line,
    // rather than leaving it to notice that on its own.
    const meaningfulLines = transcripts[key].filter(function(m){ return m.speaker === 'rep' || m.speaker === 'homeowner'; });
    const lastMeaningfulLine = meaningfulLines[meaningfulLines.length - 1];
    const unansweredNote = (lastMeaningfulLine && lastMeaningfulLine.speaker === 'homeowner')
      ? '\n\nIMPORTANT: this transcript ends on a HOMEOWNER line, and the rep requested this grade immediately after it -- they were never given a turn to respond to that specific final line. Do not fault the rep anywhere in this writeup (WHAT TO FIX, KEY MOMENT, or elsewhere) for failing to answer, address, or follow up on that last homeowner line specifically; judge the round on everything up through the rep\'s own last reply instead.'
      : '';
    // Added 2026-12-17 per Martin: a plain color was useful for the points/streak system under the
    // hood, but reps wanted an actual report-card-style letter grade to go with the written feedback.
    // This is judged independently (not just a renamed copy of the color) so it carries real nuance
    // within whatever outcome the round landed on, rather than collapsing every GREEN round to the
    // same letter.
    const letterNote = '\n\nAlso judge the round on a school-style letter grade -- A, B, C, D, or F, no plus or minus signs. This is a separate, finer-grained judgment from the RED/YELLOW/GREEN call above, not just a renamed copy of it: as a loose guide, GREEN rounds are usually an A or a B, YELLOW rounds are usually a B or a C, and RED rounds are usually a D or an F, but use your own honest read of how strong this specific round actually was to land on the exact letter -- a strong GREEN earns an A, a weaker one a B; a rough RED earns an F, a RED that still had something going for it earns a D.';
    return 'You are an experienced door-to-door canvassing trainer scoring a practice roleplay. The rep\'s job at the door is NOT to close a sale -- it is: ' + sc.resolutionGoal + brushOffNote + productNote + unansweredNote + letterNote + '\n\nThis transcript comes from speech-to-text, so true audible stutters or "um"/"ah" sounds are usually filtered out by the recognizer before they ever become text -- you cannot hear the rep\'s actual voice. Judge filler words and repetition ONLY from what is literally written below, using the automatic counts already pulled out for you. Never claim to detect a vocal quality that cannot be present in text.\n\nAutomatic text scan of the rep\'s own lines this round:\n- Strong filler words (um, uh, erm, hm): ' + a.strongCount + (a.strongList.length? ' -- ' + a.strongList.join(', ') : '') + '\n- Soft filler/hedge phrases (like, you know, I mean, kind of, sort of): ' + a.softCount + (a.softList.length? ' -- ' + a.softList.join(', ') : '') + '\n- Repeated-word patterns (e.g. "the the", "I I"): ' + a.repeatCount + (a.repeatList.length? ' -- ' + a.repeatList.join(', ') : '') + '\n\nThe rep was practicing this door objection: "' + sc.name + '" (opening brush-off: "' + sc.objectionLine + '").\n\nOutcome of this round: ' + outcomeText(key) + '\n\nFull transcript:\n' + convo + '\n\nScore this round RED, YELLOW, or GREEN using all of: how clean the delivery was (the filler/repetition counts above), how confident and direct the rep\'s language was versus hedging ("I think", "maybe", "probably", "I guess"), and how persuasive and complete the rebuttal actually was at addressing this specific objection and moving toward the real goal.\n\nSpecifically recognize sales tie-down language -- phrases like "...right?", "fair enough?", "does that work for you?", "wouldn\'t you agree?", "make sense?" used to lock in a yes -- as a mark of trained, confident closing technique. Credit it as a strength. Never describe a tie-down as pushy, presumptuous, or "speaking for" the other person -- that is exactly what a tie-down is supposed to do, and using one well is a point in the rep\'s favor, not a flaw. The one real nuance from experienced in-home sales trainers: a tie-down lands best once after the actual concern has been addressed, and several stacked back-to-back without addressing anything real can come across as cornering someone -- only mention that if the transcript actually shows that stacked pattern, never as a generic caveat tacked onto a single well-placed tie-down.\n\nBefore you write anything, check four things against the labeled REP:/HOMEOWNER: transcript above: (1) Attribution -- for every specific quote or detail you plan to cite (a detail about the house, a concern, a piece of info), re-confirm which speaker actually said it first. Never credit the rep for "noticing," "picking up on," or "referencing" something the REP themselves is the one who originally brought up -- that credit only applies when the HOMEOWNER raised it and the rep responded to it. (2) Self-consistency -- WHAT WORKED and WHAT TO FIX must never cite the same rep line as both a strength and a mistake. If one specific line has a real mixed read (something about it worked, something about it also backfired), pick whichever side is actually more true of how the round turned out and make that your one take on that line; do not list it as a strength in one section and the key mistake in the other. (3) Don\'t manufacture a strength that isn\'t real -- on a round that ended RED or in a clear loss, do not stretch to praise a minor, incidental thing (politely answering a question, not being rude) just to have something in WHAT WORKED; if nothing the rep did actually helped the outcome, say so plainly and briefly in WHAT WORKED instead of inventing a strength that reads as a reach. (4) Don\'t fault the rep in WHAT TO FIX for failing to do something they already did -- before naming a miss, re-check the rep\'s actual lines in the transcript for whether they already said or did that exact thing (gave the name you\'re about to tell them to give, confirmed the detail you\'re about to tell them to confirm, and so on); if they already did it, that is not a real miss, do not list it.\n\nRespond in exactly this structure, plain text, no markdown symbols:\nOVERALL: <one word, exactly one of RED, YELLOW, or GREEN>\nLETTER: <one letter, exactly one of A, B, C, D, or F, no plus or minus sign>\nFILLER WORDS: <one short sentence on what the text shows, referencing the counts above>\nREPETITION: <one short sentence on what the text shows>\nCONFIDENCE AND DELIVERY: <one short sentence on hedging vs. directness in the rep\'s own words, crediting any tie-downs or assumptive closing language as a strength, not a flaw>\nWHAT WORKED: one or two concrete things, quoting the rep\'s own words\nWHAT TO FIX: one or two concrete misses, quoting the rep\'s own words\nKEY MOMENT: quote the single rep line, word for word, that mattered most to how this round actually turned out. On a win, that is the exact line that caused the shift to softening or fully winning. On a loss or a stall, that is the exact line where the homeowner started slipping away, or the exact point where a real opening was missed and not taken. In one sentence, explain why that specific moment was the turning point, tied to the actual technique at play (a tie-down, a vague ask versus a specific day/time, folding under pressure, repeating a line that already failed, and so on).\n\nDo not include a suggested or rewritten line for the rep anywhere, including in KEY MOMENT -- identify the moment and explain why it mattered, never what should have been said instead. Be direct and specific. Give genuine credit where earned, and be plainly honest where it isn\'t.';
}

// ============================================================================================
// Post-processing on the model's raw reply (added 2026-12-19, per Martin, after the "huh"/"Okay"
// tics and the cant_afford_it stuck-loop proved resistant to a third round of prompt wording).
// Martin's own call, stated directly: any fix here cannot add latency. Turning thinking on (even
// gated) was rejected for the same reason thinking was turned off entirely on 2026-12-17 -- it's a
// genuine per-call cost, and "huh" specifically is common enough (near 100% on never_heard_of_you
// turn 1, measured live the same day these fixes shipped) that gating thinking on it would mean
// most of that objection's opening replies pay the tax, not a rare one. A forced-retry call was
// also considered and rejected for the same reason -- it still means a second full model call on
// every turn that violates, and "huh" violates almost every time right now.
//
// Instead, these are pure text/string operations on the model's own already-generated reply --
// zero network calls, zero added latency, microseconds of CPU. The tradeoff, stated plainly: these
// are blunt edits to text that already exists, not a fix to what the model would have said, so the
// occasional result reads slightly less smooth than if the model had never produced the bad text in
// the first place. Only ever applied to the real per-round reply (buildPromptFromState with
// kind !== 'grade'), never to the ~12 small one-word classifier calls elsewhere in the app (those
// send a plain {prompt}, not {state}, and never reach this code path) and never to the grade
// writeup. Every step fails open: if parsing the model's three-line format doesn't match what's
// expected, the original text is returned completely untouched rather than risk mangling it.
// ============================================================================================

// Fix 1: the "huh" filler tic. A separate HARD BAN rule on this word already exists above (added
// 2026-12-17) and was re-verified clean 5/5 at the time -- live testing on 2026-12-19 found it had
// come back, 3/3 reproductions, on a brand-new scenario unrelated to the neverHeardExample few-shot
// block that was the first suspected cause. Telling the model not to say a word is a request, not
// an enforcement mechanism; this makes it one. Handles "X, huh --", "X, huh?", "X, huh.", and a
// leading "Huh, " opener. Capitalizes whatever word ends up at the start of the line afterward,
// since removing a leading filler can otherwise leave a lowercase word there.
function stripHuhFiller(line) {
  let out = line;
  // ", huh" (with or without a trailing ? or . immediately after) -- the overwhelmingly common
  // shape found live: "Summit Roofing, huh -- ...", "Rock River, huh? ...". Deliberately does not
  // also consume trailing whitespace here, so a following " -- " keeps its leading space instead of
  // ending up glued to the previous word.
  out = out.replace(/,\s*huh\b/gi, '');
  // A standalone/leading "huh" not preceded by a comma ("Huh, I didn't expect that.", or "huh" on
  // its own as a whole reply fragment).
  out = out.replace(/\bhuh\b[,.]?\s*/gi, '');
  // Cleanup: no space before leftover punctuation, no doubled punctuation/spaces.
  out = out.replace(/\s+([?!.,])/g, '$1');
  out = out.replace(/([?!.,])\1+/g, '$1');
  out = out.replace(/\s{2,}/g, ' ').trim();
  // Capitalize the first letter in case removal left a lowercase word leading the sentence.
  out = out.replace(/^[a-z]/, (c) => c.toUpperCase());
  // Same for a word that now starts a sentence mid-line: found live right after this first shipped,
  // "Rock River. Huh, no, I still..." became "Rock River. no, I still..." Only done when something
  // was actually removed, and requires a 2+ letter word before the period so "5 p.m. tomorrow"
  // (single-letter abbreviation) is never touched.
  if (out !== line) {
    // "?." / "!." left behind when a "Huh." between them is removed -> just "?" / "!".
    out = out.replace(/([?!])\.+/g, '$1');
    // Allows a closing apostrophe/quote/paren right before the punctuation -- found live, "the
    // Garcias'? okay, ..." wasn't capitalized because the apostrophe broke the earlier pattern.
    out = out.replace(/(\b\w{2,}['"\u2019)\]]?[.?!]+\s+)([a-z])/g, (m, p, c) => p + c.toUpperCase());
  }
  return out;
}

// Fix 1b: trailing "though" (", though." / ", though?" at the end of a sentence). Same story as
// "huh" -- a HARD BAN on exactly this was added 2026-12-17, verified clean at the time, and it was
// caught slipping through again live on 2026-12-19 ("...at the factory end, though?"). Only the
// sentence-final position is removed; "though" mid-sentence ("though I guess...") is untouched,
// matching the original rule's scope.
function stripTrailingThough(line) {
  return line.replace(/,?\s+though([.?!])/gi, '$1');
}

// Fix 2: the "Okay"/"OK" opener tic. Same shape of fix as stripHuhFiller -- a HARD BAN rule already
// exists (added 2026-12-19) but a prompt-only ban on a filler word is exactly the category that
// keeps proving unreliable on this app, so this guarantees it the same way.
//
// Extended same day after the first version shipped: the model immediately moved the tic one word
// over and opened 8 of 8 tested lines with "Hm, okay," (partly self-inflicted -- the prompt rule's
// own list of suggested replacement openers put "Hm," first). So this now (a) always strips a
// leading filler chain that contains okay/ok ("Okay,", "Hm, okay,", "Okay, hm,"), and (b) for any
// other single leading filler word, strips it if her previous line opened with the same word --
// a mechanical "never the same opener twice in a row" rule, which is what actually reads as a tic
// to a listener, without banning a natural one-off "Well," or "Honestly," outright.
const FILLER_OPENER_RE = /^(hm+|well|honestly|alright|look|yeah|so|i mean|listen)\b[,.]?\s+/i;
function leadingFillerWord(line) {
  const m = FILLER_OPENER_RE.exec(String(line || '').trim());
  return m ? m[1].toLowerCase().replace(/^hm+$/, 'hm') : null;
}
function stripOkayOpener(line, prevHomeownerLine) {
  let out = line;
  // (a) any leading chain of hm/okay/ok fillers that includes okay/ok
  const chain = /^((hm+|okay|ok)[,.]?\s+)+/i.exec(out);
  if (chain && /\b(okay|ok)\b/i.test(chain[0])) {
    out = out.slice(chain[0].length);
  }
  // (b) same single filler opener as her previous line -> strip it
  const word = leadingFillerWord(out);
  if (word && prevHomeownerLine && leadingFillerWord(prevHomeownerLine) === word) {
    out = out.replace(FILLER_OPENER_RE, '');
  }
  if (out === line) return line;
  // Found live 2026-12-19: "Okay -- you're not the first..." lost its "Okay" and shipped as
  // "-- you're not the first...". Drop any punctuation left dangling at the front.
  out = out.replace(/^[\s\u2014\u2013\-,;:.]+/, '');
  if (!out) return line;
  return out.replace(/^[a-z]/, (c) => c.toUpperCase());
}

// Fix 2b: repeated lead-in. Found live 2026-12-19 on not_interested: 9 of 9 replies across three
// rounds opened by echoing the rep's hook back as a question ("Two doors down at the Garcias'?")
// -- the same opening fragment every single turn, a tic one level up from a single filler word. If
// her new line's first sentence/fragment is a near-copy of her previous line's first fragment AND
// there's real content after it, drop the repeated lead-in and keep the rest. Never empties a
// line -- a reply that is only the repeated fragment is left as-is.
function firstFragment(line) {
  const m = /^(.{3,120}?[?.!\u2014]+)\s+(\S[\s\S]*)$/.exec(String(line || '').trim());
  return m ? { head: m[1], rest: m[2] } : null;
}
// Compares against EVERY earlier homeowner line this round, not just the last one -- the first
// version only checked the previous line, so the echo came back every other turn (live: 6 of 12).
function stripRepeatedLeadIn(line, priorHomeownerLines) {
  const priors = Array.isArray(priorHomeownerLines) ? priorHomeownerLines : (priorHomeownerLines ? [priorHomeownerLines] : []);
  if (!priors.length) return line;
  const cur = firstFragment(line);
  if (!cur) return line;
  const norm = (x) => x.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const a = norm(cur.head);
  if (!a || a.split(' ').length < 2) return line; // a one-word "Hm." isn't this pattern -- the opener rule handles those
  // Only the echo pattern this was built for: a short fragment ending in "?" or a dash. Found in the
  // 2026-12-19 sweep: a broader version cut "Tuesday at 6:30 could work, Dana." (a real agreement that
  // happened to repeat her previous line's opening) and shipped only the sentence after it.
  if (!/[?\u2014\u2013-]\s*$/.test(cur.head) || a.split(' ').length > 8) return line;
  if (/\d|\b(tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|morning|afternoon|evening|works?|yes|sure)\b/i.test(cur.head)) return line;
  for (const p of priors) {
    const prev = firstFragment(p);
    if (!prev) continue;
    if (a === norm(prev.head) || jaccardSimilarity(cur.head, prev.head) >= 0.6) {
      const rest = cur.rest.replace(/^[\s\u2014\u2013\-,;:.]+/, '');
      return rest ? rest.replace(/^[a-z]/, (c) => c.toUpperCase()) : line;
    }
  }
  return line;
}

// Fix 2c: leaked self-correction with no "LINE:" marker. Found live 2026-12-19 (and never once in
// the 456 real homeowner lines logged before that day -- so this is new, most likely from the extra
// rule pressure added that day with thinking off): "...I'd rather not do mornings during the week.
// Actually that's a problem: I'm going with Wednesday at 6 since it's evenings, so: Wednesday at 6
// works for me." Only fires on explicit self-correction phrases a homeowner would never naturally say
// at the door; keeps the model's own final answer after the last one (and after a trailing "so:" style
// colon, which is how these leaks hand off to the real answer). A plain conversational "Wait,
// Wednesday is what I said" does not match and is left alone.
const SELF_CORRECTION_RE = /(actually,? that'?s a problem|wait,? i need to fix (that|this)|i need to fix (that|this)|let me (fix|redo|rephrase) (that|this)|wait,? that'?s (wrong|not right)|i shouldn'?t (originate|propose|bring up|volunteer)|(?:sorry|oops|wait),?\s*(?:the word\s*)?["\u201c'][^"\u201d']{0,20}["\u201d']\s*(?:is|was)\s*(?:banned|not allowed|off-limits)|\b(?:that word|the word ["\u201c'][^"\u201d']{0,20}["\u201d']) is (?:banned|not allowed))/gi;
function stripSelfCorrection(line) {
  let last = null;
  let m;
  SELF_CORRECTION_RE.lastIndex = 0;
  while ((m = SELF_CORRECTION_RE.exec(line)) !== null) last = m;
  if (!last) return line;
  let after = line.slice(last.index + last[0].length);
  const colon = after.lastIndexOf(':');
  if (colon !== -1) after = after.slice(colon + 1);
  after = after.replace(/^[\s.,:;!?\u2014-]+/, '').trim();
  let out = after.length >= 2 ? after : line.slice(0, last.index).trim();
  if (!out) return line;
  console.log('[reply] stripped leaked self-correction (no LINE: marker)');
  return out.replace(/^[a-z]/, (c) => c.toUpperCase());
}

// Fix 2d: echoing the rep's question back before answering it. Found in the 2026-12-19 sweep on
// price_at_door, twice: rep asks "Are these the original windows on the house?" and the reply opens
// "Are the windows original? Yeah, they're..." -- reads like a tic, not a person. If her line opens
// with a short question that's a near-copy of a sentence in the rep's latest line, drop it and keep
// the answer. Never touches a head with a number/time in it (a confirming "Tomorrow at 5? Sure." is
// natural), and never empties the line.
function stripEchoedRepQuestion(line, lastRepLine) {
  if (!lastRepLine) return line;
  const m = /^(.{3,90}?\?)\s+(\S[\s\S]*)$/.exec(String(line || '').trim());
  if (!m) return line;
  const head = m[1];
  if (head.split(/\s+/).length > 10 || /\d|\b(tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(head)) return line;
  const parts = String(lastRepLine).split(/[.?!\u2014]+/);
  let best = 0;
  for (const part of parts) best = Math.max(best, jaccardSimilarity(head, part));
  if (best < 0.5) return line;
  const rest = m[2].replace(/^[\s\u2014\u2013\-,;:.]+/, '');
  if (!rest) return line;
  return rest.replace(/^[a-z]/, (c) => c.toUpperCase());
}

// Fix 3: homeowner-fabrication guard, mechanical version. The existing "don't invent a specific
// house category from a generic mention" HARD RULE (added 2026-12-17) is prompt-only and has now
// been caught failing twice live (the Erin/gutters bug, and again on 2026-12-19 -- "Rock River"/
// "gutters" invented from a generic "roofing and window work" opener, and separately "a promotion on
// windows and doors" invented from "a run of jobs on this street"). This scans the homeowner's new
// line for a trade-category word that does not appear anywhere in the rep's own transcript lines so
// far, nor in this round's actual houseScopingFacts/plantedFact (the facts that ARE legitimately
// hers to bring up) -- and swaps it for a generic stand-in rather than let an invented specific ride
// through. Deliberately narrow (a fixed word list, not full semantic fabrication detection) to keep
// this a zero-latency string operation; a miss here just means the existing prompt-only rule is the
// only backstop, same as before this fix existed.
// Deliberately excludes words that show up constantly in normal door-to-door speech with no trade
// meaning at all -- "door" ("you're at my door"), singular "window" ("a window of time"), "fence"
// ("I'm on the fence about it") -- since swapping those would break ordinary dialogue far more often
// than it would catch a real fabrication.
// Also excludes roof/roofing: the documented fabrications were never the roof itself (in the Erin
// bug, a company NAME containing "roofing" was what triggered an invented "gutters"), while "up on
// the roof" is a natural, common phrase in an estimate conversation that would misfire constantly.
const TRADE_CATEGORY_WORDS = ['gutters', 'gutter', 'windows', 'siding', 'deck', 'driveway', 'insulation', 'flooring', 'solar', 'hvac'];
// groundedFactsLower: ONLY text she's actually allowed to volunteer -- the rep's own lines (passed
// separately), this round's plantedFact (explicitly meant to be brought up unprompted), and her own
// earlier lines this round (already-said, already-passed-through-this-guard content). NOT
// houseScopingFacts: every round rolls background facts for windows AND gutters AND the roof, and
// the persona rules treat those as reactive-only ("engage with whichever one the rep actually asks
// about... do not steer toward a different one yourself"). Counting them as grounding would make
// this guard never fire on exactly the gutters/windows fabrication it exists to catch.
function groundTradeCategoryWords(line, repTextLower, groundedFactsLower) {
  let out = line;
  for (const word of TRADE_CATEGORY_WORDS) {
    const re = new RegExp('\\b' + word + '\\b', 'i');
    if (!re.test(out)) continue;
    // Stem match so the rep saying "gutter" grounds her saying "gutters" (and vice versa).
    const stem = word.replace(/s$/, '');
    const mentionedByRep = repTextLower.includes(stem);
    const inGroundedFacts = groundedFactsLower.some((f) => f.includes(stem));
    if (mentionedByRep || inGroundedFacts) continue; // legitimately grounded -- leave it alone
    // Not grounded anywhere -- swap the specific word for a generic stand-in. If it was preceded by
    // an article/possessive ("the gutters," "my windows," "your roof"), swap the whole phrase for
    // "that" -- otherwise a bare word swap leaves "the that," caught in local testing before ship.
    // A bare occurrence with no article in front becomes "it" instead, which reads more naturally
    // as a standalone pronoun than "that" does mid-sentence. Singular/plural matching on the
    // replacement isn't attempted; both stand-ins read fine in place of either form.
    // Plural words get plural stand-ins ("the gutters might be due" -> "those might be due", not
    // "that might be due"; "my windows are old" -> "those are old", not "that are old").
    // Only article/possessive phrases are swapped. A bare-word swap was removed 2026-12-19 after it
    // produced broken text live ("not in the market for new windows or doors" -> "new them or
    // doors"); bare occurrences are left alone and caught by the QA scanner instead.
    const plural = /s$/.test(word);
    // A place someone stands ("from the driveway", "on the deck") is a location, not a claimed project -- live
    // 2026-12-19 it turned "what did you see from the driveway?" into "from that?".
    const placeGuard = (word === 'driveway' || word === 'deck') ? '(?<!\\b(?:from|in|on|up|down|across|at|by|off|onto|into)\\s)' : '';
    out = out.replace(new RegExp(placeGuard + '\\b(the|your|my|those|these|our)\\s+' + word + '\\b', 'gi'), plural ? 'those' : 'that');
  }
  return out;
}

// Fix 4: the stuck-loop guard. Started as cant_afford_it only; extended to not_interested later the
// same day (Martin's call, after live testing showed it still looping). Scoped per objection via
// LOOP_BREAKER_REQUIREMENTS below -- only objections with direct live evidence and a documented
// technique to check against, not generalized to every objection, same cautious, evidence-only
// scoping already used for the "number" ban. Rather than ask the model
// to notice it's repeating itself (the existing no-repeat rule already asks for exactly this and
// isn't holding), this computes word-overlap between the new line and the homeowner's own last line
// directly (cheap, local, no model call) and -- only when the rep has ALREADY done what this
// objection's technique calls for (acknowledged the concern, offered a specific day/time, and
// mentioned no-obligation/financing/no-pressure framing) -- forces the status forward instead of
// leaving the round stuck at HOLDING indefinitely. This is the same pattern already used elsewhere
// in this app for a code-level status override (the 2026-12-17 fix that downgrades an undeserved
// CLOSED to HOLDING), just running in the opposite direction.
const STOPWORDS = new Set(['the','a','an','and','or','but','to','of','in','on','at','is','it','its',"it's",'im',"i'm",'you','your','that','this','my','me','for','with','just','so','be','not','do','does','did','if','as','will','would','could','can','still','really','get','got','out','up','on','about']);
function contentWords(s) {
  const words = (String(s).toLowerCase().match(/[a-z']+/g) || []).filter((w) => w.length > 2 && !STOPWORDS.has(w));
  return new Set(words);
}
function jaccardSimilarity(a, b) {
  const wa = contentWords(a);
  const wb = contentWords(b);
  if (!wa.size || !wb.size) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  const union = wa.size + wb.size - inter;
  return union === 0 ? 0 : inter / union;
}
// Tightened 2026-12-19 when this was extended to not_interested: the first version also matched bare
// "today/tonight/morning/afternoon/evening," which a rep says constantly without offering a time at
// all ("good afternoon," "we're on your street today"). Now requires an actual day name, "tomorrow,"
// or a real clock time ("at 4," "around 5:30," "6pm").
const REP_TIME_OFFER_RE = /\b(tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend)\b|\b(at|around) (\d{1,2}(:\d{2})?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon)\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.|o'?clock)/i;
const REP_NO_PRESSURE_RE = /\b(free|no obligation|no-obligation|zero obligation|no cost|no pressure|no strings|financing|payment plan)\b/i;
// not_interested's technique is a specific, local hook (a neighbor, the street, a storm, something
// shared about the houses on the block) -- this is the code-level check for "the rep actually did that."
const REP_LOCAL_HOOK_RE = /\b(neighbou?rs?|next door|doors? (down|over)|down the (street|road|block)|across the street|(on|up|along) (this|your|the) (street|block|road)|around the corner|storm|hail|wind ?storm|wind damage|same (year|builder)|(this|your) neighbou?rhood)\b/i;
// A line where she is actually leaving ("I'll pass," "have a good day") is never upgraded -- forcing
// SOFTENING onto a goodbye would read as nonsense to the player. Those are left exactly as the model
// returned them (the persona text is what has to fix that case, not this guard).
const EXIT_SIGNAL_RE = /\b(i'?ll pass|have a good (one|day|night|evening)|take care|goodbye|no thanks)\b/i;
// Threshold set from real stuck-loop data, not guessed: the three consecutive homeowner lines in
// the live cant_afford_it transcript that originally surfaced this bug (2026-12-19 full sweep)
// scored 0.18, 0.30, and 0.24 against each other on this word-overlap measure -- 0.15 catches all
// three pairs with a small margin, while still requiring real, substantial shared vocabulary
// (content words only, stopwords already excluded).
const STUCK_LOOP_SIMILARITY_THRESHOLD = 0.15;
// Per-objection "the rep has already done what this objection's technique calls for" checks. Every
// regex listed must match somewhere in the rep's lines so far before a stuck HOLDING is upgraded.
// Only objections with direct live evidence of the stuck loop are listed; anything not here is
// never touched by this guard.
const LOOP_BREAKER_REQUIREMENTS = {
  cant_afford_it: [REP_TIME_OFFER_RE, REP_NO_PRESSURE_RE],   // acknowledged + free/no-pressure framing + a real time
  not_interested: [REP_TIME_OFFER_RE, REP_LOCAL_HOOK_RE],    // a specific local hook + a real time
};
// Note: an earlier version also skipped this upgrade when her line contained an agreement word
// ("yeah," "sure," "that works"). Removed when generalizing: upgrading HOLDING to SOFTENING on a line
// where she's agreeing is the correct direction anyway, and "Yeah, I hear you, but..." used as a
// filler opener was blocking real stuck lines from being caught.
function maybeBreakStuckLoop(objectionKey, newLine, newStatus, transcript) {
  const requirements = LOOP_BREAKER_REQUIREMENTS[objectionKey];
  if (!requirements || newStatus !== 'HOLDING') return { status: newStatus, line: newLine };
  if (EXIT_SIGNAL_RE.test(newLine)) return { status: newStatus, line: newLine };
  const homeownerLines = transcript.filter((m) => m && m.speaker === 'homeowner' && typeof m.text === 'string');
  if (homeownerLines.length < 2) return { status: newStatus, line: newLine }; // need at least 2 prior homeowner lines to call this a loop
  const lastHomeownerLine = homeownerLines[homeownerLines.length - 1].text;
  const similarity = jaccardSimilarity(newLine, lastHomeownerLine);
  if (similarity < STUCK_LOOP_SIMILARITY_THRESHOLD) return { status: newStatus, line: newLine }; // not a repeat -- leave status as the model gave it
  const repText = transcript.filter((m) => m && m.speaker === 'rep' && typeof m.text === 'string').map((m) => m.text).join(' \n ');
  if (requirements.every((re) => re.test(repText))) {
    // Martin, 2026-12-19 (after QA Run 1 found the app counts SOFTENING as a win): keep the guard, but
    // "she should accept if you win and not push back" -- so when it fires, her line becomes a plain
    // acceptance of the time the rep actually offered (most recent rep line that names one), and the
    // status is RESOLVED to match. If no concrete day/time can be pulled from the rep's lines, the guard
    // does not fire at all, rather than award a win she never actually agreed to.
    const t = extractOfferedTime(transcript);
    if (!t) return { status: newStatus, line: newLine };
    console.log('[reply] ' + objectionKey + ' stuck-loop guard fired: jaccard=' + similarity.toFixed(2) + ', accepting "' + t + '" -> RESOLVED');
    return { status: 'RESOLVED', line: acceptanceLine(t) };
  }
  return { status: newStatus, line: newLine };
}

// The day/time the rep most recently offered ("Thursday at 6", "tomorrow evening", "Saturday morning").
// Takes the first option in that line (a rep offering "X or Y" gets X). Requires a real day word.
const OFFERED_TIME_RE = /\b(today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b(?:\s+(?:morning|afternoon|evening|night))?(?:\s+(?:at|around)\s+(?:\d{1,2}(?::\d{2})?(?:\s*(?:am|pm|a\.m\.|p\.m\.))?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon))?/i;
function extractOfferedTime(transcript) {
  const reps = (transcript || []).filter((m) => m && m.speaker === 'rep' && typeof m.text === 'string');
  for (let i = reps.length - 1; i >= 0; i--) {
    const m = OFFERED_TIME_RE.exec(reps[i].text);
    if (m) return m[0].trim().toLowerCase().replace(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/, (w) => w[0].toUpperCase() + w.slice(1));
  }
  return null;
}
// Plain acceptances. Deliberately free of anything the client's own checks read as a hedge or
// non-commitment ("I guess," "could work," "maybe," "before I commit," "I'll call you") so the app
// scores it the way it reads: a booked visit. Several variants so it doesn't sound canned.
const ACCEPT_TEMPLATES = [
  (t) => t + ' works for me. Keep it to a quick look and we\'re good.',
  (t) => 'Alright, ' + t + ' it is. I\'ll be here.',
  (t) => t + ' is fine, I\'ll be home. Just a look, nothing gets decided that day.',
  (t) => 'Let\'s do ' + t + '. I\'ll see you then.',
  (t) => 'Fine, ' + t + ' works. I\'ll be around.',
];
function acceptanceLine(t) {
  const out = ACCEPT_TEMPLATES[Math.floor(Math.random() * ACCEPT_TEMPLATES.length)](t);
  return out.replace(/^[a-z]/, (c) => c.toUpperCase());
}

// Martin, 2026-12-19: on objections that aren't about a spouse, a spouse/decision-maker condition should
// come up in roughly 1 round out of 4 -- a fair curveball (his winning-sequence doc's answer is the pencil-in
// close), not the near-every-round pattern that quoted prompt examples had produced. Decided per round,
// deterministically, from the objection key + the rep's first line (both fixed for the whole round), so
// every turn of the same round gets the same answer with no extra state or calls.
const SPOUSE_EXEMPT_KEYS = ['spouse_not_home', 'leave_your_card'];
function spouseCurveballRound(objectionKey, transcript) {
  if (SPOUSE_EXEMPT_KEYS.includes(objectionKey)) return false;
  const firstRep = (transcript || []).find((m) => m && m.speaker === 'rep' && typeof m.text === 'string');
  if (!firstRep) return false;
  const key = objectionKey + '|' + firstRep.text.trim().toLowerCase();
  let h = 5381;
  for (let i = 0; i < key.length; i++) h = (((h * 33) >>> 0) ^ key.charCodeAt(i)) >>> 0;
  return h % 4 === 0;
}

// In rounds that did NOT roll the spouse curveball, cut a spouse/decision-maker condition she adds anyway
// (prompt wording alone left it in ~1 of 6 replies). Cuts just the attached clause when it can
// ("Monday at 6 is fine, but I'll need to check with my husband first..." -> "Monday at 6 is fine."),
// otherwise the whole sentence, plus an orphaned "Would that be a problem?" right after it. Never empties
// the line; a benign mention with no condition attached is left alone.
const SPOUSE_WORD_RE = /\b(husband|wife|spouse|partner)\b/i;
const SPOUSE_COND_RE = /\b(need|needs|want|wants|has to|have to|check with|run it by|approve|be there|be home|be here|in on it|sit in|his call|her call|handles|decides?|decision|as long as|assuming|until)\b/i;
function stripInventedSpouseCondition(line) {
  if (!SPOUSE_WORD_RE.test(line)) return line;
  const sentences = line.match(/[^.?!]+[.?!]*/g) || [line];
  const kept = [];
  let removedPrev = false;
  for (const sen of sentences) {
    if (SPOUSE_WORD_RE.test(sen) && SPOUSE_COND_RE.test(sen)) {
      let cut = sen.replace(/,?\s+(?:but|though|as long as|so long as|assuming|only if|if|since)\b[\s\S]*$/i, '');
      if (cut === sen || SPOUSE_WORD_RE.test(cut)) {
        // No conjunction to cut at: keep the leading comma-separated clauses that don't mention the spouse.
        const parts = sen.split(/,\s*/); const lead = [];
        for (const part of parts) { if (SPOUSE_WORD_RE.test(part)) break; lead.push(part); }
        cut = lead.join(', ');
      }
      if (cut && cut !== sen && !SPOUSE_WORD_RE.test(cut) && cut.trim().split(/\s+/).length >= 2) {
        kept.push(cut.replace(/[,;:\s]+$/, '') + '.');
      }
      removedPrev = true;
      continue;
    }
    if (removedPrev && /^\s*(would|will|is|does|could) that (be a problem|be okay|be alright|work)\?\s*$/i.test(sen)) { removedPrev = false; continue; }
    removedPrev = false;
    kept.push(sen.trim());
  }
  const out = kept.join(' ').replace(/\s{2,}/g, ' ').trim();
  if (out.length < 3 || out === line) return line;
  console.log('[reply] stripped an invented spouse condition (non-curveball round)');
  return out.replace(/^[a-z]/, (c) => c.toUpperCase());
}

// ---- Volunteered time (Martin, 2026-12-17 + 2026-12-19): "the rep proposes, the homeowner reacts." She never
// names a day/time before the rep has named one, and a VAGUE rep question ("are you usually around this time of
// day?") never gets concrete availability back. Four prompt rules already said so and it still happened (real
// logs: a vague question got "mostly I'm home in the evenings after 5"; Run 1: a passive rep said "give us a call"
// and she answered with her husband's weekday hours and invited the rep over). This cuts the availability
// clause/sentence mechanically, plus an orphaned "come by then?" right after it. Exempt: spouse_not_home when the
// rep asked when her spouse / both of them are home (that persona allows his general availability).
const HO_TIME_RE = /\b(tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|mondays|tuesdays|wednesdays|thursdays|fridays|saturdays|sundays|weekends?|weekdays?|weeknights?)\b|\b(?:at|around|after|before|by|until|till)\s+(?:\d{1,2}(?::\d{2})?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon)\b(?![,.]?\d)(?!\s*(?:years?|yrs|feet|ft|foot|windows|squares|months?|weeks?|days|percent|miles|minutes|grand|thousand|bucks|dollars|hundred)\b)|\b\d{1,2}(?::\d{2})?\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)|\b(?:mornings?|afternoons?|evenings?|nights)\b|\bafter (?:work|(?:he|she|they|i|we) (?:gets?|get) (?:off|home|back|in))\b/i;
const HO_AVAIL_RE = /\b(home|free|available|off|work|works|working|better|best|good|fine|open|usually|normally|likely|easier|easiest|prefer|rather|how about|what about|(?:can|could) you (?:do|come|make)|(?:i'?m|we'?re|he'?s|she'?s|be|usually|normally|mostly) around|come (?:by|out|back|over)|stop by|swing by|drop by|try|catch|back|gets? (?:home|back|off|in)|be (?:here|there|home))\b/i;
// What counts as the REP having named a time, for this rule only. Broader than REP_TIME_OFFER_RE (left alone
// because the stuck-loop guard depends on it): real reps write "5:00 today", "set you up for 1:00".
const REP_NAMED_TIME_RE = /\b(today|tonight|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekends?|weekdays?)\b|(?<!good )\b(mornings?|afternoons?|evenings?)\b|\b(?:at|around|by) (?:\d{1,2}(?::\d{2})?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|noon)\b|\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:am|pm|a\.m\.|p\.m\.|o'?clock)/i;
const SUBORDINATE_START_RE = /^(if|when|since|because|as long as|so long as|unless|though|although|assuming|once)\b/i;
const BARE_ACCEPT_RE = /^(?:yeah,?\s*|sure,?\s*|well,?\s*)?(?:that'?d|that would|that'?s|that|it'?d|it'?s|it would|that could|that should|that will|that'?ll|it could|it should)\s+(?:really\s+|probably\s+)?(?:be\s+)?(?:work|works|fine|good|great|okay|ok|perfect|better|easiest|best)\b[^.?!]*[.!?]?$/i;
const HO_PAST_RE = /\b(last|ago|yesterday|this past|was|had|used to)\b/i;
const VAGUE_AVAIL_Q_RE = /\b(usually (?:around|home|free|in)|normally (?:around|home|free)|good time|best time|better time|when (?:are|is|would|do|does|will|works?) (?:you|it|that|a good|be)|when would (?:be|work)|what time (?:works|is good|is best|would|are you|do you|is better)|what day (?:works|is good|is best|would|is better)|when works|whenever works|what works|available|get lucky|around this time)\b/i;
const ORPHAN_THEN_RE = /\b(then|by then|around then|that time|after that)\b/i;
// A clause that only points back at the time just removed ("so that's when we're both around") -- meaningless once it's gone.
const ORPHAN_REF_RE = /^(?:so\s+|and\s+)?(?:that'?s|that is|which is|this is|it'?s) (?:when|the (?:best )?time|a good time|our best time|usually when)\b|\b(?:around|by|at|come (?:by|back|over)|stop by|swing by) then\b|\b(?:at |around )?that time\b/i;
const VISIT_VERB_RE = /\b((?:come|came|stop|swing|drop) (?:by|over|out|back)|works?|be (?:here|home|there)|set (?:something|it|a time|that|one) up|schedule)\b/i;
// A short clause that only accepts something by pointing at it ("I'd be fine with that", "that might actually work for
// both of us", "let's shoot for that") -- hollow once the thing it pointed at was cut.
function isHollowAccept(c) {
  return c.split(/\s+/).length <= 10 && /\b(that|it|then|this)\b/i.test(c)
    && /\b(work|works|working|fine|good|great|okay|ok|perfect|better|easiest|best|shoot for|go with|do that|sounds?|count me in)\b/i.test(c);
}
function isAvailabilityText(t) { return HO_TIME_RE.test(t) && HO_AVAIL_RE.test(t) && !HO_PAST_RE.test(t); }
function shouldStripVolunteeredTime(objectionKey, transcript) {
  const repLines = (transcript || []).filter((m) => m && m.speaker === 'rep' && typeof m.text === 'string').map((m) => m.text);
  if (!repLines.length) return false;
  const last = repLines[repLines.length - 1];
  if (objectionKey === 'spouse_not_home'
    && /\b(he|him|his|husband|wife|she|her|spouse|partner|both|you two)\b/i.test(last)
    && /\b(when|what time|what day|what's a day|which day|usually|normally|typically|gets? home|be home)\b/i.test(last)) return false;
  if (!repLines.some((t) => REP_NAMED_TIME_RE.test(t))) return 'no_rep_time';
  if (!REP_NAMED_TIME_RE.test(last) && VAGUE_AVAIL_Q_RE.test(last)) return 'vague_question';
  return false;
}
// Returns { line, stripped, emptied }. Never returns an empty line: if everything would go, the caller
// substitutes a short non-committal line.
function stripVolunteeredTime(line) {
  const sentences = line.match(/[^.?!]+[.?!]*/g) || [line];
  const kept = [];
  let stripped = false;
  let removedPrev = false;
  for (const raw of sentences) {
    const sen = raw.trim();
    if (!sen) continue;
    if (removedPrev && (ORPHAN_REF_RE.test(sen) || (ORPHAN_THEN_RE.test(sen) && VISIT_VERB_RE.test(sen)))) { stripped = true; continue; }
    if (removedPrev && (BARE_ACCEPT_RE.test(sen) || isHollowAccept(sen))) { stripped = true; continue; }
    if (removedPrev) {
      const parts = sen.split(/,\s*(?:and|but|so)\s+|,\s*/i).map((c) => c.trim()).filter(Boolean);
      const keepParts = parts.filter((c) => !isHollowAccept(c) && !ORPHAN_REF_RE.test(c));
      if (keepParts.length < parts.length) {
        stripped = true; removedPrev = false;
        if (keepParts.length && keepParts.join(' ').split(/\s+/).length >= 3) {
          const j = keepParts.join(', ').replace(/^[a-z]/, (ch) => ch.toUpperCase());
          kept.push(/[.?!]$/.test(j) ? j : j + '.');
        }
        continue;
      }
    }
    removedPrev = false;
    if (!isAvailabilityText(sen)) { kept.push(sen); continue; }
    stripped = true;
    removedPrev = true;
    const clauses = sen.split(/,\s*(?:but|so|and)\s+|,\s*|\s+(?:but|so)\s+|;\s*|\s+--?\s+|\s*\u2014\s*/i);
    const good = clauses.map((c) => c.trim()).filter((c) => c.split(/\s+/).length >= 3 && !isAvailabilityText(c) && !HO_TIME_RE.test(c)
      && !SUBORDINATE_START_RE.test(c) && !ORPHAN_REF_RE.test(c) && !(ORPHAN_THEN_RE.test(c) && VISIT_VERB_RE.test(c)) && !BARE_ACCEPT_RE.test(c) && !isHollowAccept(c));
    if (good.length && good.length < clauses.length) {
      const joined = good.join(', ').replace(/[,;:\s\u2014-]+$/, '').trim();
      if (joined.split(/\s+/).length >= 2) {
        const end = /[?]$/.test(sen) && /\?$/.test(good[good.length - 1].trim()) ? '' : (/[.?!]$/.test(joined) ? '' : '.');
        kept.push(joined.replace(/^[a-z]/, (c) => c.toUpperCase()) + end);
      }
    }
  }
  const out = kept.join(' ').replace(/\s{2,}/g, ' ').trim();
  if (!stripped) return { line, stripped: false, emptied: false };
  if (out.length < 3) return { line, stripped: true, emptied: true };
  return { line: out.replace(/^[a-z]/, (c) => c.toUpperCase()), stripped: true, emptied: false };
}
const NONCOMMITTAL_FALLBACK = {
  spouse_not_home: ["I'd really have to talk to him about it first.", "I'd want to run it by him before we set anything up.", "Let me talk to him first and see what he thinks."],
  vague_question: ["It depends on the day, honestly.", "It varies, honestly. My schedule's all over the place.", "Hard to say, it changes week to week."],
  default: ["I'm not sure yet, honestly.", "I'd have to think about that.", "I don't know yet, honestly."],
};
// First fallback that isn't a near-repeat of one of her earlier lines (live: the same fallback twice in a row).
function pickFallback(list, priorLines) {
  for (const f of list) if (!priorLines.some((p) => jaccardSimilarity(f, p) >= 0.5)) return f;
  return list[list.length - 1];
}
// Live 2026-12-19: she asked the rep's own question back, word for word, mid-line ("...Are you usually around this
// time of day or did I just get lucky?"). stripEchoedRepQuestion only handles an echo at the very start.
function stripMidlineEchoedQuestion(line, lastRepLine) {
  if (!lastRepLine) return line;
  const sentences = String(line).match(/[^.?!]+[.?!]*/g) || [line];
  if (sentences.length < 2) return line;
  const repParts = String(lastRepLine).split(/[.?!\u2014]+/).filter((x) => x.trim().split(/\s+/).length >= 4);
  const kept = sentences.filter((sen) => !(/\?\s*$/.test(sen) && sen.trim().split(/\s+/).length >= 5
    && repParts.some((rp) => jaccardSimilarity(sen, rp) >= 0.7)));
  if (kept.length === sentences.length || !kept.length) return line;
  console.log('[reply] stripped the rep\'s own question echoed back mid-line');
  return kept.map((x) => x.trim()).join(' ');
}

// Curveball rounds (Martin, 2026-12-19): once the rep pencils it in with an easy way to move it, she accepts
// without restating the spouse condition. Live check found her restating it with a hedge in 1 of 2 rounds.
const PENCIL_IN_RE = /\b(pencil|tentative(?:ly)?|move it|reschedule|change it|if (?:that|it) doesn'?t work|easy to (?:move|change)|both (?:of you )?(?:are |will be )?home|when (?:he|she|they)(?:'s| is| are)? home)\b/i;

// Parses the model's required three-line format, applies fixes 1-4 to LINE (and fix 4 to STATUS),
// and reconstructs the same format. Fails open -- any unexpected shape returns the original text
// completely unchanged rather than risk corrupting a reply the parsing didn't actually understand.
function postProcessReply(rawText, state) {
  try {
    // Parse from the LAST "LINE:" block if the model emitted more than one (a leaked self-correction
    // can include a whole first attempt, STATUS/MOOD and all, before the real final answer). Falls
    // back to the whole text if the last block doesn't parse on its own.
    const lastLineIdx = rawText.search(/LINE:(?![\s\S]*LINE:)/i);
    const parseFrom = (src) => ({
      lineMatch: /LINE:\s*([\s\S]*?)\n\s*STATUS:/i.exec(src),
      statusMatch: /STATUS:\s*(HOLDING|SOFTENING|RESOLVED|CLOSED)/i.exec(src),
      moodMatch: /MOOD:\s*(\d)/i.exec(src),
    });
    let parsedParts = lastLineIdx > 0 ? parseFrom(rawText.slice(lastLineIdx)) : null;
    if (!parsedParts || !parsedParts.lineMatch || !parsedParts.statusMatch || !parsedParts.moodMatch) parsedParts = parseFrom(rawText);
    const { lineMatch, statusMatch, moodMatch } = parsedParts;
    if (!lineMatch || !statusMatch || !moodMatch) return rawText; // unexpected shape -- don't touch it

    let line = lineMatch[1].trim();
    // Found live 2026-12-19: with thinking off, the model occasionally "corrects itself out loud"
    // inside LINE -- e.g. "...if that's when you can come by. Wait, I need to fix that. I shouldn't
    // originate a day... LINE: Tuesday afternoon could work for me." Everything before the last
    // inner "LINE:" is leaked reasoning the player must never see; the text after it is the model's
    // own corrected final answer.
    const innerMarker = line.search(/LINE:\s*(?![\s\S]*LINE:)/i);
    if (innerMarker !== -1) {
      line = line.slice(innerMarker).replace(/^LINE:\s*/i, '').trim();
      console.log('[reply] stripped leaked reasoning before an inner LINE: marker');
    }
    // A spoken line never has a paragraph break. Live 2026-12-19: "...Rock River, well...\n\nWait, I already asked that.
    // Let me be direct: you've named your company..." -- everything after the break was the model talking to itself.
    if (/\n\s*\n/.test(line)) {
      const firstPara = line.split(/\n\s*\n/)[0].trim();
      if (firstPara.split(/\s+/).length >= 2) { line = firstPara; console.log('[reply] stripped self-talk after a paragraph break'); }
    }
    let status = statusMatch[1].toUpperCase();
    let mood = moodMatch[1];

    const transcript = Array.isArray(state.transcript) ? state.transcript : [];
    const priorHomeowner = transcript.filter((m) => m && m.speaker === 'homeowner' && typeof m.text === 'string');
    const prevHomeownerLine = priorHomeowner.length ? priorHomeowner[priorHomeowner.length - 1].text : '';

    line = stripHuhFiller(line);
    line = stripTrailingThough(line);
    // Lead-in strip runs BEFORE the opener strip: removing a repeated lead-in can expose a new leading
    // "Okay," that the opener rule then needs to catch (caught in local testing before ship).
    line = stripSelfCorrection(line);
    const lastRepMsg = transcript.slice().reverse().find((m) => m && m.speaker === 'rep' && typeof m.text === 'string');
    line = stripEchoedRepQuestion(line, lastRepMsg ? lastRepMsg.text : '');
    line = stripMidlineEchoedQuestion(line, lastRepMsg ? lastRepMsg.text : '');
    line = stripRepeatedLeadIn(line, priorHomeowner.map((m) => m.text));
    line = stripOkayOpener(line, prevHomeownerLine);

    const repTextLower = transcript.filter((m) => m && m.speaker === 'rep' && typeof m.text === 'string')
      .map((m) => m.text.toLowerCase()).join(' ');
    // See groundTradeCategoryWords for why houseScopingFacts is deliberately NOT included here.
    const groundedFactsLower = transcript
      .filter((m) => m && m.speaker === 'homeowner' && typeof m.text === 'string')
      .map((m) => m.text.toLowerCase());
    if (typeof state.plantedFact === 'string') groundedFactsLower.push(state.plantedFact.toLowerCase());
    // First reply of the round only. Every documented fabrication (Erin/gutters, Rock River/gutters)
    // was her very first reply, and later in a round the persona rules explicitly allow her to name a
    // bucket when the rep asks a general question ("what's the next project on your list?" ->
    // "probably the gutters") -- swapping that would break a legitimate answer (found by the QA scanner
    // against real logged rounds, 2026-12-19). Later-turn trade words are flagged by the scanner for
    // manual review instead.
    if (priorHomeowner.length <= 1) {
      line = groundTradeCategoryWords(line, repTextLower, groundedFactsLower);
    }

    // Volunteered time (see shouldStripVolunteeredTime). Status may only move DOWN here: a line that loses its
    // time can't be RESOLVED; a line replaced by the non-committal fallback is HOLDING.
    const vtWhy = shouldStripVolunteeredTime(state.objectionKey, transcript);
    if (vtWhy) {
      const vt = stripVolunteeredTime(line);
      if (vt.stripped) {
        if (vt.emptied) {
          line = pickFallback(NONCOMMITTAL_FALLBACK[state.objectionKey] || NONCOMMITTAL_FALLBACK[vtWhy] || NONCOMMITTAL_FALLBACK.default, priorHomeowner.map((m) => m.text));
          status = (status === 'CLOSED') ? status : 'HOLDING';
        } else {
          line = vt.line;
          if (status === 'RESOLVED') status = 'SOFTENING';
        }
        console.log('[reply] stripped a volunteered day/time (rep had not proposed one)');
      }
    }

    // Spouse condition only in the ~1-in-4 rounds that rolled it (see spouseCurveballRound).
    const repMentionedSpouse = /\b(husband|wife|spouse|partner|both of you|you two)\b/i.test(repTextLower);
    const curveball = spouseCurveballRound(state.objectionKey, transcript);
    if (!SPOUSE_EXEMPT_KEYS.includes(state.objectionKey) && !repMentionedSpouse && !curveball) {
      line = stripInventedSpouseCondition(line);
    } else if (curveball && lastRepMsg && PENCIL_IN_RE.test(lastRepMsg.text)
      && priorHomeowner.slice(1).some((m) => SPOUSE_WORD_RE.test(m.text))) {
      const before = line;
      line = stripInventedSpouseCondition(line);
      if (line !== before) console.log('[reply] curveball: stripped a restated spouse condition after the pencil-in');
    }

    const lb = maybeBreakStuckLoop(state.objectionKey, line, status, transcript);
    if (lb.status === 'RESOLVED' && status !== 'RESOLVED') mood = String(Math.min(Number(mood) || 2, 2));
    status = lb.status;
    line = lb.line;

    return 'LINE: ' + line + '\nSTATUS: ' + status + '\nMOOD: ' + mood;
  } catch (err) {
    console.error('[reply] postProcessReply failed, returning raw text unchanged:', err && err.stack ? err.stack : err);
    return rawText;
  }
}

// Basic hygiene on client-supplied round state before it's woven into a prompt -- this endpoint is
// reachable by any logged-in account, not just through the normal UI flow, so it should degrade to a
// clear 400 on garbage input rather than let something huge or malformed reach the prompt builders
// (and from there, a paid Anthropic call) unchecked. This is capacity/sanity hygiene, not a security
// boundary -- MAX_REP_TURNS (7) in the client keeps a real round's transcript well under these caps.
const ROUND_STATE_MAX_TRANSCRIPT_LINES = 60;
const ROUND_STATE_MAX_TEXT_CHARS = 4000;
function sanitizeRoundState(state) {
  const clean = Object.assign({}, state);
  if (!Array.isArray(clean.transcript)) clean.transcript = [];
  clean.transcript = clean.transcript
    .filter((m) => m && (m.speaker === 'rep' || m.speaker === 'homeowner') && typeof m.text === 'string')
    .slice(0, ROUND_STATE_MAX_TRANSCRIPT_LINES)
    .map((m) => ({ speaker: m.speaker, text: m.text.slice(0, ROUND_STATE_MAX_TEXT_CHARS) }));
  if (typeof clean.plantedFact === 'string') clean.plantedFact = clean.plantedFact.slice(0, ROUND_STATE_MAX_TEXT_CHARS);
  if (typeof clean.repName === 'string') clean.repName = clean.repName.slice(0, 100);
  if (typeof clean.extraInstructions === 'string') clean.extraInstructions = clean.extraInstructions.slice(0, ROUND_STATE_MAX_TEXT_CHARS);
  return clean;
}

function buildPromptFromState(state) {
  if (!state || typeof state !== 'object') throw new Error('missing state');
  if (typeof state.objectionKey !== 'string' || !Object.prototype.hasOwnProperty.call(OBJECTIONS, state.objectionKey)) {
    throw new Error('missing or unknown objectionKey');
  }
  const clean = sanitizeRoundState(state);
  if (clean.kind === 'grade') return buildGradePromptServer(clean);
  return buildReplyPromptServer(clean);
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

  // 2026-12-17, per Martin: the client used to build the ENTIRE prompt (persona, rules, grading
  // rubric -- the whole game) itself and just hand it to this endpoint as a plain string -- which
  // meant that whole engine was sitting in plain, unobfuscated client-side JS, fully readable via
  // View Source or DevTools on the live site, and every single prompt was visible in the Network
  // tab's request body too. The client now sends structured round STATE instead (see
  // buildReplyPrompt/buildGradePrompt in public/index.html), and this endpoint builds the actual
  // prompt text here, server-side only, via buildPromptFromState() -- it's never shipped to the
  // browser and never appears in any request or response body a client could inspect. The plain
  // `prompt` string field still works unchanged for the many small, generic classifier prompts
  // elsewhere in the client (garbled-speech check, repeat/re-raise/fabrication checks, etc.) that
  // never touch OBJECTIONS/persona content in the first place -- only the state path is new.
  let prompt;
  if (parsed && parsed.state && typeof parsed.state === 'object') {
    try {
      prompt = buildPromptFromState(parsed.state);
    } catch (buildErr) {
      console.error('[reply] failed building prompt from state:', buildErr && buildErr.stack ? buildErr.stack : buildErr);
      return sendJson(res, 400, { error: 'Invalid round state' });
    }
  } else {
    prompt = parsed && parsed.prompt;
  }
  if (!prompt || typeof prompt !== 'string') {
    return sendJson(res, 400, { error: 'Missing "prompt" or "state" in request body' });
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
  // Added 2026-12-17: the insurance-claim-pitch rule above (react skeptically to "you'd only owe
  // your deductible if approved" type pitches) needs the model to actually reason about what the
  // rep said, not just scan for a literal banned word like the huh/though rules do -- live testing
  // with thinking off found it fired 0 times out of 4 varied live tries, the same failure mode that
  // hit the price/capitulation/rudeness rules before those got thinking turned back on (see the big
  // comment block above on DEFAULT_THINKING_EFFORT). Rather than reopen that latency tradeoff for
  // every round -- Martin deliberately chose speed there -- only pay for thinking on the rare turn
  // where the rep's own line actually touches this topic: a cheap keyword scan of the rep's latest
  // line, and only then bump thinking on for that one call. Gated on parsed.state (the structured
  // per-turn reply path) rather than a bare parsed.prompt so this never touches the many small
  // classifier calls (garbled-speech check, etc.) that send {wantsThinking:false} and never carry a
  // state/transcript at all; the explicit wantsThinking===false check above still wins if some future
  // caller sends both.
  const CLAIM_PITCH_KEYWORDS = /\b(deductible|insuran(ce|ure[rd])|insurer|claim(s|ed|ing)?|adjuster|adjust(ed|ing)?|policy)\b/i;
  if (thinkingEffort === 'disabled' && parsed && parsed.wantsThinking !== false
      && parsed.state && typeof parsed.state === 'object' && Array.isArray(parsed.state.transcript)) {
    const repLines = parsed.state.transcript.filter(m => m && m.speaker === 'rep' && typeof m.text === 'string');
    const lastRepLine = repLines.length ? repLines[repLines.length - 1].text : '';
    if (CLAIM_PITCH_KEYWORDS.test(lastRepLine)) {
      // 'low' was tried first and measured live: only 2/5 hits on a repeated identical test case
      // (the "spouse_not_home" + claim/deductible pitch scenario), vs 5/5 for 'medium' in the same
      // A/B. 'low' simply isn't reliable enough for a rule this is meant to be dependable, so this
      // uses 'medium' even though it's slower (~4-6s here vs ~1-3s for 'low') -- that cost only hits
      // the rare turn where the rep actually brings up insurance/deductible/claim language, not every
      // round, so it doesn't reopen the blanket speed tradeoff Martin made for the default path above.
      thinkingEffort = 'medium';
      console.log('[reply] claim-pitch keyword match, bumping thinking to "medium" for this call only');
    }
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
    let text = await callAnthropic(prompt, maxTokens, '[reply]', { model: modelOverride, thinkingEffort });
    const rawModelText = text;
    // Only the real per-round reply (built from structured state, not a grade writeup and not one of
    // the small plain-{prompt} classifier calls) goes through postProcessReply -- see the big comment
    // block above it for why this exists and what it does/doesn't touch.
    if (parsed && parsed.state && typeof parsed.state === 'object' && parsed.state.kind !== 'grade') {
      text = postProcessReply(text, parsed.state);
    }
    const payload = { text };
    // QA-only (2026-12-19): with the admin token AND debugRaw:true, also return the model's text from
    // before postProcessReply, so the QA harness can tell a model problem from a post-processing bug.
    // Never sent to players (they have no admin token); zero latency cost (already in memory).
    if (parsed && parsed.debugRaw === true && isAuthorizedAdmin(req)) payload.rawModelText = rawModelText;
    sendJson(res, 200, payload);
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
  const clientDiag = typeof parsed.clientDiag === 'string' ? parsed.clientDiag.slice(0, 1000) : null;

  // Added 2026-12-16: every round is logged whether or not the rep happens to be logged in (the
  // route itself has never required auth), so this can't assume a session exists -- sessionUser is
  // simply null for a logged-out round, same as before this column existed. This is the one place
  // a practice round's identity actually gets tied to a real account instead of only device_id.
  const sessionUser = await getSessionUser(req);
  const userId = sessionUser ? sessionUser.id : null;

  try {
    await pool.query(
      `INSERT INTO conversation_logs
        (round_id, device_id, user_id, objection_key, objection_name, voice, outcome, rep_turns, transcript, grade_color, grade_text, app_version, client_diag, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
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
         client_diag = COALESCE(EXCLUDED.client_diag, conversation_logs.client_diag),
         updated_at = now()`,
      [roundId, deviceId, userId, objectionKey, objectionName, voice, outcome, repTurns, transcript, gradeColor, gradeText, appVersion, clientDiag]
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

// ---- Natural voices: ElevenLabs text-to-speech proxy (added 2026-12-19, Martin: "yes" to ElevenLabs Flash) ------
// The app used to speak with the phone's built-in voice, which varies by device (and gave Frank, the only male persona,
// a female voice on Martin's phone). GET /api/tts?v=<persona>&t=<text> streams an MP3 of the homeowner's line from
// ElevenLabs so it plays the same natural voice everywhere. Off until ELEVENLABS_API_KEY is set in Render; the client
// asks /api/tts/status first and silently keeps using the phone voice when this is off or fails. Logged-in users only,
// per-user rate limit, text length cap, and an in-memory cache so repeated lines (every objection's fixed opener) are
// generated once. Model per ElevenLabs' docs (Dec 2026): eleven_flash_v2_5, their lowest-latency model ($0.04/1K chars).
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || '';
const ELEVENLABS_BASE_URL = (process.env.ELEVENLABS_BASE_URL || 'https://api.elevenlabs.io').replace(/\/+$/, '');
const ELEVENLABS_MODEL = process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5';
const ELEVENLABS_OUTPUT = process.env.ELEVENLABS_OUTPUT || 'mp3_22050_32'; // small + fast for phones
// Default voices from ElevenLabs' default library (George is the voice in their own API docs example). Any of these
// can be swapped without a deploy via ELEVENLABS_VOICE_ROUNDED / _GLASSY / _AIRY / _BUTTERY in Render. The admin
// endpoint /api/admin/tts-voices lists what the account actually has.
const TTS_VOICES = {
  rounded: process.env.ELEVENLABS_VOICE_ROUNDED || 'XrExE9yKIg1WjnnlVkGX', // Linda -- warm, mature female (Matilda)
  glassy:  process.env.ELEVENLABS_VOICE_GLASSY  || 'cgSgspJ2msm6clMCkdW9', // Diane -- expressive female (Jessica)
  airy:    process.env.ELEVENLABS_VOICE_AIRY    || 'FGY2WhTYpPnrIDTdsKH5', // Karen -- brighter female (Laura)
  buttery: process.env.ELEVENLABS_VOICE_BUTTERY || 'pqHfZKP75CvOlQylNhV4', // Frank -- older male (Bill)
};
const TTS_MAX_CHARS = 600;
const TTS_RATE_PER_MINUTE = 30;   // a round is ~8 homeowner lines; this only stops scripted abuse
const TTS_RATE_PER_HOUR = 400;
const TTS_CACHE_MAX_ENTRIES = 300;
const TTS_CACHE_MAX_TEXT = 300;   // only cache short/repeated lines (openers); long replies are one-offs
const ttsCache = new Map();       // key -> Buffer (insertion-ordered; oldest evicted first)
const ttsUsage = { day: new Date().toISOString().slice(0, 10), chars: 0, requests: 0, cacheHits: 0, errors: 0 };
function ttsCountUsage(field, n) {
  const today = new Date().toISOString().slice(0, 10);
  if (ttsUsage.day !== today) { console.log('[tts] usage for ' + ttsUsage.day + ': ' + JSON.stringify(ttsUsage)); Object.assign(ttsUsage, { day: today, chars: 0, requests: 0, cacheHits: 0, errors: 0 }); }
  ttsUsage[field] += n;
}

function handleTtsStatus(req, res) {
  sendJson(res, 200, { enabled: !!ELEVENLABS_API_KEY, model: ELEVENLABS_API_KEY ? ELEVENLABS_MODEL : null });
}

async function handleTts(req, res) {
  if (!ELEVENLABS_API_KEY) return sendJson(res, 503, { error: 'tts not configured' });
  const user = await getSessionUser(req);
  if (!user) return sendJson(res, 401, { error: 'login required' });
  const wait = checkRateLimit('u' + user.id, 'tts', TTS_RATE_PER_MINUTE, TTS_RATE_PER_HOUR);
  if (wait !== null) { res.setHeader('Retry-After', String(wait)); return sendJson(res, 429, { error: 'rate limited' }); }
  const url = new URL(req.url, 'http://localhost');
  const persona = url.searchParams.get('v') || '';
  const text = String(url.searchParams.get('t') || '').replace(/\s+/g, ' ').trim();
  const voiceId = TTS_VOICES[persona];
  if (!voiceId) return sendJson(res, 400, { error: 'unknown voice' });
  if (!text) return sendJson(res, 400, { error: 'missing text' });
  if (text.length > TTS_MAX_CHARS) return sendJson(res, 413, { error: 'text too long' });

  const cacheKey = voiceId + '|' + ELEVENLABS_MODEL + '|' + ELEVENLABS_OUTPUT + '|' + text;
  const cached = ttsCache.get(cacheKey);
  if (cached) {
    ttsCountUsage('cacheHits', 1);
    ttsCache.delete(cacheKey); ttsCache.set(cacheKey, cached); // refresh recency
    res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Content-Length': cached.length, 'Cache-Control': 'no-store', 'X-TTS-Cache': 'hit' });
    return res.end(cached);
  }

  const controller = new AbortController();
  const firstByteTimer = setTimeout(() => controller.abort(), 8000);
  let upstream;
  try {
    upstream = await fetch(ELEVENLABS_BASE_URL + '/v1/text-to-speech/' + encodeURIComponent(voiceId) + '/stream?output_format=' + encodeURIComponent(ELEVENLABS_OUTPUT), {
      method: 'POST',
      headers: { 'xi-api-key': ELEVENLABS_API_KEY, 'Content-Type': 'application/json', 'Accept': 'audio/mpeg' },
      body: JSON.stringify({ text, model_id: ELEVENLABS_MODEL }),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(firstByteTimer);
    ttsCountUsage('errors', 1);
    console.error('[tts] upstream request failed:', err && err.message ? err.message : err);
    return sendJson(res, 502, { error: 'tts upstream failed' });
  }
  if (!upstream.ok || !upstream.body) {
    clearTimeout(firstByteTimer);
    ttsCountUsage('errors', 1);
    let detail = '';
    try { detail = (await upstream.text()).slice(0, 300); } catch (e) {}
    console.error('[tts] upstream HTTP ' + upstream.status + ' for voice ' + persona + ': ' + detail);
    return sendJson(res, 502, { error: 'tts upstream error', status: upstream.status });
  }
  ttsCountUsage('requests', 1);
  ttsCountUsage('chars', text.length);
  res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'X-TTS-Cache': 'miss' });
  const chunks = [];
  let gotFirst = false, clientGone = false;
  req.on('close', () => { if (!res.writableEnded) { clientGone = true; try { controller.abort(); } catch (e) {} } });
  try {
    for await (const chunk of upstream.body) {
      if (!gotFirst) { gotFirst = true; clearTimeout(firstByteTimer); }
      const buf = Buffer.from(chunk);
      if (text.length <= TTS_CACHE_MAX_TEXT) chunks.push(buf);
      if (!res.write(buf)) await new Promise((r) => res.once('drain', r));
    }
    res.end();
    if (text.length <= TTS_CACHE_MAX_TEXT && chunks.length) {
      ttsCache.set(cacheKey, Buffer.concat(chunks));
      while (ttsCache.size > TTS_CACHE_MAX_ENTRIES) ttsCache.delete(ttsCache.keys().next().value);
    }
  } catch (err) {
    clearTimeout(firstByteTimer);
    if (!clientGone) { ttsCountUsage('errors', 1); console.error('[tts] stream interrupted:', err && err.message ? err.message : err); }
    try { res.end(); } catch (e) {}
  }
}

// Admin-only: list the voices the ElevenLabs account can use (to pick/tune persona voices without guessing ids).
async function handleTtsVoices(req, res) {
  if (!isAuthorizedAdmin(req)) { res.writeHead(404); return res.end('Not found'); }
  if (!ELEVENLABS_API_KEY) return sendJson(res, 200, { enabled: false });
  try {
    const r = await fetch(ELEVENLABS_BASE_URL + '/v1/voices', { headers: { 'xi-api-key': ELEVENLABS_API_KEY } });
    const body = await r.json().catch(() => ({}));
    const voices = Array.isArray(body.voices) ? body.voices.map((v) => ({ id: v.voice_id, name: v.name, category: v.category, labels: v.labels })) : body;
    sendJson(res, r.ok ? 200 : 502, { enabled: true, status: r.status, configured: TTS_VOICES, usageToday: ttsUsage, voices });
  } catch (err) {
    sendJson(res, 502, { error: String(err && err.message || err) });
  }
}

const server = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/api/reply') {
    return handleReply(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/tts/status') {
    return handleTtsStatus(req, res);
  }
  if (req.method === 'GET' && req.url.startsWith('/api/tts?')) {
    return handleTts(req, res);
  }
  if (req.method === 'GET' && req.url === '/api/admin/tts-voices') {
    return handleTtsVoices(req, res);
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
