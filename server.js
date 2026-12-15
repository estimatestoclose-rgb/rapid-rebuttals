// Rapid Rebuttals -- minimal backend.
// The only job this server has is to keep the Anthropic API key off the client:
// the browser calls POST /api/reply with a prompt, this proxies it to Claude, and
// returns just the reply text. Everything else (game logic, grading, avatars,
// voice) runs entirely in the browser -- see public/index.html.
//
// Zero npm dependencies on purpose: this uses only Node's built-in `http`,
// `fs`, and `path` modules, plus the global `fetch` that's been built into
// Node since v18. That means `npm install` is never required to run this --
// just `node server.js` (Node >= 18). One less thing that can break on a new
// host.

const http = require('http');
const fs = require('fs');
const path = require('path');

const PUBLIC_DIR = path.join(__dirname, 'public');

const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
// Double-check this model id against https://docs.claude.com/en/docs/about-claude/models
// before relying on it long-term -- Anthropic updates model names/snapshots over time.
// Haiku is intentionally the default here: this app sends short roleplay prompts and
// Haiku is dramatically cheaper than Sonnet/Opus for that job. Bump via env var if you
// ever want higher-quality replies at a higher cost.
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-haiku-5-5';
const PORT = process.env.PORT || 3000;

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
  sendJson(res, 200, { ok: true, hasApiKey: !!ANTHROPIC_API_KEY, model: MODEL });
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
