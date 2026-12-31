// OpenAI-compatible adapter over the all.adot.ai anonymous agent SSE flow.
// Verified upstream (2026-12-31): anonymous login -> conversation -> POST /api/v1/events -> SSE.
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';

const BASE = process.env.ADOT_BASE || 'https://all.adot.ai';
const DEFAULT_AGENT = process.env.AGENT_ID || 'b2c_core_agent';
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const API_KEY = process.env.API_KEY || ''; // empty = accept any key
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 170000);
// Language pipeline (both stages are upstream agent calls):
//   FORCE_ENGLISH=1          -> prefix the user prompt with "Answer in English:" (directive must be in the user message)
//   TRANSLATE_TO=Chinese     -> after getting the answer, ask the agent to translate it into the target language.
//                               Tested 2026-12-31: FORCE_ENGLISH=1 (English -> Chinese) is the reliable chain. Translating the
//                               raw answer (often Korean) directly produced wrong facts and mixed-language output.
// Set TRANSLATE_TO="" to disable translation (FORCE_ENGLISH still forces English answers).
const TRANSLATE_TO = process.env.TRANSLATE_TO ?? 'Chinese';
const FORCE_ENGLISH = process.env.FORCE_ENGLISH === '1';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';

// ---------- uuid v7 ----------
function uuidv7() {
  const b = randomBytes(16);
  const ts = BigInt(Date.now());
  b[0] = Number((ts >> 40n) & 0xffn); b[1] = Number((ts >> 32n) & 0xffn);
  b[2] = Number((ts >> 24n) & 0xffn); b[3] = Number((ts >> 16n) & 0xffn);
  b[4] = Number((ts >> 8n) & 0xffn);  b[5] = Number(ts & 0xffn);
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Buffer.from(b).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------- anonymous session ----------
const jar = new Map();
let loginPromise = null;
const absorb = (res) => {
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    jar.set(pair.slice(0, i).trim(), pair.slice(i + 1));
  }
};
const cookieHeader = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');

async function login() {
  if (loginPromise) return loginPromise;
  loginPromise = (async () => {
    jar.clear();
    const r = await fetch(`${BASE}/login?type=anonymous&redirect_uri=%2Fapi%2Fme`, {
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
      redirect: 'manual',
    });
    absorb(r);
    await r.text().catch(() => '');
    if (!jar.has('SESSION')) throw new Error('anonymous login did not return a SESSION cookie');
  })().finally(() => { loginPromise = null; });
  return loginPromise;
}

async function apiFetch(path, init = {}, retry = true) {
  if (!jar.has('SESSION')) await login();
  const res = await fetch(BASE + path, {
    ...init,
    headers: {
      'user-agent': UA, origin: BASE, referer: BASE + '/',
      ...(init.headers || {}),
      ...(jar.size ? { cookie: cookieHeader() } : {}),
    },
    redirect: 'manual',
  });
  if ((res.status === 401 || res.status === 403) && retry) {
    await res.text().catch(() => '');
    await login();
    return apiFetch(path, init, false);
  }
  return res;
}

// ---------- SSE parsing ----------
async function* sseEvents(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', event = '', data = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        if (event || data.length) yield { event, data: data.join('\n') };
        event = ''; data = [];
      } else if (!line.startsWith(':')) {
        const c = line.indexOf(':');
        const field = c < 0 ? line : line.slice(0, c);
        let val = c < 0 ? '' : line.slice(c + 1);
        if (val.startsWith(' ')) val = val.slice(1);
        if (field === 'event') event = val;
        else if (field === 'data') data.push(val);
      }
    }
  }
  if (event || data.length) yield { event, data: data.join('\n') };
}

function extractHistoryText(data) {
  const msgs = data?.history?.messages;
  if (!Array.isArray(msgs)) return '';
  let out = '';
  for (const m of msgs) {
    if (m?.role !== 'assistant') continue;
    let t = '';
    for (const c of (Array.isArray(m.content) ? m.content : [])) {
      if (c?.type === 'text' && typeof c.text === 'string') t += c.text;
      else if (c?.type === 'json') {
        const mc = c?.json?.payload?.message?.content;
        if (typeof mc === 'string') t += mc;
      }
    }
    if (t) out = t;
  }
  return out;
}

