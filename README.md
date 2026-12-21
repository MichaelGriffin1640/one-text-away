# One Text Away 🎯

A mock interview that lives in your messages. Text the number, say which
role you're preparing for, answer 5 questions like a real chat, and get a
scorecard back in the thread — plus a full report link. No app, no signup,
no scheduling.

Built for **Merry Shipmas · Online (NERDCONF)**, Linq track "ONE TEXT AWAY".

## Demo

[Watch the demo video](demo/one-text-away-demo-v3.mp4)

## How it works

```
iMessage/RCS/SMS ──▶ Linq ──message.received webhook──▶ POST /webhook
                                                          │ verify signature, ack 200
                                                          ▼
                                              per-contact queue → InterviewBot
                                              onboarding triage (purpose/role/language)
                                              → deterministic interview state machine
                                                (5 questions, ≤1 probe each)
                                              → rubric scoring → scorecard bubble
                                                + rich link card to /reports/<id>
                                                          │
                              Linq ◀── POST /v3/chats/{id}/messages (idempotency key)
```

- **State machine owns the flow, LLM owns the wording.** Greeting → asking
  → probe → closing is deterministic; the model only phrases each bubble
  (TASK-directive prompts), so behavior is predictable and the mock
  provider reproduces it exactly.
- **Onboarding in one message.** "practice, Backend Engineer, English" /
  「练习，后端工程师，中文」is parsed heuristically — no model call, works
  offline, asks one follow-up only if the role is missing.
- **Craft details:** duplicate webhook deliveries deduplicated on
  `event_id`; per-contact serialization; LLM turns time-boxed with
  deterministic fallback lines; 30-minute idle timeout closes politely and
  scores partial answers; sessions persisted to disk (restart-safe);
  opt-out keywords honored silently per Linq best practices; scorecard
  sent as a text bubble followed by a rich `link` card.
- **Languages:** Chinese and English interviews, including probe depth
  thresholds tuned for both.

## Prior code disclosure

The interview state machine, probe rule, rubric scoring, and LLM provider
abstraction are ported from the author's earlier Twilio Voice AI Hackathon
2027 skeleton (`interview.js`, `scoring.js`, `llm.js`): voice layer
(Conversation Relay, TTS, barge-in) removed, bubble-style turns, bilingual
mock lines, onboarding triage, Linq webhook/client, session persistence,
timeout handling, and report pages are new for this event.

## Run locally (no keys)

```bash
npm run mock     # full simulated interview with assertions
npm test         # unit + integration tests
npm start        # server on :3000; without LINQ_API_KEY, outbound
                 # messages go to data/outbox.jsonl (mock mode)
                 # then open http://localhost:3000/demo for the web preview
```

Try the webhook by hand:

```bash
curl -X POST localhost:3000/webhook?version=2026-02-03 \
  -H 'Content-Type: application/json' \
  -d '{"event_type":"message.received","event_id":"evt-1","data":{
        "id":"msg-1","chat":{"id":"chat-1"},
        "sender_handle":{"handle":"+15550100123","is_me":false},
        "parts":[{"type":"text","value":"你好"}]}}'
cat data/outbox.jsonl
```

## Deploy

Any Node ≥20 host with HTTPS and a persistent disk works; a `Dockerfile`
is included (`/app/data` is a volume). Steps:

1. Set env from `.env.example`: `PUBLIC_BASE_URL`, `LINQ_API_KEY`,
   `LINQ_NUMBER`, `NODE_ENV=production`, and an LLM provider
   (`LLM_PROVIDER=gemini|openai` + key; `mock` works but phrases canned
   lines and deterministic scores — fine for a smoke test, not for users).
2. Create the webhook subscription (prints the signing secret once):
   `node scripts/create-webhook-subscription.js`, then set
   `LINQ_WEBHOOK_SECRET` and restart. In production the webhook refuses
   deliveries until the secret is configured.
3. Text the number from an iPhone and run a full interview. Check
   `GET /healthz` shows `linq: live`.

## Layout

```
src/config.js     env config (+ tiny .env loader)
src/llm.js        mock / Gemini / OpenAI-compatible providers
src/plans.js      onboarding parsing + 5-question plan templates (zh/en)
src/interview.js  deterministic interview state machine
src/scoring.js    rubric scoring, scorecard, report rendering (md/html/json)
src/linq.js       Linq client, webhook parsing, signature verify, opt-out
src/store.js      JSON session store (atomic writes)
src/bot.js        conversation orchestration + idle-timeout sweep
src/server.js     HTTP: /webhook, /, /reports/<id>, /healthz
scripts/          mock harness, webhook subscription setup
test/             node:test suite
```
