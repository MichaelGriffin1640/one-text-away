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

---

# One Text Away 🎯（中文介绍）

住在短信里的模拟面试官。给号码发一条短信，说清你想练的岗位，像真实聊天一样回答 5 道题，就能在对话里收到评分卡，外加一份完整报告链接。不用装 App、不用注册、不用约时间。

为 **Merry Shipmas · Online (NERDCONF)** Linq 赛道 "ONE TEXT AWAY" 而作。

## 演示

[观看演示视频](demo/one-text-away-demo-v3.mp4)

## 工作原理

```
iMessage/RCS/SMS ──▶ Linq ──message.received webhook──▶ POST /webhook
                                                          │ 验签，立即回 200
                                                          ▼
                                              按联系人排队 → InterviewBot
                                              入门分诊（目的/岗位/语言）
                                              → 确定性面试状态机
                                                （5 道题，每题至多 1 次追问）
                                              → 量规评分 → 评分卡气泡
                                                + /reports/<id> 富链接卡片
                                                          │
                              Linq ◀── POST /v3/chats/{id}/messages（幂等键）
```

- **状态机管流程，LLM 管措辞。** 问候 → 提问 → 追问 → 收尾全部确定性执行；模型只负责把每条气泡说自然（TASK 指令式提示词），行为可预测，mock 提供方能精确复现。
- **一条短信完成入门。** 「练习，后端工程师，中文」/ "practice, Backend Engineer, English" 用启发式规则解析，不调模型、离线可用；只有缺岗位时才追问一句。
- **细节打磨：** webhook 重复投递按 `event_id` 去重；按联系人串行处理；LLM 回合限时并有确定性兜底话术；30 分钟无响应礼貌收尾并对已答部分评分；会话落盘持久化（重启不丢）；退订关键词按 Linq 最佳实践静默处理；评分卡先发文本气泡，再发富链接卡片。
- **双语面试：** 支持中文与英文，追问深度阈值针对两种语言分别调校。

## 既有代码披露

面试状态机、追问规则、量规评分与 LLM 提供方抽象移植自作者早先的 Twilio Voice AI Hackathon 2027 骨架（`interview.js`、`scoring.js`、`llm.js`）：移除了语音层（Conversation Relay、TTS、打断），气泡式回合、双语 mock 话术、入门分诊、Linq webhook/客户端、会话持久化、超时处理与报告页均为本赛事新增。

## 本地运行（无需密钥）

```bash
npm run mock     # 带断言的完整模拟面试
npm test         # 单元 + 集成测试
npm start        # 服务监听 :3000；未设 LINQ_API_KEY 时，
                 # 出站消息写入 data/outbox.jsonl（mock 模式）
                 # 然后打开 http://localhost:3000/demo 看网页预览
```

## 部署

任意带 HTTPS 与持久磁盘的 Node ≥20 主机均可；附带 `Dockerfile`（`/app/data` 为卷）。步骤：

1. 按 `.env.example` 设置环境变量：`PUBLIC_BASE_URL`、`LINQ_API_KEY`、`LINQ_NUMBER`、`NODE_ENV=production`，以及 LLM 提供方（`LLM_PROVIDER=gemini|openai` + 密钥；`mock` 只能说罐头话术、给确定性分数，适合冒烟测试，不适合真实用户）。
2. 创建 webhook 订阅（签名密钥只打印一次）：`node scripts/create-webhook-subscription.js`，然后设置 `LINQ_WEBHOOK_SECRET` 并重启。生产环境未配置密钥时 webhook 拒绝投递。
3. 用 iPhone 给号码发短信跑一轮完整面试，检查 `GET /healthz` 显示 `linq: live`。

## 目录结构

```
src/config.js     环境配置（+ 极简 .env 加载器）
src/llm.js        mock / Gemini / OpenAI-compatible 提供方
src/plans.js      入门解析 + 5 题计划模板（中/英）
src/interview.js  确定性面试状态机
src/scoring.js    量规评分、评分卡、报告渲染（md/html/json）
src/linq.js       Linq 客户端、webhook 解析、验签、退订
src/store.js      JSON 会话存储（原子写）
src/bot.js        对话编排 + 空闲超时清扫
src/server.js     HTTP：/webhook、/、/reports/<id>、/healthz
scripts/          mock  harness、webhook 订阅创建
test/             node:test 测试套件
```
