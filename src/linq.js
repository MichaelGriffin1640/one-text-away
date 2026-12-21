'use strict';
// Linq Partner API integration (iMessage / RCS / SMS).
// Docs: https://docs.linqapp.com/channel/imessage/
//   - Send: POST /v3/messages {to, message:{parts}} (Linq picks the line,
//     no `from`), or POST /v3/chats/{chatId}/messages {message:{parts,
//     idempotency_key}} for follow-ups in a known chat. A `link` part must
//     be the only part and renders as a rich preview card.
//   - Receive: `message.received` webhook, payload pinned with
//     ?version=2026-02-03 on the subscription URL; at-least-once delivery,
//     deduplicate on event_id; Standard Webhooks HMAC-SHA256 signature.
//
// Without LINQ_API_KEY the sender runs in mock mode: outbound messages are
// appended to data/outbox.jsonl instead of hitting the network, so the
// whole flow is testable before a Linq number exists.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Exact opt-out keywords per Linq best practices: whole message,
// case-sensitive, except OPT OUT which matches any casing/spacing.
const OPT_OUT_EXACT = new Set(['STOP', 'UNSUBSCRIBE', 'OPTOUT', 'CANCEL', 'END', 'QUIT']);
const OPT_OUT_LOOSE = /^opt[-\s]?out$/i;
// Conversational stop intent is our job to catch (exact keywords are also
// enforced by Linq itself with a 403 / error 2024 on send).
const STOP_INTENT_RE =
  /stop messaging|don'?t (text|message) me|leave me alone|不要再发|别再发|停止发送|退订|取消订阅/i;

function isOptOut(text) {
  const clean = (text || '').trim();
  return OPT_OUT_EXACT.has(clean) || OPT_OUT_LOOSE.test(clean) || STOP_INTENT_RE.test(clean);
}

/** Verify a Standard Webhooks signature. Returns true/false. */
function verifyWebhook(secret, rawBody, headers, nowSec = Math.floor(Date.now() / 1000)) {
  const msgId = headers['webhook-id'];
  const timestamp = headers['webhook-timestamp'];
  const signature = headers['webhook-signature'];
  if (!msgId || !timestamp || !signature) return false;
  if (Math.abs(nowSec - Number(timestamp)) > 5 * 60) return false; // replay window
  const secretStr = secret.startsWith('whsec_') ? secret.slice(6) : secret;
  let keyBytes;
  try {
    keyBytes = Buffer.from(secretStr, 'base64');
  } catch {
    return false;
  }
  const expected = crypto
    .createHmac('sha256', keyBytes)
    .update(`${msgId}.${timestamp}.${rawBody}`)
    .digest();
  return signature.split(' ').some((sig) => {
    if (!sig.startsWith('v1,')) return false;
    try {
      const given = Buffer.from(sig.slice(3), 'base64');
      return given.length === expected.length && crypto.timingSafeEqual(expected, given);
    } catch {
      return false;
    }
  });
}

/**
 * Normalize a Linq webhook envelope into an inbound message, or null for
 * events we don't act on. Tolerant of the 2026-02-03 shape
 * (data.chat.id / data.sender_handle.handle / data.parts) and flatter
 * variants, since the subscription version is pinned by us but defensive
 * parsing costs nothing.
 */
function parseInboundEvent(payload) {
  if (!payload || payload.event_type !== 'message.received') return null;
  const data = payload.data || {};
  const msg = data.message || data;
  const chatId = data.chat?.id || data.chat_id || msg.chat_id || null;
  const handle =
    msg.sender_handle?.handle || data.sender_handle?.handle || msg.from || data.from || null;
  if (!handle || msg.sender_handle?.is_me) return null;
  const parts = msg.parts || data.parts || [];
  const text = parts
    .filter((p) => p && p.type === 'text' && typeof p.value === 'string')
    .map((p) => p.value)
    .join('\n')
    .trim();
  return {
    eventId: payload.event_id || null,
    messageId: msg.id || data.id || null,
    chatId,
    handle,
    text,
    service: msg.service || data.service || null,
    healthStatus: data.chat?.health_status?.status || null,
    sentAt: msg.sent_at || payload.created_at || null,
  };
}

class LinqClient {
  constructor(linqCfg, dataDir) {
    this.apiKey = linqCfg.apiKey;
    this.baseUrl = linqCfg.baseUrl;
    this.dataDir = dataDir;
    this.mock = !this.apiKey;
  }

  /**
   * Send one message. `part` is {type:'text', value} or {type:'link', value}.
   * Prefers the known chat; falls back to destination-first send (Linq
   * picks/reuses the line). Throws on API error; callers log and move on —
   * a 403 opt-out (error 2024) must be honored, never retried.
   */
  async send({ chatId, to, part, idempotencyKey }) {
    if (this.mock) {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const entry = { at: new Date().toISOString(), chatId: chatId || null, to, part, mock: true };
      fs.appendFileSync(path.join(this.dataDir, 'outbox.jsonl'), JSON.stringify(entry) + '\n');
      console.log(`[linq:mock] -> ${to}: ${part.type === 'text' ? part.value.slice(0, 80) : part.value}`);
      return { mock: true };
    }

    const message = { parts: [part], idempotency_key: idempotencyKey || crypto.randomUUID() };
    const url = chatId
      ? `${this.baseUrl}/chats/${encodeURIComponent(chatId)}/messages`
      : `${this.baseUrl}/messages`;
    const body = chatId ? { message } : { to: [to], message };

    let lastErr;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        const text = await res.text();
        if (res.ok) return text ? JSON.parse(text) : {};
        const err = new Error(`Linq send failed ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        err.optedOut = res.status === 403 && /2024/.test(text);
        // Retry once on transient failures only; the idempotency key makes
        // the retry safe. 4xx (incl. opt-out) is final.
        if (res.status !== 429 && res.status < 500) throw err;
        lastErr = err;
      } catch (err) {
        if (err.status && err.status !== 429 && err.status < 500) throw err;
        lastErr = err;
      }
      await new Promise((r) => setTimeout(r, 600));
    }
    throw lastErr;
  }

  sendText(args) {
    return this.send({ ...args, part: { type: 'text', value: args.text } });
  }

  sendLink(args) {
    return this.send({ ...args, part: { type: 'link', value: args.url } });
  }
}

module.exports = { LinqClient, parseInboundEvent, verifyWebhook, isOptOut };
