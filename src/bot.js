'use strict';
// Conversation orchestration: onboarding triage -> interview -> scorecard.
// Transport-agnostic: handleInbound() takes a normalized message and
// returns reply bubbles ({type:'text', value} | {type:'link', value});
// the server delivers them through Linq (or the mock outbox).

const crypto = require('crypto');
const path = require('path');
const { InterviewSession } = require('./interview');
const { buildPlan, parseOnboarding, hasCjk } = require('./plans');
const { scoreInterview, renderScorecard, writeReport } = require('./scoring');
const { isOptOut } = require('./linq');

const RESTART_RE = /^(restart|start over|again|重新开始|再来一次|重来|再面一次)[。.!！\s]*$/i;
const HELP_RE = /^(help|帮助|怎么用|说明)[。.?？\s]*$/i;

const COPY = {
  en: {
    triage:
      `Hey! I'm One Text Away — I run quick mock interviews right here in chat, then send you a scorecard. 🎯\n` +
      `Tell me in one message: practice or screening? Which role? English or 中文?\n` +
      `e.g. "practice, Backend Engineer, English"`,
    askRole: `Got it. Which role should I interview you for?`,
    intro: (role) =>
      `Perfect — ${role} it is. 5 questions, answer like you would in a real interview. Short answers get one follow-up from me. Let's go 👇`,
    done: `That interview's wrapped up. Text "restart" anytime to run another one.`,
    help: `Text me a role to start a mock interview. During it, just answer naturally. "restart" starts over, STOP opts out.`,
    mediaOnly: `I can only read text for now — mind typing that out?`,
    timeoutNote: `Looks like life happened — no worries. Here's your scorecard for what we covered:`,
    timeoutEmpty: `No rush at all — text me whenever you're ready and we'll pick it up from the top.`,
    reportBelow: `Full report below 👇`,
  },
  zh: {
    triage:
      `你好，我是 One Text Away——直接在聊天里陪你模拟面试，面完发你评分卡。🎯\n` +
      `一句话告诉我：求职练习还是招聘筛选？面什么岗位？中文还是 English？\n` +
      `比如：「练习，后端工程师，中文」`,
    askRole: `好。那面什么岗位？`,
    intro: (role) =>
      `好，就面${role}。5 道题，当真实面试聊就行；答太短我会追问一次。开始 👇`,
    done: `这一轮面完了。想再来一轮，回「重新开始」就行。`,
    help: `发我一个岗位就能开始模拟面试，过程中正常回答即可。「重新开始」重开，STOP 退订。`,
    mediaOnly: `我现在只能看文字，麻烦打字发我一下？`,
    timeoutNote: `看你忙去了，没事。先把已经聊的部分评分卡发你：`,
    timeoutEmpty: `不急，你什么时候方便再发我，我们从头开始。`,
    reportBelow: `完整报告在下面 👇`,
  },
};

const text = (value) => ({ type: 'text', value });
const link = (value) => ({ type: 'link', value });

class InterviewBot {
  constructor(config, store) {
    this.config = config;
    this.store = store;
    this.reportsDir = path.join(config.dataDir, 'reports');
  }

  freshRecord(now) {
    return {
      chatId: null,
      stage: 'onboarding',
      onboarding: { purpose: null, role: null, language: null, candidateName: '', asked: false },
      interview: null,
      reportId: null,
      seenIds: [],
      lastActivityAt: now,
      createdAt: now,
    };
  }

  /**
   * Process one inbound message. Returns reply bubbles to send.
   * Duplicate deliveries (same event/message id) return [].
   */
  async handleInbound({ handle, chatId, text: rawText, eventId, messageId, now = Date.now() }) {
    let record = this.store.get(handle) || this.freshRecord(now);
    if (chatId) record.chatId = chatId;

    const dedupKey = eventId || messageId;
    if (dedupKey) {
      if (record.seenIds.includes(dedupKey)) return [];
      record.seenIds = [...record.seenIds.slice(-199), dedupKey];
    }
    record.lastActivityAt = now;

    const body = (rawText || '').trim();
    const lang = record.onboarding.language || (hasCjk(body) ? 'zh' : 'en');
    const copy = COPY[lang];

    // Opt-out: stop immediately, send nothing back (Linq rejects sends to
    // opted-out recipients; honoring silently is the compliant default).
    if (isOptOut(body)) {
      record.stage = 'opted_out';
      this.store.set(handle, record);
      return [];
    }
    // A fresh non-opt-out message after opting out re-opens the door.
    if (record.stage === 'opted_out') {
      record = { ...this.freshRecord(now), chatId: record.chatId, seenIds: record.seenIds };
    }

    if (!body) {
      this.store.set(handle, record);
      return [text(copy.mediaOnly)];
    }
    if (HELP_RE.test(body)) {
      this.store.set(handle, record);
      return [text(copy.help)];
    }
    if (RESTART_RE.test(body)) {
      record = { ...this.freshRecord(now), chatId: record.chatId, seenIds: record.seenIds };
      record.onboarding.language = lang;
      record.onboarding.asked = true;
      this.store.set(handle, record);
      return [text(copy.triage)];
    }

    let replies;
    if (record.stage === 'onboarding') {
      replies = await this.handleOnboarding(record, body);
    } else if (record.stage === 'interview') {
      replies = await this.handleInterview(record, body);
    } else {
      // done
      replies = [text(copy.done)];
    }
    this.store.set(handle, record);
    return replies;
  }

