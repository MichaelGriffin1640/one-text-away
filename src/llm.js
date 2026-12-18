'use strict';
// LLM provider abstraction, ported from the Twilio Voice AI Hackathon
// skeleton (src/llm.js) and adapted for text messaging.
//
// Providers:
//   - 'mock'   : deterministic, scripted replies. No network, no key.
//                Reads the TASK: directive the interview engine embeds in
//                the system prompt and returns the canned line for it, in
//                the interview language (zh/en). This is what the local
//                mock harness uses, so the whole flow runs key-free.
//   - 'gemini' : Google Generative Language API, streamGenerateContent (SSE).
//   - 'openai' : any OpenAI-compatible /chat/completions endpoint (SSE).
//
// chat() is an async generator yielding text tokens as they arrive.
// generate() collects them into one string (used for scoring).

// ---------------------------------------------------------------------------
// Mock provider
// ---------------------------------------------------------------------------

const MOCK_LINES = {
  en: {
    GREETING: (ctx) =>
      `Hey${ctx.candidateName && ctx.candidateName !== 'there' ? ' ' + ctx.candidateName : ''}! ` +
      `I'll run a quick mock interview for the ${ctx.role} role — 5 questions, ` +
      `answer like you would in a real chat. Ready when you are: just say "go".`,
    ASK: (ctx) => ctx.questionText,
    PROBE: () =>
      `Got it — can you give me one concrete example? What did you actually do, and how did it turn out?`,
    TRANSITION: () => `Nice, thanks. Next one:`,
    CLOSING: () =>
      `That's the last one — thanks for doing this! Give me a sec to put your scorecard together…`,
  },
  zh: {
    GREETING: (ctx) =>
      `好，我们开始。${ctx.role}岗位，5 道题，你就当真实面试聊天一样回我就行。准备好了回个「开始」。`,
    ASK: (ctx) => ctx.questionText,
    PROBE: () => `嗯，能举个具体的例子吗？你当时具体做了什么，结果怎么样？`,
    TRANSITION: () => `好，下一题：`,
    CLOSING: () => `最后一题答完了，辛苦了。等我一下，给你整理评分卡…`,
  },
};

const MOCK_SCORE_JSON = (ctx) => {
  const zh = ctx.language === 'zh';
  const perQuestion = ctx.questions.map((q, i) => ({
    questionId: q.id,
    score: 4 - (i % 2), // deterministic 4,3,4,3,... so the report is non-trivial
    comment: zh
      ? '模拟评分：回答切题，有具体例子支撑。'
      : 'Mock evaluation: answer addressed the question with a relevant example.',
  }));
  return JSON.stringify(
    {
      perQuestion,
      overallScore: 3.5,
      strengths: zh ? ['表达清晰', '例子具体'] : ['Clear communication', 'Relevant examples'],
      concerns: zh ? ['技术细节可以再深一层'] : ['Could go deeper on technical detail'],
      recommendation: 'advance',
      summary: zh
        ? '模拟评分报告：五道题都答得完整连贯，建议进入下一轮。'
        : 'Mock score report: candidate answered all questions coherently. Recommend advancing.',
    },
    null,
    2
  );
};

// Extract "TASK: <NAME>" and "CTX: <json>" lines the engine embeds.
function parseTaskDirective(system) {
  const task = /TASK:\s*([A-Z_]+)/.exec(system || '');
  const ctxM = /CTX:\s*(\{[\s\S]*\})/.exec(system || '');
  let ctx = {};
  if (ctxM) {
    try {
      ctx = JSON.parse(ctxM[1]);
    } catch {
      ctx = {};
    }
  }
  return { task: task ? task[1] : 'ASK', ctx };
}

async function* mockStream(system, _messages, opts = {}) {
  const { task, ctx } = parseTaskDirective(system);
  let text;
  if (task === 'SCORE') {
    text = MOCK_SCORE_JSON(ctx);
  } else {
    const lines = MOCK_LINES[ctx.language === 'zh' ? 'zh' : 'en'];
    text = (lines[task] || lines.ASK)(ctx);
  }
  if (opts.signal && opts.signal.aborted) return;
  yield text;
}

// ---------------------------------------------------------------------------
// SSE helpers (shared by Gemini + OpenAI-compatible)
// ---------------------------------------------------------------------------

async function* parseSse(response, extractText) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const event = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      for (const line of event.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') return;
        let json;
        try {
          json = JSON.parse(data);
        } catch {
          continue;
        }
        const text = extractText(json);
        if (text) yield text;
      }
    }
  }
}

async function* geminiStream(cfg, system, messages, opts = {}) {
  const url =
    `${cfg.geminiBaseUrl}/models/${cfg.geminiModel}:streamGenerateContent` +
    `?alt=sse&key=${encodeURIComponent(cfg.geminiApiKey)}`;
  const contents = messages.map((m) => ({
    role: m.role === 'assistant' ? 'model' : 'user',
    parts: [{ text: m.content }],
  }));
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: opts.signal,
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents,
      generationConfig: { temperature: cfg.temperature, maxOutputTokens: 1024 },
    }),
  });
  if (!res.ok) throw new Error(`Gemini API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  yield* parseSse(res, (j) => (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join(''));
}

async function* openaiStream(cfg, system, messages, opts = {}) {
  const url = `${cfg.openaiBaseUrl.replace(/\/$/, '')}/chat/completions`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${cfg.openaiApiKey}`,
    },
    signal: opts.signal,
    body: JSON.stringify({
      model: cfg.openaiModel,
      messages: [{ role: 'system', content: system }, ...messages],
      temperature: cfg.temperature,
      max_tokens: 1024,
      stream: true,
    }),
  });
  if (!res.ok) throw new Error(`LLM API error ${res.status}: ${(await res.text()).slice(0, 300)}`);
  yield* parseSse(res, (j) => j.choices?.[0]?.delta?.content || '');
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

function resolveProvider(cfg) {
  const p = (cfg.provider || 'mock').toLowerCase();
  if (p === 'gemini' && !cfg.geminiApiKey) {
    console.warn('[llm] GEMINI_API_KEY missing, falling back to mock provider.');
    return 'mock';
  }
  if (p === 'openai' && !cfg.openaiApiKey) {
    console.warn('[llm] OPENAI_API_KEY missing, falling back to mock provider.');
    return 'mock';
  }
  if (!['mock', 'gemini', 'openai'].includes(p)) {
    console.warn(`[llm] Unknown provider "${p}", falling back to mock.`);
    return 'mock';
  }
  return p;
}

/**
 * Stream chat completion tokens.
 * @param {object} cfg - config.llm
 * @param {string} system - system prompt (may embed TASK:/CTX: directives)
 * @param {Array<{role:string, content:string}>} messages
 * @param {object} [opts] - { signal: AbortSignal }
 */
async function* chat(cfg, system, messages, opts = {}) {
  const provider = resolveProvider(cfg);
  if (provider === 'mock') {
    yield* mockStream(system, messages, opts);
    return;
  }
  if (provider === 'gemini') {
    yield* geminiStream(cfg, system, messages, opts);
    return;
  }
  yield* openaiStream(cfg, system, messages, opts);
}

/** Collect a full completion into one string. */
async function generate(cfg, system, messages, opts = {}) {
  let out = '';
  for await (const token of chat(cfg, system, messages, opts)) out += token;
  return out;
}

module.exports = { chat, generate, resolveProvider, parseTaskDirective };
