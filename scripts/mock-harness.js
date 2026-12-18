'use strict';
// Local mock harness: simulates a full text interview against the bot with
// the mock LLM — no Linq number, no API keys. Includes a short answer that
// must trigger exactly one probe, a duplicate delivery that must be
// ignored, and an opt-out that must silence the bot.
//
// Usage: npm run mock

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const baseConfig = require('../src/config');
const { SessionStore } = require('../src/store');
const { InterviewBot } = require('../src/bot');

async function main() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'one-text-away-mock-'));
  const config = {
    ...baseConfig,
    dataDir,
    publicBaseUrl: 'https://example.test',
    llm: { ...baseConfig.llm, provider: 'mock' },
  };
  const store = new SessionStore(dataDir);
  const bot = new InterviewBot(config, store);
  const handle = '+15550100123'; // fictional 555 number
  let seq = 0;

  async function say(text) {
    seq += 1;
    console.log(`\n🧑 ${text}`);
    const replies = await bot.handleInbound({
      handle,
      chatId: 'mock-chat-1',
      text,
      eventId: `mock-event-${seq}`,
      messageId: `mock-msg-${seq}`,
    });
    for (const r of replies) console.log(`🤖 [${r.type}] ${r.value}`);
    return replies;
  }

  // Onboarding triage.
  let replies = await say('你好');
  assert.match(replies[0].value, /One Text Away/);
  replies = await say('练习，后端工程师，中文');
  assert.equal(replies.length, 2, 'intro + first question');
  assert.match(replies[1].value, /为什么想做后端工程师/);

  // Short answer -> exactly one probe.
  replies = await say('喜欢写代码');
  assert.equal(replies.length, 1);
  assert.match(replies[0].value, /具体.*例子|例子吗/);

  // Probe answer (long) -> transition + q2.
  replies = await say(
    '我之前在实习里负责订单服务的接口开发，用 Go 重写了下单链路，把超时率从百分之二降到千分之一，还补了完整的监控告警。'
  );
  assert.equal(replies.length, 2, 'transition + q2');
  assert.match(replies[1].value, /技术上比较难的项目/);

  // Duplicate delivery of the same event must be ignored.
  const dup = await bot.handleInbound({
    handle,
    chatId: 'mock-chat-1',
    text: '我之前在实习里负责订单服务的接口开发',
    eventId: `mock-event-${seq}`,
    messageId: `mock-msg-${seq}`,
  });
  assert.deepEqual(dup, [], 'duplicate event ignored');
  console.log('\n✓ duplicate delivery ignored');

  // Remaining questions with substantive answers.
  replies = await say(
    '最难的是分布式事务一致性。我引入了本地消息表加定时对账，把跨服务调用改成最终一致，上线后没有再出现过订单状态不一致的问题。'
  );
  assert.match(replies.at(-1).value, /定位根因/);
  replies = await say(
    '有一次大促前数据库连接池被打满，我先看监控定位到慢查询，再用 explain 分析索引，最后加了复合索引并给连接池做了隔离，半小时内恢复。'
  );
  assert.match(replies.at(-1).value, /分歧/);
  replies = await say(
    '有过，关于要不要上微服务拆分。我先把两种方案的成本和风险列成表，和 leader 对齐了评估标准，最后先做模块化单体，三个月后用数据证明再拆。'
  );
  assert.match(replies.at(-1).value, /刻意提升/);

  // Final answer -> closing + scorecard + report link.
  replies = await say(
    '我在刻意提升系统设计能力，每周做一道设计题并写复盘，还在读 DDIA 做读书笔记，已经坚持两个月了。'
  );
  const scorecard = replies.find((r) => r.type === 'text' && r.value.includes('📋 评分卡'));
  assert.ok(scorecard, 'scorecard bubble sent');
  assert.match(scorecard.value, /总分 3\.5\/5/);
  const reportLink = replies.find((r) => r.type === 'link');
  assert.ok(reportLink, 'report link part sent');
  assert.match(reportLink.value, /^https:\/\/example\.test\/reports\//);

  const record = store.get(handle);
  assert.equal(record.stage, 'done');
  const reportJson = path.join(dataDir, 'reports', `${record.reportId}.json`);
  const reportHtml = path.join(dataDir, 'reports', `${record.reportId}.html`);
  assert.ok(fs.existsSync(reportJson) && fs.existsSync(reportHtml), 'report files written');
  const saved = JSON.parse(fs.readFileSync(reportJson, 'utf8'));
  assert.equal(saved.report.perQuestion.length, 5);

  // Restart + opt-out.
  replies = await say('重新开始');
  assert.match(replies[0].value, /One Text Away/);
  replies = await say('STOP');
  assert.deepEqual(replies, [], 'opt-out gets silence');
  assert.equal(store.get(handle).stage, 'opted_out');

  console.log(`\n✅ Mock harness passed. Data dir: ${dataDir}`);
}

main().catch((err) => {
  console.error('\n❌ Mock harness failed:', err);
  process.exit(1);
});
