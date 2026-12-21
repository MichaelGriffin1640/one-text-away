'use strict';
// HTTP server: Linq webhook receiver + landing page + score reports.
// No framework, no dependencies — Node >= 20 built-ins only.
//
// Webhook contract (Linq docs): verify the Standard Webhooks signature,
// return 200 fast, process asynchronously, deduplicate on event_id
// (at-least-once delivery, 1h retry window).

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const config = require('./config');
const { SessionStore } = require('./store');
const { InterviewBot } = require('./bot');
const { LinqClient, parseInboundEvent, verifyWebhook } = require('./linq');

function landingPage() {
  const number = process.env.LINQ_NUMBER || '';
  const cta = number
    ? `<p class="cta">Text <strong>${number}</strong> to start — iMessage, RCS, or SMS.</p>`
    : `<p class="cta">The interview line is being set up — check back shortly.</p>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>One Text Away — mock interviews by text</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:640px;margin:4rem auto;padding:0 1rem;line-height:1.6;color:#1a1a1a}
h1{font-size:2.2rem;margin-bottom:.2rem}.sub{color:#555}.cta{background:#f2f7ff;border:1px solid #d6e4ff;border-radius:12px;padding:1rem 1.2rem}
ol li{margin:.4rem 0}footer{margin-top:3rem;color:#888;font-size:.9rem}</style></head>
<body>
<h1>One Text Away 🎯</h1>
<p class="sub">A mock interview that lives in your messages. No app, no signup, no scheduling — just text.</p>
${cta}
<ol>
<li>Tell it the role (and practice vs screening, English or 中文).</li>
<li>Answer 5 questions like a real chat. Short answers get a follow-up.</li>
<li>Get a scorecard in the thread, plus a full report link.</li>
</ol>
<p>Built on the Linq Partner API for Merry Shipmas · Online. Interview state machine and rubric ported from an earlier Twilio voice-interviewer skeleton.</p>
<p><a href="/demo">Try the web preview</a> while the text line is being set up.</p>
<footer>Reply STOP anytime to opt out.</footer>
</body></html>`;
}


