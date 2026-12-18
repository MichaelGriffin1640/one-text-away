'use strict';
// Onboarding triage + interview-plan generation.
//
// The first inbound message gets one friendly question that collects
// purpose (practice vs screening), role, and language. The reply is parsed
// heuristically — no LLM call — so onboarding works even with the mock
// provider and never blocks on a model. A 5-question plan with rubrics is
// then generated from templates in the chosen language.

const QUESTION_TEMPLATES = {
  en: [
    {
      id: 'q1',
      text: (role) =>
        `To start: why are you interested in the ${role} role, and what in your background makes you a good fit?`,
      rubric: 'Clarity of motivation; connection between past experience and this role.',
      weight: 1,
    },
    {
      id: 'q2',
      text: () =>
        `Walk me through a technically challenging project you worked on recently. What was the hardest part, and how did you solve it?`,
      rubric: 'Concrete technical example; depth of understanding; ownership of the outcome.',
      weight: 2,
    },
    {
      id: 'q3',
      text: () =>
        `Tell me about a time something broke in production or close to a deadline. How did you find the root cause?`,
      rubric: 'Structured problem solving; debugging approach; what was learned.',
      weight: 2,
    },
    {
      id: 'q4',
      text: () =>
        `Have you ever disagreed with a teammate or a manager about a technical decision? How did you handle it?`,
      rubric: 'Teamwork and communication; handling disagreement constructively.',
      weight: 1,
    },
    {
      id: 'q5',
      text: () =>
        `Last one: what's one skill you're actively trying to improve right now, and what are you doing about it?`,
      rubric: 'Self-awareness; growth mindset; concrete learning plan.',
      weight: 1,
    },
  ],
  zh: [
    {
      id: 'q1',
      text: (role) => `先聊聊：你为什么想做${role}？你的背景里哪部分最对口？`,
      rubric: '动机是否清晰；过往经历与岗位的连接是否成立。',
      weight: 1,
    },
    {
      id: 'q2',
      text: () => `讲一个你最近做的、技术上比较难的项目吧。最难的部分是什么，你怎么解决的？`,
      rubric: '是否有具体技术例子；理解深度；对结果的 ownership。',
      weight: 2,
    },
    {
      id: 'q3',
      text: () => `有没有遇到过线上出问题、或者临近 deadline 翻车的情况？你当时怎么定位根因的？`,
      rubric: '问题拆解是否有结构；排查方法；复盘收获。',
      weight: 2,
    },
    {
      id: 'q4',
      text: () => `你和同事或 leader 在技术方案上有过分歧吗？最后怎么处理的？`,
      rubric: '协作与沟通；处理分歧是否建设性。',
      weight: 1,
    },
    {
      id: 'q5',
      text: () => `最后一题：你现在正在刻意提升的一项能力是什么？具体在怎么练？`,
      rubric: '自我认知；成长心态；学习计划是否具体。',
      weight: 1,
    },
  ],
};

function buildPlan({ role, language = 'en', purpose = 'practice', candidateName = '' }) {
  const lang = language === 'zh' ? 'zh' : 'en';
  return {
    role,
    language: lang,
    purpose,
    candidateName: candidateName || (lang === 'zh' ? '同学' : 'there'),
    questions: QUESTION_TEMPLATES[lang].map((q) => ({
      id: q.id,
      text: q.text(role),
      rubric: q.rubric,
      weight: q.weight,
    })),
  };
}

const hasCjk = (s) => /[㐀-鿿]/.test(s || '');

/**
 * Parse the onboarding reply. Returns { purpose, role, language, candidateName }
 * with nulls for anything not found, so the bot can ask one follow-up.
 */
function parseOnboarding(text) {
  const raw = (text || '').trim();
  const lower = raw.toLowerCase();

  let language = null;
  if (/中文|汉语|普通话/.test(raw)) language = 'zh';
  else if (/\benglish\b|\ben\b/.test(lower)) language = 'en';
  else if (hasCjk(raw)) language = 'zh';
  else if (/[a-z]/i.test(raw)) language = 'en';

  let purpose = null;
  if (/招聘|筛选|候选人|screening|recruit|hiring|evaluate/.test(lower)) purpose = 'screening';
  else if (/练习|模拟|练一练|practice|mock|prepare|prep/.test(lower)) purpose = 'practice';

  let candidateName = '';
  const nameM =
    /(?:我叫|我是|名字(?:是|叫)?|name(?:'s| is)?|i'?m|call me)\s*[:：]?\s*([A-Za-z][A-Za-z .'-]{0,30}|[㐀-鿿]{2,4})/i.exec(raw);
  if (nameM) candidateName = nameM[1].trim().replace(/[，。,.]$/, '');

  let role = null;
  const rolePatterns = [
    /(?:岗位|职位|角色|应聘|面试|role|position|job)\s*(?:是|为|:|：)?\s*([^，。,.;；\n]{2,40})/i,
    /(?:for (?:a|an|the)?\s*)([A-Za-z][A-Za-z0-9 /&+-]{2,40}?)(?:\s+role|\s+position|\s+job)\b/i,
    /([A-Za-z][A-Za-z0-9 /&+-]{2,40}?)\s+(?:role|position|job)\b/i,
    /面\s*([^，。,.;；\n]{2,20}?)(?:岗位|职位)?(?:[，。,]|$)/,
  ];
  for (const re of rolePatterns) {
    const m = re.exec(raw);
    if (m && m[1]) {
      role = cleanRole(m[1]);
      if (role) break;
    }
  }
  if (!role) {
    // Fallback: strip the parts we already understood; a short remainder is
    // probably the role ("后端工程师，中文，练习" / "Backend Engineer, English").
    const rest = raw
      .replace(/中文|汉语|普通话|english/gi, '')
      .replace(/求职模拟|模拟面试|练习|模拟|招聘筛选|招聘|筛选|practice|mock interview|screening/gi, '')
      .replace(/[，。,.;；、/]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (rest && rest.length <= 40 && !/^(hi|hello|hey|你好|您好|在吗)$/i.test(rest)) {
      role = cleanRole(rest);
    }
  }

  return { purpose, role, language, candidateName };
}

function cleanRole(s) {
  const cleaned = (s || '')
    .replace(/^(是|为|a|an|the)\s+/i, '')
    .replace(/(岗位|职位|的面试|面试)$/g, '')
    .trim();
  if (!cleaned || cleaned.length < 2) return null;
  if (/^(中文|english|练习|模拟|招聘|筛选)$/i.test(cleaned)) return null;
  return cleaned;
}

module.exports = { buildPlan, parseOnboarding, hasCjk };
