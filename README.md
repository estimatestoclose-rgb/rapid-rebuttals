# Rapid Rebuttals

Standalone web version of the canvassing objection-handling drill. No framework,
no build step, zero npm dependencies -- just Node's built-in `http` module on
the backend and a single self-contained HTML/CSS/JS file on the frontend.

## What it is

- `server.js` -- a tiny server with two jobs: (1) serve the static frontend in
  `public/`, and (2) proxy `POST /api/reply` to Anthropic's API so your API key
  never reaches the browser. That's it. No Express, no other packages --
  `npm install` isn't needed to run this at all.
- `public/index.html` -- the entire app: game logic, grading rules, the 8
  objection scenarios, text-to-speech and speech-to-text. Voice uses the
  browser's own built-in speech engine (Web Speech API), so it's free -- no
  ElevenLabs or other paid voice service required. It works in Chrome/Edge;
  Firefox doesn't support speech recognition, so dictation won't work there
  (typing still will).

## Running it locally

1. Copy `.env.example` to `.env` and fill in your Anthropic API key
   (get one at console.anthropic.com -> API Keys), or just export it directly:
   ```
   export ANTHROPIC_API_KEY=sk-ant-...
   ```
2. Start it:
   ```
   node server.js
   ```
3. Open http://localhost:3000

## Deploying it

Any host that can run `node server.js` and let you set an environment
variable works (Render, Railway, Fly.io, a basic VPS, etc.). Steps are the
same everywhere:

1. Push this folder to the host.
2. Set `ANTHROPIC_API_KEY` as an environment variable on that host (never
   commit it to a repo).
3. Point your domain's DNS at the host once you've bought it.

## Cost to run

- AI replies: using Haiku (the default model, set in `server.js`), each
  homeowner reply costs roughly $0.0003 -- a few hundred reps a day is pennies.
- Voice: $0, since it uses the browser's built-in speech engine instead of a
  paid TTS/STT service.
- Hosting: most of the hosts above have a free or near-free tier for a
  low-traffic app like this.

## What's left before this can go live

- An Anthropic API key with billing set up (console.anthropic.com).
- A hosting account (pick one of the hosts above).
- The domain, if you want `rapidrebuttals.com` or similar -- check
  availability yourself at Namecheap/Porkbun/GoDaddy and buy it there.
