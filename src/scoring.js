'use strict';
// Post-interview scoring: the LLM grades every answer against the plan
// rubric and returns a structured report. Ported from the Twilio skeleton
// (src/scoring.js): output is validated, unparsable JSON gets one repair
// attempt, and a clearly-marked heuristic fallback is the last resort —
// a guess is never silently presented as a model judgement.
//
// Text version: the scorecard summary is sent back in the chat, and the
// full report is written to disk and served at /reports/<id>.

const fs = require('fs');
const path = require('path');
const llm = require('./llm');

function scoreSystemPrompt(plan) {
  const zh = plan.language === 'zh';
  const rubric = plan.questions
    .map((q, i) => `${i + 1}. [${q.id}] ${q.text}\n   Rubric: ${q.rubric}\n   Weight: ${q.weight || 1}`)
    .join('\n');
  return [
    `You are a hiring manager scoring a structured text interview for the role "${plan.role}".`,
    'Candidate: ' + plan.candidateName + '.',
    'Score each answer 0-5 against its rubric (0 = no answer, 3 = adequate, 5 = excellent).',
    `Write comments, strengths, concerns and summary in ${zh ? 'Chinese (zh-CN)' : 'English'}.`,
    'Return ONLY a JSON object with this exact shape, no markdown fences, no extra text:',
    '{"perQuestion":[{"questionId":"...","score":0-5,"comment":"..."}],',
    ' "overallScore":0-5,"strengths":["..."],"concerns":["..."],',
    ' "recommendation":"advance"|"maybe"|"reject","summary":"..."}',
    'Questions and rubrics:',
    rubric,
    `TASK: SCORE`,
    `CTX: ${JSON.stringify({
      candidateName: plan.candidateName,
      role: plan.role,
      language: plan.language,
      questions: plan.questions.map((q) => ({ id: q.id, text: q.text })),
    })}`,
  ].join('\n');
}

function fallbackScore(plan, answers) {
  const zh = plan.language === 'zh';
  const perQuestion = plan.questions.map((q) => {
    const text = (answers[q.id] || '').trim();
    const cjk = (text.match(/[㐀-鿿]/g) || []).length;
    const words = text.replace(/[㐀-鿿]/g, ' ').split(/\s+/).filter(Boolean).length;
    const depth = cjk + words * 2;
    const score = depth === 0 ? 0 : depth < 24 ? 2 : depth < 80 ? 3 : 4;
    return {
      questionId: q.id,
      score,
      comment: zh
        ? '兜底启发式评分（LLM 评分不可用）：仅按回答长度估算。'
        : 'Fallback heuristic (LLM scoring unavailable): estimated from answer length only.',
    };
  });
  const overallScore =
    Math.round((perQuestion.reduce((s, p) => s + p.score, 0) / Math.max(perQuestion.length, 1)) * 10) / 10;
  return {
    perQuestion,
    overallScore,
    strengths: [],
    concerns: [
      zh
        ? '评分走了长度启发式兜底，请谨慎看待。'
        : 'Scoring fell back to a length heuristic; treat with caution.',
    ],
    recommendation: overallScore >= 3 ? 'maybe' : 'reject',
    summary: zh
      ? '兜底评分报告：LLM 评分输出无法解析。'
      : 'Fallback score report: LLM scoring output could not be parsed.',
    _scoringMethod: 'fallback-heuristic',
  };
}

function validate(report, plan) {
  if (!report || typeof report !== 'object') return false;
  if (!Array.isArray(report.perQuestion) || report.perQuestion.length === 0) return false;
  const ids = new Set(plan.questions.map((q) => q.id));
  for (const p of report.perQuestion) {
    if (!ids.has(p.questionId)) return false;
    if (typeof p.score !== 'number' || p.score < 0 || p.score > 5) return false;
  }
  if (!['advance', 'maybe', 'reject'].includes(report.recommendation)) return false;
  if (typeof report.overallScore !== 'number') return false;
  return true;
}