function demoPage() {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>One Text Away — web preview</title>
<style>
body{font-family:-apple-system,system-ui,sans-serif;margin:0;background:#f5f5f7;color:#1a1a1a}
main{max-width:680px;margin:0 auto;padding:1.2rem 1rem 7rem}
h1{font-size:1.6rem;margin:.4rem 0}.sub{color:#666;margin:0 0 1rem}
#log{display:flex;flex-direction:column;gap:.55rem}
.bubble{max-width:82%;padding:.65rem .85rem;border-radius:18px;white-space:pre-wrap;line-height:1.45}
.bot{align-self:flex-start;background:#e9e9eb;border-bottom-left-radius:5px}
.me{align-self:flex-end;background:#0a84ff;color:#fff;border-bottom-right-radius:5px}
form{position:fixed;left:50%;transform:translateX(-50%);bottom:0;width:min(680px,100%);box-sizing:border-box;display:flex;gap:.5rem;padding:.8rem 1rem;background:rgba(245,245,247,.94)}
input{flex:1;font-size:1rem;padding:.75rem 1rem;border:1px solid #ccc;border-radius:999px}
button{font-size:1rem;padding:.75rem 1.1rem;border:0;border-radius:999px;background:#0a84ff;color:#fff}
.note{font-size:.85rem;color:#777}
</style></head><body><main>
<h1>One Text Away 🎯</h1>
<p class="sub">Web preview of the message interviewer — the real thing lives in iMessage/RCS/SMS via Linq. Try: “practice, Backend Engineer, English” or「练习，后端工程师，中文」</p>
<div id="log"></div>
<p class="note">Preview sessions are anonymous and stored only to run the interview. Type “restart” /「重新开始」to start over.</p>
</main>
<form id="f"><input id="t" autocomplete="off" maxlength="2000" placeholder="Message…"><button>Send</button></form>
<script>
const log=document.getElementById('log'), form=document.getElementById('f'), input=document.getElementById('t');
let sid=localStorage.getItem('ota-session');
if(!sid){sid=crypto.randomUUID();localStorage.setItem('ota-session',sid);}
function add(text,who){const d=document.createElement('div');d.className='bubble '+who;d.textContent=text;log.appendChild(d);window.scrollTo(0,document.body.scrollHeight);}
add('Hi! Tell me in one message: practice or screening, which role, English or 中文?','bot');
form.addEventListener('submit',async e=>{
  e.preventDefault();const text=input.value.trim();if(!text)return;
  input.value='';add(text,'me');
  try{
    const r=await fetch('/api/chat',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({sessionId:sid,text})});
    const data=await r.json();
    if(!r.ok) throw new Error(data.error||r.status);
    for(const b of data.bubbles) add(b.type==='link'?b.value:b.value,'bot');
    if(!data.bubbles.length) add('(no reply — you may have opted out; type restart)','bot');
  }catch(err){add('Something went wrong: '+err.message,'bot');}
  input.focus();
});
input.focus();
</script></body></html>`;
}

function createApp(cfg = config) {
  const store = new SessionStore(cfg.dataDir);
  const bot = new InterviewBot(cfg, store);
  const linq = new LinqClient(cfg.linq, cfg.dataDir);
  const queues = new Map(); // handle -> promise chain (serial per contact)

  function enqueue(handle, job) {
    const prev = queues.get(handle) || Promise.resolve();
    const next = prev.then(job, job);
    queues.set(handle, next.catch(() => {}));
    return next;
  }

  async function deliver(handle, record, bubbles, dedupSeed) {
    for (let i = 0; i < bubbles.length; i++) {
      const bubble = bubbles[i];
      const idempotencyKey = dedupSeed
        ? crypto.createHash('sha256').update(`${dedupSeed}:${i}`).digest('hex')
        : crypto.randomUUID();
      const args = { chatId: record.chatId, to: handle, idempotencyKey };
      if (bubble.type === 'link') await linq.sendLink({ ...args, url: bubble.value });
      else await linq.sendText({ ...args, text: bubble.value });
    }
  }

  async function processEvent(payload) {
    const inbound = parseInboundEvent(payload);
    if (!inbound) return;
    await enqueue(inbound.handle, async () => {
      const bubbles = await bot.handleInbound(inbound);
      if (!bubbles.length) return;
      const record = store.get(inbound.handle) || { chatId: inbound.chatId };
      try {
        await deliver(inbound.handle, record, bubbles, inbound.eventId || inbound.messageId);
      } catch (err) {
        // Opt-out rejections (403/2024) are honored silently; anything else
        // is logged. The webhook already returned 200, so Linq won't retry
        // the inbound — a lost reply is visible here, not hidden.
        console.warn(`[server] reply delivery failed: ${err.message}`);
      }
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');

    if (req.method === 'GET' && url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          linq: linq.mock ? 'mock (no LINQ_API_KEY)' : 'live',
          webhookSignature: cfg.linq.webhookSecret ? 'required' : 'not configured',
          llm: cfg.llm.provider,
        })
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(landingPage());
      return;
    }


    if (req.method === 'GET' && url.pathname === '/demo') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(demoPage());
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/chat') {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 64 * 1024) req.destroy();
        else chunks.push(chunk);
      });
      req.on('end', async () => {
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        const sessionId = String(payload.sessionId || '');
        const text = String(payload.text || '').trim();
        if (!/^[A-Za-z0-9_-]{8,80}$/.test(sessionId) || !text || text.length > 2000) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'sessionId and text (<=2000 chars) required' }));
          return;
        }
        try {
          const handle = `web:${sessionId}`;
          const bubbles = await enqueue(handle, () =>
            bot.handleInbound({
              handle,
              chatId: null,
              text,
              eventId: `web-${crypto.randomUUID()}`,
            })
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ bubbles }));
        } catch (err) {
          console.warn(`[server] web chat failed: ${err.message}`);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'chat failed' }));
        }
      });
      return;
    }

    const reportMatch = /^\/reports\/([A-Za-z0-9_-]+)$/.exec(url.pathname);
    if (req.method === 'GET' && reportMatch) {
      const file = path.join(cfg.dataDir, 'reports', `${reportMatch[1]}.html`);
      fs.readFile(file, (err, data) => {
        if (err) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Report not found.');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
      });
      return;
    }

    if (req.method === 'POST' && (url.pathname === '/webhook' || url.pathname === '/webhooks/linq')) {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) req.destroy();
        else chunks.push(chunk);
      });
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        if (cfg.linq.webhookSecret) {
          if (!verifyWebhook(cfg.linq.webhookSecret, rawBody, req.headers)) {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'invalid signature' }));
            return;
          }
        } else if (cfg.nodeEnv === 'production') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'LINQ_WEBHOOK_SECRET not configured' }));
          return;
        }
        let payload;
        try {
          payload = JSON.parse(rawBody);
        } catch {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'invalid JSON' }));
          return;
        }
        // Ack fast; process async (Linq retries on slow/failed responses).
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ received: true }));
        processEvent(payload).catch((err) =>
          console.warn(`[server] webhook processing failed: ${err.message}`)
        );
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found.');
  });

  const sweeper = setInterval(() => {
    bot
      .sweepTimeouts(Date.now(), (handle, record, bubbles) => deliver(handle, record, bubbles))
      .catch((err) => console.warn(`[server] timeout sweep failed: ${err.message}`));
  }, 60 * 1000);
  sweeper.unref();

  return { server, bot, store, linq, processEvent };
}

if (require.main === module) {
  const { server, linq } = createApp(config);
  server.listen(config.port, config.host, () => {
    console.log(`One Text Away listening on http://${config.host}:${config.port}`);
    console.log(
      linq.mock
        ? 'Linq: MOCK mode (no LINQ_API_KEY) — outbound goes to data/outbox.jsonl'
        : 'Linq: live mode'
    );
    if (!config.linq.webhookSecret) {
      console.warn(
        config.nodeEnv === 'production'
          ? 'WARNING: LINQ_WEBHOOK_SECRET unset — /webhook will refuse deliveries in production.'
          : 'Note: LINQ_WEBHOOK_SECRET unset — webhook signatures not verified (local only).'
      );
    }
  });
}

module.exports = { createApp };
