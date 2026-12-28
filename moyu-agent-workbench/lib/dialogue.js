'use strict';

// A short-lived, process-only cache. Run files carry links, never a copy of previous
// turns. Do not use the tool transcript, planner output, approvals or saved memories.
const turns = new Map();
const TTL = 30 * 60 * 1000;
const MAX_TURNS = 100;
const MAX_CHARS = 16000;
const MAX_PAIRS = 8;

function destination(provider) {
  return JSON.stringify([provider.id, provider.model, provider.baseUrl || '']);
}
function forget(id) {
  clearTimeout(turns.get(id)?.timer);
  turns.delete(id);
}
function remember(state) {
  if (!state.threadId || state.mode !== 'loop' || !state.task) return;
  forget(state.runId);
  if (turns.size >= MAX_TURNS) forget(turns.keys().next().value);
  const timer = setTimeout(() => forget(state.runId), TTL);
  timer.unref?.();
  turns.set(state.runId, {
    timer, threadId: state.threadId, parent: state.parentRunId,
    question: state.task, answer: state.status === 'done' ? state.loop.answer : null,
    destination: state.destination,
  });
}
function turn(id) {
  const item = turns.get(id);
  return item && { question: item.question, answer: item.answer };
}
function context(state) {
  const messages = [];
  let id = state.parentRunId;
  let remaining = MAX_CHARS;
  const seen = new Set();
  while (id && !seen.has(id) && messages.length < MAX_PAIRS * 2 && remaining > 0) {
    seen.add(id);
    const t = turns.get(id);
    if (!t || t.destination !== state.destination || t.threadId !== state.threadId) break;
    id = t.parent;
    if (!t.answer) continue;
    const question = t.question.slice(0, 4000);
    if (remaining <= question.length) break;
    const answer = t.answer.slice(0, Math.min(8000, remaining - question.length));
    messages.unshift({ role: 'user', content: question }, { role: 'assistant', content: answer });
    remaining -= question.length + answer.length;
  }
  return messages;
}
module.exports = { remember, forget, context, turn, destination };