/** Score an interview. Returns the report object (with _scoringMethod set). */
async function scoreInterview(llmCfg, plan, transcript, answers) {
  const transcriptText = transcript
    .map((t) => `${t.role === 'agent' ? 'Interviewer' : 'Candidate'}: ${t.text}`)
    .join('\n');
  const system = scoreSystemPrompt(plan);
  const messages = [
    { role: 'user', content: 'Interview transcript:\n' + transcriptText + '\n\nScore the interview now.' },
  ];

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await llm.generate(llmCfg, system, messages, {
        signal: AbortSignal.timeout(llmCfg.timeoutMs || 12000),
      });
      const parsed = JSON.parse(raw.replace(/```json|```/g, '').trim());
      if (validate(parsed, plan)) {
        parsed._scoringMethod = attempt === 0 ? 'llm' : 'llm-repaired';
        return parsed;
      }
      console.warn(`[scoring] attempt ${attempt + 1} returned invalid shape`);
    } catch (err) {
      console.warn(`[scoring] attempt ${attempt + 1} failed: ${err.message}`);
    }
    messages.push({
      role: 'user',
      content: 'Your last reply was not valid JSON in the required shape. Reply again with ONLY the JSON object.',
    });
  }
  return fallbackScore(plan, answers);
}

const RECOMMENDATION_LABEL = {
  en: { advance: 'Advance ✅', maybe: 'Maybe 🤔', reject: 'Not yet ❌' },
  zh: { advance: '建议进入下一轮 ✅', maybe: '待定 🤔', reject: '暂不建议 ❌' },
};

