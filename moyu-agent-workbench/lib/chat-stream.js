'use strict';

// Decode only a top-level final.answer string. Never display the agent's private
// thought field, tool arguments or a raw JSON fragment during generation.
function answerPreview(text) {
  const start = /^\s*(?:```(?:json)?\s*)?\{\s*(?:"thought"\s*:\s*"(?:[^"\\]|\\.)*"\s*,\s*)?"final"\s*:\s*\{\s*"answer"\s*:\s*"/i.exec(text);
  if (!start) return '';
  const prefix = /^(?:[^"\\]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*/.exec(text.slice(start[0].length))[0];
  try { return JSON.parse('"' + prefix + '"'); } catch { return ''; }
}

async function readCompletion(body, onPreview, model) {
  const decoder = new TextDecoder();
  let pending = '', content = '', usage = null, finished = false, lastUpdate = 0;
  function line(raw) {
    if (!raw.startsWith('data:')) return;
    const data = raw.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') { finished = true; return; }
    let packet;
    try { packet = JSON.parse(data); } catch { throw new Error('模型流式响应格式异常，请重试。'); }
    if (packet.error) throw new Error('模型在生成过程中返回错误，请检查模型配置。');
    if (packet.usage) usage = packet.usage;
    if (packet.model) model = packet.model;
    const choice = packet.choices?.[0];
    if (choice?.finish_reason) finished = true;
    const delta = choice?.delta?.content;
    if (typeof delta !== 'string') return;
    content += delta;
    if (content.length > 1024 * 1024) throw new Error('单次回复过长，请缩短问题。');
    if (Date.now() - lastUpdate >= 80) {
      lastUpdate = Date.now();
      onPreview(answerPreview(content));
    }
  }
  for await (const chunk of body) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const raw of lines) line(raw);
    if (pending.length > 1024 * 1024) throw new Error('模型流式响应过长。');
  }
  line(pending + decoder.decode());
  if (!finished) throw new Error('回复中断，未收到结束标记。请重试。');
  onPreview(answerPreview(content));
  return { content, usage, model };
}
module.exports = { answerPreview, readCompletion };