  async handleOnboarding(record, body) {
    const ob = record.onboarding;
    if (!ob.asked) {
      ob.asked = true;
      if (!ob.language) ob.language = hasCjk(body) ? 'zh' : 'en';
      // The first message might already contain the triage answers
      // ("practice, Backend Engineer, English") — try parsing before asking.
      const parsed = parseOnboarding(body);
      if (parsed.role && (parsed.purpose || parsed.language)) {
        Object.assign(ob, {
          purpose: parsed.purpose,
          role: parsed.role,
          language: parsed.language || ob.language,
          candidateName: parsed.candidateName || ob.candidateName,
        });
        return this.startInterview(record);
      }
      return [text(COPY[ob.language].triage)];
    }

    const parsed = parseOnboarding(body);
    if (parsed.purpose) ob.purpose = parsed.purpose;
    if (parsed.role) ob.role = parsed.role;
    if (parsed.language) ob.language = parsed.language;
    if (parsed.candidateName) ob.candidateName = parsed.candidateName;
    if (!ob.language) ob.language = hasCjk(body) ? 'zh' : 'en';

    if (!ob.role) return [text(COPY[ob.language].askRole)];
    return this.startInterview(record);
  }

  async startInterview(record) {
    const ob = record.onboarding;
    const plan = buildPlan({
      role: ob.role,
      language: ob.language || 'en',
      purpose: ob.purpose || 'practice',
      candidateName: ob.candidateName,
    });
    const session = new InterviewSession(plan, this.config.llm);
    session.state = 'asking';
    const intro = COPY[plan.language].intro(plan.role);
    session.transcript.push({ role: 'agent', text: intro, at: new Date().toISOString() });
    const first = await session.askCurrent();
    record.interview = session.toJSON();
    record.stage = 'interview';
    return [text(intro), ...first.map(text)];
  }

  async handleInterview(record, body) {
    const session = InterviewSession.fromJSON(record.interview, this.config.llm);
    const bubbles = await session.handleMessage(body);
    record.interview = session.toJSON();
    if (!session.ended) return bubbles.map(text);
    const closing = await this.finishInterview(record, session);
    return [...bubbles.map(text), ...closing];
  }

  /** Score, persist the report, and build scorecard (+ link) bubbles. */
  async finishInterview(record, session) {
    const plan = session.plan;
    const report = await scoreInterview(
      this.config.llm,
      plan,
      session.transcript,
      session.answers
    );
    const reportId = crypto.randomUUID();
    const endedAt = new Date().toISOString();
    writeReport(this.reportsDir, reportId, plan, report, {
      endedAt,
      transcript: session.transcript,
    });
    record.reportId = reportId;
    record.stage = 'done';
    record.interview = session.toJSON();

    const bubbles = [text(renderScorecard(plan, report))];
    if (this.config.publicBaseUrl) {
      bubbles.push(text(COPY[plan.language].reportBelow));
      bubbles.push(link(`${this.config.publicBaseUrl}/reports/${reportId}`));
    }
    return bubbles;
  }

  /**
   * Idle-timeout sweep: politely close stale sessions and score whatever
   * was answered. `deliver(handle, record, bubbles)` sends the messages.
   */
  async sweepTimeouts(now, deliver) {
    const timeoutMs = this.config.sessionTimeoutMs;
    for (const { handle, record } of this.store.all()) {
      if (record.stage !== 'interview' && record.stage !== 'onboarding') continue;
      if (now - record.lastActivityAt < timeoutMs) continue;

      let bubbles;
      if (record.stage === 'interview' && record.interview) {
        const session = InterviewSession.fromJSON(record.interview, this.config.llm);
        const answered = Object.keys(session.answers).length > 0;
        session.forceClose();
        if (answered) {
          bubbles = [
            text(COPY[session.plan.language].timeoutNote),
            ...(await this.finishInterview(record, session)),
          ];
        } else {
          record.stage = 'done';
          record.interview = session.toJSON();
          bubbles = [text(COPY[session.plan.language].timeoutEmpty)];
        }
      } else {
        record.stage = 'done';
        bubbles = [text(COPY[record.onboarding.language || 'en'].timeoutEmpty)];
      }
      record.lastActivityAt = now;
      this.store.set(handle, record);
      try {
        await deliver(handle, record, bubbles);
      } catch (err) {
        console.warn(`[bot] timeout delivery failed for a contact: ${err.message}`);
      }
    }
  }
}

module.exports = { InterviewBot };
