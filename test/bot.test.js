'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test } = require('node:test');
const baseConfig = require('../src/config');
const { SessionStore } = require('../src/store');
const { InterviewBot } = require('../src/bot');
const { parseInboundEvent, verifyWebhook, isOptOut } = require('../src/linq');
const { parseOnboarding } = require('../src/plans');
const { createApp } = require('../src/server');

function testConfig() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-text-away-test-'));
  return {
    ...baseConfig,
    dataDir,
    nodeEnv: 'test',
    publicBaseUrl: '',
    sessionTimeoutMs: 30 * 60 * 1000,
    linq: { apiKey: '', baseUrl: 'https://api.linqapp.com/api/partner/v3', webhookSecret: '' },
    llm: { ...baseConfig.llm, provider: 'mock' },
  };
}

test('parseOnboarding extracts purpose, role, language (en + zh)', () => {
  assert.deepEqual(parseOnboarding('practice, Backend Engineer, English'), {
    purpose: 'practice',
    role: 'Backend Engineer',
    language: 'en',
    candidateName: '',
  });
  const zh = parseOnboarding('招聘筛选，岗位：产品经理，中文');
  assert.equal(zh.purpose, 'screening');
  assert.equal(zh.role, '产品经理');
  assert.equal(zh.language, 'zh');
});

test('opt-out keywords follow Linq rules', () => {
  assert.ok(isOptOut('STOP'));
  assert.ok(isOptOut('opt out'));
  assert.ok(isOptOut('Opt-Out'));
  assert.ok(isOptOut('不要再发了'));
  assert.ok(!isOptOut('stop')); // exact keywords are case-sensitive
  assert.ok(!isOptOut('I stopped the server and restarted it'));
});

test('parseInboundEvent reads the 2026-02-03 payload shape', () => {
  const inbound = parseInboundEvent({
    event_type: 'message.received',
    event_id: 'evt-1',
    data: {
      id: 'msg-1',
      chat: { id: 'chat-1', health_status: { status: 'HEALTHY' } },
      sender_handle: { handle: '+15550100123', is_me: false },
      parts: [{ type: 'text', value: 'hello' }],
      service: 'iMessage',
    },
  });
  assert.equal(inbound.handle, '+15550100123');
  assert.equal(inbound.chatId, 'chat-1');
  assert.equal(inbound.text, 'hello');
  assert.equal(parseInboundEvent({ event_type: 'message.delivered', data: {} }), null);
});

test('verifyWebhook accepts a valid Standard Webhooks signature only', () => {
  const secret = 'whsec_' + Buffer.from('test-secret-key').toString('base64');
  const body = JSON.stringify({ event_type: 'message.received' });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig =
    'v1,' +
    crypto
      .createHmac('sha256', Buffer.from('test-secret-key'))
      .update(`msg-1.${ts}.${body}`)
      .digest('base64');
  const headers = { 'webhook-id': 'msg-1', 'webhook-timestamp': ts, 'webhook-signature': sig };
  assert.ok(verifyWebhook(secret, body, headers));
  assert.ok(!verifyWebhook(secret, body + 'x', headers));
  assert.ok(!verifyWebhook(secret, body, { ...headers, 'webhook-timestamp': String(Number(ts) - 3600) }));
});

test('english interview runs end to end with a probe', async () => {
  const config = testConfig();
  const store = new SessionStore(config.dataDir);
  const bot = new InterviewBot(config, store);
  const handle = '+15550100456';
  let n = 0;
  const say = (text) =>
    bot.handleInbound({ handle, chatId: 'c1', text, eventId: `e${++n}`, messageId: `m${n}` });

  let replies = await say('practice, Backend Engineer, English');
  assert.match(replies[1].value, /why are you interested in the Backend Engineer role/);
  replies = await say('I like coding');
  assert.match(replies[0].value, /concrete example/);
  const long =
    'I built the payments API at my internship, owned the idempotency design, and cut duplicate charges to zero over six months in production.';
  for (let i = 0; i < 5; i++) replies = await say(long);
  assert.ok(replies.some((r) => r.value.includes('📋 Scorecard')));
  assert.equal(store.get(handle).stage, 'done');
});

test('idle timeout closes politely and scores partial answers', async () => {
  const config = testConfig();
  const store = new SessionStore(config.dataDir);
  const bot = new InterviewBot(config, store);
  const handle = '+15550100789';
  await bot.handleInbound({ handle, chatId: 'c2', text: '练习，后端工程师，中文', eventId: 't1' });
  await bot.handleInbound({
    handle,
    chatId: 'c2',
    text: '我之前在实习里负责订单服务接口开发，用 Go 重写下单链路，把超时率降了一个数量级，还补了完整监控。',
    eventId: 't2',
  });
  const record = store.get(handle);
  record.lastActivityAt = Date.now() - config.sessionTimeoutMs - 1000;
  store.set(handle, record);

  const delivered = [];
  await bot.sweepTimeouts(Date.now(), async (_h, _r, bubbles) => delivered.push(...bubbles));
  assert.ok(delivered.some((b) => b.value.includes('评分卡')));
  assert.equal(store.get(handle).stage, 'done');
});

test('HTTP webhook accepts a Linq payload and replies via mock outbox', async () => {
  const config = testConfig();
  const { server } = createApp(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const health = await fetch(`http://127.0.0.1:${port}/healthz`).then((r) => r.json());
    assert.equal(health.ok, true);

    const res = await fetch(`http://127.0.0.1:${port}/webhook?version=2026-02-03`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_type: 'message.received',
        event_id: 'evt-http-1',
        data: {
          id: 'msg-http-1',
          chat: { id: 'chat-http-1' },
          sender_handle: { handle: '+15550100321', is_me: false },
          parts: [{ type: 'text', value: '你好' }],
        },
      }),
    });
    assert.equal(res.status, 200);

    const outbox = path.join(config.dataDir, 'outbox.jsonl');
    let content = '';
    for (let i = 0; i < 50 && !content; i++) {
      await new Promise((r) => setTimeout(r, 50));
      if (fs.existsSync(outbox)) content = fs.readFileSync(outbox, 'utf8');
    }
    assert.match(content, /One Text Away/);
  } finally {
    server.close();
  }
});


test('web preview chat runs onboarding through /api/chat', async () => {
  const config = testConfig();
  const { server } = createApp(config);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const page = await fetch(`http://127.0.0.1:${port}/demo`).then((r) => r.text());
    assert.match(page, /Web preview/);
    const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'test-session-1', text: 'practice, Backend Engineer, English' }),
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.ok(data.bubbles.some((b) => /why are you interested/i.test(b.value)));
    const bad = await fetch(`http://127.0.0.1:${port}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: 'x', text: '' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    server.close();
  }
});
