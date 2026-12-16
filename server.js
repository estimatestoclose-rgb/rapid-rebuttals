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
const rateLimitState = new Map(); // ip -> {minuteCount, minuteStart, hourCount, hourStart}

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
function checkRateLimit(ip) {
  const now = Date.now();
  let entry = rateLimitState.get(ip);
  if (!entry) {
    entry = { minuteCount: 0, minuteStart: now, hourCount: 0, hourStart: now };
    rateLimitState.set(ip, entry);
  }
  if (now - entry.minuteStart >= 60 * 1000) { entry.minuteStart = now; entry.minuteCount = 0; }
  if (now - entry.hourStart >= 60 * 60 * 1000) { entry.hourStart = now; entry.hourCount = 0; }

  if (entry.minuteCount >= RATE_LIMIT_PER_MINUTE) {
    return Math.ceil((entry.minuteStart + 60 * 1000 - now) / 1000);
  }
  if (entry.hourCount >= RATE_LIMIT_PER_HOUR) {
    return Math.ceil((entry.hourStart + 60 * 60 * 1000 - now) / 1000);
  }
  entry.minuteCount++; entry.hourCount++;
  return null;
}

// Without this, rateLimitState grows forever as new IPs show up over the life of the process.
// Anything that hasn't made a request in 2+ hours is done being tracked -- sweep every 30 minutes.
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitState) {
    if (now - entry.hourStart >= 2 * 60 * 60 * 1000) { rateLimitState.delete(ip); }
  }
}, 30 * 60 * 1000).unref();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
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
  const retryAfterSeconds = checkRateLimit(ip);
  if (retryAfterSeconds !== null) {
    console.warn('[reply] rate limit hit for ' + ip + ', retry after ' + retryAfterSeconds + 's');
    res.setHeader('Retry-After', String(retryAfterSeconds));
    return sendJson(res, 429, { error: 'Too many requests -- please slow down and try again in a few seconds.' });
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

  console.log('[reply] incoming prompt, ' + prompt.length + ' chars, max_tokens=' + maxTokens);

  try {
    const upstream = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        // Haiku 5.5 does invisible "thinking" by default, and those tokens count
        // against max_tokens -- on a long prompt (this app's prompts grow every
        // turn as the transcript builds up) it can burn the whole budget thinking
        // and never produce the actual reply. This app needs short roleplay
        // lines, not multi-step reasoning, so thinking is switched off entirely.
        thinking: { type: 'disabled' },
        messages: [{ role: 'user', content: prompt }]
      })
    });

    if (!upstream.ok) {
      const errBody = await upstream.text();
      console.error('[reply] Anthropic API error', upstream.status, errBody);
      return sendJson(res, 502, { error: 'Upstream API error (status ' + upstream.status + ')' });
    }

    const data = await upstream.json();
    // Don't assume the first content block is text -- a model can return other
    // block types (e.g. thinking) ahead of the actual reply. Find the first
    // text block instead of blindly indexing [0].
    const blocks = Array.isArray(data.content) ? data.content : [];
    const textBlock = blocks.find((b) => b && b.type === 'text' && typeof b.text === 'string');
    const text = textBlock ? textBlock.text : '';

    if (!text) {
      console.warn('[reply] no text block in Anthropic response. stop_reason=' + data.stop_reason + ' blocks=' + JSON.stringify(blocks).slice(0, 500));
    } else {
      console.log('[reply] ok, ' + text.length + ' chars: ' + text.slice(0, 120).replace(/\n/g, ' \\n '));
    }

    sendJson(res, 200, { text });
  } catch (err) {
    console.error('[reply] proxy failed:', err && err.stack ? err.stack : err);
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
      return sendJson(res, 200, {
        ok: true,
        totalsByOutcome: totals.rows,
        totalsByGrade: grades.rows,
        byObjection: byObjection.rows,
        distinctDevices: devices.rows[0] ? devices.rows[0].n : 0
      });
    }

    // Default: raw rows, most recent first, with simple optional filters -- capped hard at 500 per
    // call so this can never be used to pull the whole table in one shot by accident.
    const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit')) || 50));
    const outcome = url.searchParams.get('outcome');
    const objectionKey = url.searchParams.get('objectionKey');
    const gradeColor = url.searchParams.get('gradeColor');
    const conditions = [];
    const params = [];
    if (outcome) { params.push(outcome); conditions.push('outcome = $' + params.length); }
    if (objectionKey) { params.push(objectionKey); conditions.push('objection_key = $' + params.length); }
    if (gradeColor) { params.push(gradeColor); conditions.push('grade_color = $' + params.length); }
    params.push(limit);
    const where = conditions.length ? ('WHERE ' + conditions.join(' AND ')) : '';
    const result = await pool.query(
      `SELECT * FROM conversation_logs ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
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

  try {
    await pool.query(
      `INSERT INTO conversation_logs
        (round_id, device_id, objection_key, objection_name, voice, outcome, rep_turns, transcript, grade_color, grade_text, app_version, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       ON CONFLICT (round_id) DO UPDATE SET
         device_id = EXCLUDED.device_id,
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
      [roundId, deviceId, objectionKey, objectionName, voice, outcome, repTurns, transcript, gradeColor, gradeText, appVersion]
    );
    sendJson(res, 200, { ok: true, stored: true });
  } catch (err) {
    console.error('[log] insert/update failed:', err && err.stack ? err.stack : err);
    // Logging failures should never surface to the rep mid-practice -- swallow it as a soft failure.
    sendJson(res, 200, { ok: true, stored: false });
  }
}

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';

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
  if (req.method === 'GET' && req.url === '/api/health') {
    return handleHealth(req, res);
  }
  if (req.method === 'POST' && req.url === '/api/log') {
    return handleLog(req, res);
  }
  if (req.method === 'GET' && req.url.startsWith('/api/log-query')) {
    return handleLogQuery(req, res);
  }
  if (req.method === 'GET') {
    return serveStatic(req, res);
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