/** Compact scorecard sent back into the chat (the craft showcase bubble). */
function renderScorecard(plan, report) {
  const zh = plan.language === 'zh';
  const labels = RECOMMENDATION_LABEL[zh ? 'zh' : 'en'];
  const lines = [];
  lines.push(zh ? `📋 评分卡 · ${plan.role}` : `📋 Scorecard · ${plan.role}`);
  lines.push(
    zh
      ? `总分 ${report.overallScore}/5 · ${labels[report.recommendation] || report.recommendation}`
      : `Overall ${report.overallScore}/5 · ${labels[report.recommendation] || report.recommendation}`
  );
  report.perQuestion.forEach((p, i) => {
    lines.push(`${i + 1}. ${'★'.repeat(Math.round(p.score))}${'☆'.repeat(5 - Math.round(p.score))} ${p.score}/5 — ${p.comment}`);
  });
  if (report.strengths && report.strengths.length) {
    lines.push(zh ? `亮点：${report.strengths.join('；')}` : `Strengths: ${report.strengths.join('; ')}`);
  }
  if (report.concerns && report.concerns.length) {
    lines.push(zh ? `可提升：${report.concerns.join('；')}` : `Watch-outs: ${report.concerns.join('; ')}`);
  }
  if (report.summary) lines.push(report.summary);
  return lines.join('\n');
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMarkdown(plan, report, meta) {
  const lines = [];
  lines.push(`# Interview Score Report — ${plan.role}`);
  lines.push('');
  lines.push(`- **Candidate:** ${plan.candidateName}`);
  lines.push(`- **Date:** ${meta.endedAt || new Date().toISOString()}`);
  lines.push(`- **Overall score:** ${report.overallScore} / 5`);
  lines.push(`- **Recommendation:** ${report.recommendation.toUpperCase()}`);
  if (report._scoringMethod) lines.push(`- **Scoring method:** ${report._scoringMethod}`);
  lines.push('');
  lines.push('## Per-question scores');
  lines.push('');
  lines.push('| Question | Score | Comment |');
  lines.push('|---|---|---|');
  for (const p of report.perQuestion) {
    const q = plan.questions.find((x) => x.id === p.questionId);
    lines.push(`| ${((q && q.text) || p.questionId).replace(/\|/g, '/')} | ${p.score} / 5 | ${String(p.comment).replace(/\|/g, '/')} |`);
  }
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(report.summary || '');
  if (report.strengths && report.strengths.length) {
    lines.push('', '## Strengths', '');
    for (const s of report.strengths) lines.push(`- ${s}`);
  }
  if (report.concerns && report.concerns.length) {
    lines.push('', '## Concerns', '');
    for (const c of report.concerns) lines.push(`- ${c}`);
  }
  lines.push('', '---', '', '_Generated by One Text Away (Merry Shipmas · Online). Interview state machine and rubric ported from the Twilio Voice AI Hackathon skeleton._');
  return lines.join('\n');
}

function renderHtml(plan, report, meta) {
  const rows = report.perQuestion
    .map((p) => {
      const q = plan.questions.find((x) => x.id === p.questionId);
      return `<tr><td>${escapeHtml((q && q.text) || p.questionId)}</td><td>${p.score} / 5</td><td>${escapeHtml(p.comment)}</td></tr>`;
    })
    .join('\n');
  const list = (items) =>
    items && items.length ? `<ul>${items.map((s) => `<li>${escapeHtml(s)}</li>`).join('')}</ul>` : '';
  return `<!doctype html>
<html lang="${plan.language === 'zh' ? 'zh-CN' : 'en'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Score Report — ${escapeHtml(plan.role)} · One Text Away</title>
<style>body{font-family:-apple-system,system-ui,sans-serif;max-width:720px;margin:2rem auto;padding:0 1rem;line-height:1.55;color:#1a1a1a}
table{border-collapse:collapse;width:100%}th,td{border:1px solid #ddd;padding:.5rem;text-align:left;vertical-align:top}
.score{font-size:2rem;font-weight:700}.meta{color:#666}</style></head>
<body>
<h1>Interview Score Report — ${escapeHtml(plan.role)}</h1>
<p class="meta">Candidate: ${escapeHtml(plan.candidateName)} · ${escapeHtml(meta.endedAt || '')} · Scoring: ${escapeHtml(report._scoringMethod || 'llm')}</p>
<p class="score">${report.overallScore} / 5</p>
<p>Recommendation: <strong>${escapeHtml(report.recommendation.toUpperCase())}</strong></p>
<table><tr><th>Question</th><th>Score</th><th>Comment</th></tr>${rows}</table>
<h2>Summary</h2><p>${escapeHtml(report.summary || '')}</p>
${report.strengths && report.strengths.length ? `<h2>Strengths</h2>${list(report.strengths)}` : ''}
${report.concerns && report.concerns.length ? `<h2>Concerns</h2>${list(report.concerns)}` : ''}
<p class="meta">Generated by One Text Away — a text-message interviewer. State machine and rubric ported from the Twilio Voice AI Hackathon skeleton.</p>
</body></html>`;
}

/** Write JSON + Markdown + HTML reports. Returns their paths. */
function writeReport(reportsDir, reportId, plan, report, meta) {
  fs.mkdirSync(reportsDir, { recursive: true });
  const safe = String(reportId).replace(/[^A-Za-z0-9_-]/g, '_');
  const jsonPath = path.join(reportsDir, `${safe}.json`);
  const mdPath = path.join(reportsDir, `${safe}.md`);
  const htmlPath = path.join(reportsDir, `${safe}.html`);
  fs.writeFileSync(
    jsonPath,
    JSON.stringify({ reportId, role: plan.role, candidateName: plan.candidateName, endedAt: meta.endedAt, report, transcript: meta.transcript || [] }, null, 2)
  );
  fs.writeFileSync(mdPath, renderMarkdown(plan, report, meta));
  fs.writeFileSync(htmlPath, renderHtml(plan, report, meta));
  return { jsonPath, mdPath, htmlPath };
}

module.exports = { scoreInterview, renderScorecard, renderMarkdown, renderHtml, writeReport, fallbackScore };