async function callAgent({ agentId, prompt, signal, onDelta }) {
  const cr = await apiFetch('/api/v1/conversations', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ agent_id: agentId }),
    signal,
  });
  const ct = await cr.text();
  if (!cr.ok) throw new Error(`create conversation failed: HTTP ${cr.status} ${ct.slice(0, 200)}`);
  let conv; try { conv = JSON.parse(ct); } catch { throw new Error('create conversation: bad JSON'); }
  const conversationId = conv.id;
  if (!conversationId) throw new Error('create conversation: missing id');

  const dialogId = uuidv7().replaceAll('-', '');
  const body = {
    dialog_id: dialogId,
    metadata: { agent_id: agentId, conversation_id: conversationId },
    context: { client: { channel: 'web' }, member: { is_guest: true } },
    message: { role: 'user', content: [{ type: 'text', text: prompt }] },
  };
  const res = await apiFetch(`/api/v1/events?agent_id=${encodeURIComponent(agentId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`events failed: HTTP ${res.status} ${t.slice(0, 200)}`);
  }

  let streamedText = '', historyText = '', errorText = '';
  for await (const ev of sseEvents(res)) {
    let data = {};
    if (ev.data) { try { data = JSON.parse(ev.data); } catch { /* non-JSON */ } }
    const name = ev.event || 'message';
    if (name === 'block.delta') {
      for (const c of (data?.delta?.content ?? [])) {
        if (c?.type === 'text' && typeof c.text === 'string') {
          streamedText += c.text;
          onDelta?.(c.text);
        }
      }
    } else if (name === 'history') {
      const t = extractHistoryText(data);
      if (t) historyText = t;
    } else if (name === 'error') {
      let msg = '';
      for (const c of (data?.message?.content ?? [])) if (c?.type === 'text') msg += c.text;
      errorText = msg || 'upstream agent error';
    } else if (name === 'done' || name === 'canceled') {
      break;
    }
  }
  return {
    conversationId,
    dialogId,
    streamed: streamedText !== '',
    text: streamedText || historyText,
    error: errorText,
  };
}

// ---------- reply pipeline (optional language handling) ----------
async function runReply({ agentId, prompt, signal, onDelta }) {
  let firstPrompt = prompt;
  if (FORCE_ENGLISH) firstPrompt = `Answer in English: ${prompt}`;

  if (!TRANSLATE_TO) {
    return await callAgent({ agentId, prompt: firstPrompt, signal, onDelta });
  }

  // Step 1: get the answer in English (do not emit it).
  const first = await callAgent({ agentId, prompt: firstPrompt, signal });
  if (!first.text) return { text: '', error: first.error || 'empty upstream reply', streamed: false };

  // Step 2: translate the English answer into the target language, streaming the translation.
  // Translate via <text> tags: the agent tends to re-answer the question in Korean unless told not to answer.
  const second = await callAgent({
    agentId, signal, onDelta,
    prompt: `Translate the text inside <text> into ${TRANSLATE_TO}. Do NOT answer the question inside it; only translate. Your whole output must be written in ${TRANSLATE_TO}. Output only the translation — no source text, no arrows, no explanations:\n\n<text>\n${first.text}\n</text>`,
  });
  if (second.text) return second;

  // Translation failed: fall back to the English answer instead of returning nothing.
  onDelta?.(first.text);
  return { text: first.text, error: second.error || '', streamed: true };
}

// ---------- HTTP ----------
function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function openaiError(res, status, message, type = 'invalid_request_error') {
  sendJson(res, status, { error: { message, type, param: null, code: null } });
}
function authorized(req) {
  if (!API_KEY) return true;
  const h = req.headers.authorization || '';
  return h === `Bearer ${API_KEY}` || req.headers['x-api-key'] === API_KEY;
}
function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((p) => (p?.type === 'text' ? (p.text ?? '') : '')).join('');
  return '';
}
function buildPrompt(messages) {
  const sys = messages.filter((m) => m?.role === 'system').map((m) => contentToText(m.content)).filter(Boolean).join('\n');
  const conv = messages.filter((m) => m?.role !== 'system' && m?.role !== 'tool');
  if (!conv.length) return '';
  if (!sys && conv.length === 1 && conv[0].role === 'user') return contentToText(conv[0].content);
  const transcript = conv.map((m) => {
    const who = m.role === 'user' ? 'User' : m.role === 'assistant' ? 'Assistant' : String(m.role);
    return `${who}: ${contentToText(m.content)}`;
  }).join('\n');
  return (sys ? `[System]\n${sys}\n\n` : '') + transcript;
}
function agentForModel(model) {
  if (typeof model === 'string' && model.startsWith('agent:')) return model.slice(6) || DEFAULT_AGENT;
  return DEFAULT_AGENT;
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 20 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      return sendJson(res, 200, { status: 'ok', upstream: BASE, agent: DEFAULT_AGENT });
    }
    if (!authorized(req)) return openaiError(res, 401, 'invalid api key', 'authentication_error');

    if (req.method === 'GET' && (url.pathname === '/v1/models' || url.pathname === '/models')) {
      return sendJson(res, 200, {
        object: 'list',
        data: [{ id: 'b2c-core-agent', object: 'model', created: Math.floor(Date.now() / 1000), owned_by: 'anonymous-adapter' }],
      });
    }

    if (req.method === 'POST' && (url.pathname === '/v1/chat/completions' || url.pathname === '/chat/completions')) {
      let body;
      try { body = JSON.parse(await readBody(req)); } catch (e) { return openaiError(res, 400, `invalid JSON body: ${e.message}`); }
      const messages = Array.isArray(body?.messages) ? body.messages : null;
      if (!messages) return openaiError(res, 400, 'messages must be an array');
      const prompt = buildPrompt(messages);
      if (!prompt.trim()) return openaiError(res, 400, 'no text content in messages');

      const model = (typeof body.model === 'string' && body.model) ? body.model : 'b2c-core-agent';
      const agentId = agentForModel(model);
      const stream = body.stream === true;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort('timeout'), REQUEST_TIMEOUT_MS);
      res.on('close', () => { if (!res.writableEnded) ctrl.abort('client-closed'); });

      const id = 'chatcmpl-' + randomUUID().replaceAll('-', '');
      const created = Math.floor(Date.now() / 1000);
      const chunk = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] });
      const writeSse = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

      try {
        if (stream) {
          let headersSent = false;
          const start = () => {
            if (headersSent) return;
            headersSent = true;
            res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
            writeSse(chunk({ role: 'assistant', content: '' }));
          };
          const result = await runReply({
            agentId, prompt, signal: ctrl.signal,
            onDelta: (t) => { start(); writeSse(chunk({ content: t })); },
          });
          if (!headersSent) {
            if (result.error) return openaiError(res, 502, result.error, 'upstream_error');
            start();
            if (result.text) writeSse(chunk({ content: result.text }));
          } else if (!result.streamed && result.text) {
            writeSse(chunk({ content: result.text }));
          }
          if (result.error) writeSse({ error: { message: result.error, type: 'upstream_error' } });
          writeSse(chunk({}, 'stop'));
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          const result = await runReply({ agentId, prompt, signal: ctrl.signal });
          if (result.error && !result.text) return openaiError(res, 502, result.error, 'upstream_error');
          const text = result.text || '';
          sendJson(res, 200, {
            id, object: 'chat.completion', created, model,
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: {
              prompt_tokens: Math.ceil(prompt.length / 4),
              completion_tokens: Math.ceil(text.length / 4),
              total_tokens: Math.ceil((prompt.length + text.length) / 4),
            },
          });
        }
      } catch (e) {
        if (!res.headersSent) openaiError(res, 502, e?.message || String(e), 'upstream_error');
        else { try { writeSse({ error: { message: e?.message || String(e), type: 'upstream_error' } }); res.write('data: [DONE]\n\n'); } catch {} res.end(); }
      } finally {
        clearTimeout(timer);
      }
      return;
    }

    openaiError(res, 404, `unknown route: ${req.method} ${url.pathname}`, 'not_found_error');
  } catch (e) {
    if (!res.headersSent) openaiError(res, 500, e?.message || String(e), 'server_error');
    else { try { res.end(); } catch {} }
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[openai-adapter] listening on http://${HOST}:${PORT}/v1`);
  console.log(`[openai-adapter] base_url=http://${HOST}:${PORT}/v1  model=b2c-core-agent  agent=${DEFAULT_AGENT}`);
  console.log(`[openai-adapter] force_english=${FORCE_ENGLISH} translate_to=${TRANSLATE_TO || '(off)'}`);
});
