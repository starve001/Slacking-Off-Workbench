'use strict';

// Local, short-lived Streamable HTTP sessions. No credentials in the catalogue,
// run state, error strings or on disk. Only explicitly configured loopback ports.
const secrets = new Map();
const protocol = '2025-06-18';
function configure(id, endpoint, token) {
  const address = String(endpoint || '');
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/mcp$/.test(address) || Number(address.split(':')[2].split('/')[0]) > 65535) {
    throw new Error('请使用本机地址 http://127.0.0.1:端口/mcp');
  }
  if (typeof token !== 'string' || !/^[\x21-\x7e]{1,2048}$/.test(token)) throw new Error('请填写有效的服务令牌');
  secrets.set(id, { endpoint: address, token });
}
const forget = id => secrets.delete(id);
const address = id => secrets.get(id)?.endpoint || '';
async function readPacket(res, expected) {
  const stream = res.headers.get('content-type')?.startsWith('text/event-stream');
  let text = '', bytes = 0;
  const decode = new TextDecoder();
  for await (const part of res.body) {
    bytes += part.length;
    if (bytes > 512 * 1024) throw new Error('MCP 响应过大');
    text += decode.decode(part, { stream: true });
    if (!stream) continue;
    const events = text.split(/\r?\n\r?\n/);
    text = events.pop();
    for (const event of events) {
      const data = event.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5)).join('\n');
      if (!data) continue;
      const packet = JSON.parse(data);
      if (packet.id === expected) return packet;
    }
  }
  return JSON.parse(text + decode.decode());
}
async function session(item, tool, args, signal) {
  const config = secrets.get(item.id);
  if (!config) throw new Error('请在资源库重新配置本机 MCP 服务');
  const headers = { accept: 'application/json, text/event-stream', 'content-type':'application/json', authorization:'Bearer ' + config.token };
  let seq = 0;
  async function request(method, params, notify = false) {
    const id = notify ? undefined : ++seq;
    const res = await fetch(config.endpoint, { method: 'POST', headers, body: JSON.stringify({ jsonrpc:'2.0', id, method, params }), redirect: 'error', signal });
    if (!res.ok) { await res.body?.cancel(); throw new Error('连接失败'); }
    if (notify) { await res.body?.cancel(); return; }
    if (method === 'initialize' && res.headers.has('mcp-session-id')) headers['mcp-session-id'] = res.headers.get('mcp-session-id');
    const packet = await readPacket(res, id);
    if (packet.id !== id || !packet.result || packet.error || packet.result.isError) throw new Error('无效响应');
    return packet.result;
  }
  try {
    const hello = await request('initialize', { protocolVersion:protocol, capabilities:{}, clientInfo:{ name:'moyu', version:require('../package.json').version } });
    if (!['2025-03-26', protocol, '2025-11-25'].includes(hello.protocolVersion)) throw new Error('版本不匹配');
    headers['mcp-protocol-version'] = hello.protocolVersion;
    await request('notifications/initialized', {}, true);
    const list = await request('tools/list', {});
    if (!item.tools.every(t => list.tools.some(x => x.name === t.name))) throw new Error('工具不匹配');
    if (!tool) return;
    const result = await request('tools/call', { name: tool.name, arguments: { query:args.query } });
    // Only bounded text observations reach the model. Ignore returned scripts, links and images.
    const value = result.content.filter(x => x.type === 'text').map(x => String(x.text)).join('\n');
    return { text: value.split(config.token).join('[已隐藏]').slice(0, 12000) };
  } catch (_) {
    throw new Error('本机 MCP 请求失败，请检查服务地址、令牌和工具清单。');
  } finally {
    if (headers['mcp-session-id']) {
      await fetch(config.endpoint, { method:'DELETE', headers, redirect:'error', signal:AbortSignal.timeout(1500) })
        .then(r => r.body?.cancel()).catch(() => {});
    }
  }
}
module.exports = { configure, forget, address, session };
