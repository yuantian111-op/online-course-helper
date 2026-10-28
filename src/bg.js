/*
 * 学习通课程助手 —— 后台 Service Worker
 *
 * 为什么要有后台：
 *   1. content script 里 fetch 第三方接口会被页面的 CSP / CORS 掐死，必须在这里发
 *   2. 一个答题页可能有多个 iframe 同时找答案，题库读写集中在一处才不会互相覆盖
 *   3. 把「答题请求」串行化 + 加节流，避免一次打开整章测验就并发几十个请求打爆额度
 *
 * 本文件是普通脚本（非 ES module），用 importScripts 复用 src/shared.js。
 */
importScripts('shared.js');

const S = self.CXHShared;

/* ------------------------------------------------------------------ *
 * 安装 / 启动
 * ------------------------------------------------------------------ */
chrome.runtime.onInstalled.addListener(async (details) => {
  const got = await chrome.storage.local.get(['config', 'bank']);
  const patch = {};
  if (!got.config) patch.config = S.DEFAULTS;
  if (!got.bank) patch.bank = { version: 1, items: {}, savedAt: Date.now() };
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  await setBadge('ON', '#2563eb');
  if (details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('options.html?first=1') });
  }
});

chrome.runtime.onStartup.addListener(() => { setBadge('ON', '#2563eb'); });

async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text: text == null ? '' : String(text) });
    if (color) await chrome.action.setBadgeBackgroundColor({ color });
  } catch (_) {}
}

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */
async function getConfig() {
  const got = await chrome.storage.local.get('config');
  return S.mergeDeep(S.DEFAULTS, got.config || {});
}

async function setConfig(patch) {
  const cur = await getConfig();
  const next = S.mergeDeep(cur, patch || {});
  await chrome.storage.local.set({ config: next });
  return next;
}

/* ------------------------------------------------------------------ *
 * 题库
 * ------------------------------------------------------------------ */
async function getBank() {
  const got = await chrome.storage.local.get('bank');
  const b = got.bank;
  if (!b || typeof b !== 'object') return { version: 1, items: {}, savedAt: Date.now() };
  if (!b.items) b.items = {};
  return b;
}

let _bankCache = null;
let _bankCacheStamp = 0;

/** 带 2 秒缓存的读取（一次答题会连续查几十次，没必要每次都读盘）。 */
async function getBankCached() {
  const now = Date.now();
  if (_bankCache && now - _bankCacheStamp < 2000) return _bankCache;
  _bankCache = await getBank();
  _bankCacheStamp = now;
  return _bankCache;
}

function invalidateBankCache() { _bankCache = null; _bankCacheStamp = 0; }

/* ------------------------------------------------------------------ *
 * AI 请求串行化
 * 一次章节测验可能有 20~40 题，如果每 just 都发一个请求会：
 *   - 打爆并发限制
 *   - 花更多钱（每题重复发送课程上下文）
 * 所以这里做一个「合批窗口」：短时间内到达的题目合并成一次请求。
 * ------------------------------------------------------------------ */
const BATCH_WINDOW_MS = 800;
const BATCH_MAX = 40;

let batchQueue = [];
let batchTimer = null;
let batchResolvers = [];

async function aiAnswerBatched(questions, context) {
  return new Promise((resolve, reject) => {
    batchQueue.push({ questions, context });
    batchResolvers.push({ resolve, reject });
    if (batchTimer) clearTimeout(batchTimer);
    batchTimer = setTimeout(flushBatch, BATCH_WINDOW_MS);
  });
}

async function flushBatch() {
  batchTimer = null;
  const queue = batchQueue;
  const resolvers = batchResolvers;
  batchQueue = [];
  batchResolvers = [];
  if (!queue.length) return;

  // 合并所有题，按 id 去重。
  // ⚠ 这里**不能**在凑满 BATCH_MAX 时 break：一次打开整章测验时会有多个
  // content script 同时发问，后来的题目会被直接丢掉（而且调用方还收到"成功"）。
  // 正确的做法是全部合并，再在下面按 BATCH_MAX 分块请求。
  const seen = new Set();
  const questions = [];
  let context = queue[0].context || {};
  for (const item of queue) {
    if (item.context && item.context.chapter) context = item.context;
    for (const q of item.questions) {
      const key = String(q.id);
      if (seen.has(key)) continue;
      seen.add(key);
      questions.push(q);
    }
  }

  try {
    const answers = {};
    let usage = null, model = null, raw = '';
    for (let i = 0; i < questions.length; i += BATCH_MAX) {
      const chunk = questions.slice(i, i + BATCH_MAX);
      if (!chunk.length) continue;
      const res = await aiAnswerOnce(chunk, context);
      if (res && res.answers) Object.assign(answers, res.answers);
      if (res && res.usage) usage = res.usage;
      if (res && res.model) model = res.model;
      if (res && res.raw) raw += res.raw;
    }
    const out = { answers, usage, model, raw: raw.slice(0, 3000) };
    for (const r of resolvers) r.resolve(out);
  } catch (e) {
    for (const r of resolvers) r.reject(e);
  }
}

/* ------------------------------------------------------------------ *
 * 消息路由
 * ------------------------------------------------------------------ */
const handlers = {
  async CXH_GET_CONFIG() {
    return getConfig();
  },

  async CXH_SET_CONFIG(payload) {
    const next = await setConfig(payload);
    invalidateBankCache();
    return next;
  },

  async CXH_BANK_LOOKUP(payload) {
    const { stem, threshold } = payload || {};
    const bank = await getBankCached();
    const r = S.bankLookup(bank.items, stem, threshold);
    if (r.hit) {
      // 命中计数就地累加（不立刻落盘，攒着）
      const key = S.questionKey(stem);
      if (bank.items[key]) bank.items[key].hits = (bank.items[key].hits || 0) + 1;
      scheduleBankSave();
    }
    return { answer: r.hit ? r.hit.a : null, how: r.how, score: r.score, item: r.hit || null };
  },

  async CXH_BANK_PUT(payload) {
    const { stem, answer, meta } = payload || {};
    const bank = await getBank();
    const before = Object.keys(bank.items).length;
    bank.items = S.bankPut(bank.items, stem, answer, meta);
    bank.savedAt = Date.now();
    await chrome.storage.local.set({ bank });
    invalidateBankCache();
    return { total: Object.keys(bank.items).length, added: Object.keys(bank.items).length > before };
  },

  async CXH_BANK_IMPORT(payload) {
    const { items, mode } = payload || {};
    if (!items || typeof items !== 'object') throw new Error('导入内容不是合法对象');
    const bank = await getBank();
    if (mode === 'replace') bank.items = {};
    let added = 0, updated = 0;
    for (const k of Object.keys(items)) {
      const it = items[k];
      if (!it || !it.a) continue;
      if (bank.items[k]) updated++; else added++;
      bank.items[k] = Object.assign({}, bank.items[k], it);
    }
    bank.savedAt = Date.now();
    await chrome.storage.local.set({ bank });
    invalidateBankCache();
    return { added, updated, total: Object.keys(bank.items).length };
  },

  async CXH_BANK_GET() {
    const bank = await getBank();
    return bank;
  },

  async CXH_BANK_CLEAR() {
    await chrome.storage.local.set({ bank: { version: 1, items: {}, savedAt: Date.now() } });
    invalidateBankCache();
    return { total: 0 };
  },

  async CXH_BANK_STATS() {
    const bank = await getBankCached();
    return S.bankStats(bank.items);
  },

  async CXH_AI_ANSWER(payload) {
    const { questions, context } = payload || {};
    if (!Array.isArray(questions) || !questions.length) throw new Error('没有要问的题目');
    return aiAnswerBatched(questions, context || {});
  },

  async CXH_AI_TEST(payload) {
    return aiTest((payload && payload.ai) || null);
  },

  async CXH_BADGE(payload) {
    await setBadge((payload && payload.text) || '', (payload && payload.color) || null);
    return { ok: true };
  },

  async CXH_OPEN_OPTIONS() {
    chrome.runtime.openOptionsPage();
    return { ok: true };
  },

  async CXH_PING() {
    return { pong: true, version: chrome.runtime.getManifest().version };
  },
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || !msg.type) return;
  const fn = handlers[msg.type];
  if (!fn) return;
  Promise.resolve()
    .then(() => fn(msg.payload, sender))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => {
      console.warn('[CXH/bg]', msg.type, err);
      sendResponse({ ok: false, error: String((err && err.message) || err) });
    });
  return true;
});

/* 攒 1.5 秒再落盘，减少写入次数 */
let bankSaveTimer = null;
function scheduleBankSave() {
  if (bankSaveTimer) return;
  bankSaveTimer = setTimeout(async () => {
    bankSaveTimer = null;
    try {
      const bank = await getBankCached();
      bank.savedAt = Date.now();
      await chrome.storage.local.set({ bank });
    } catch (_) {}
  }, 1500);
}

/* ================================================================== *
 * AI 调用
 * ================================================================== */

async function aiAnswerOnce(questions, context) {
  const cfg = await getConfig();
  const ai = cfg.ai || {};
  if (!ai.enabled) throw new Error('AI 答题没打开，请到插件设置里启用');
  if (!ai.apiKey) throw new Error('还没填 API Key，请到插件设置里填写');
  if (!questions.length) return { answers: {}, usage: null, model: ai.model };

  const messages = S.buildAiMessages(questions, context);
  const url = String(ai.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '') + '/chat/completions';
  const body = {
    model: ai.model || 'deepseek-chat',
    messages,
    temperature: ai.temperature == null ? 0 : ai.temperature,
    max_tokens: ai.maxTokens || 4096,
    stream: false,
    response_format: { type: 'json_object' },
  };

  const makeInit = () => ({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + ai.apiKey,
    },
    body: JSON.stringify(body),
  });
  let res = await fetchWithTimeout(url, makeInit(), ai.timeoutMs || 90000);
  // 不是所有 OpenAI 兼容端点都支持 response_format；400 且提示到这个字段时
  // 去掉它重发一次。中转站/本地模型很常见，否则 AI 答题会直接整段失效。
  if (res.status === 400 && /response_format|json_object/i.test(res.text || '')) {
    delete body.response_format;
    res = await fetchWithTimeout(url, makeInit(), ai.timeoutMs || 90000);
  }

  let json;
  try {
    json = JSON.parse(res.text);
  } catch (_) {
    throw new Error('AI 返回的不是 JSON（HTTP ' + res.status + '）：' + res.text.slice(0, 200));
  }

  if (res.status !== 200) {
    const msg = (json && json.error && (json.error.message || json.error.type)) || res.text.slice(0, 200);
    throw new Error('AI 接口报错 ' + res.status + '：' + msg);
  }

  const content = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!content) throw new Error('AI 返回里没有 content 字段');

  return {
    answers: S.parseAiAnswers(content, questions),
    usage: json.usage || null,
    model: json.model || body.model,
    raw: String(content).slice(0, 3000),
  };
}

async function aiTest(override) {
  const cfg = await getConfig();
  const ai = S.mergeDeep(cfg.ai || {}, override || {});
  if (!ai.apiKey) throw new Error('还没填 API Key');
  const url = String(ai.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '') + '/chat/completions';
  const t0 = Date.now();
  const res = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + ai.apiKey },
    body: JSON.stringify({
      model: ai.model || 'deepseek-chat',
      messages: [
        { role: 'system', content: '你只输出 JSON。' },
        { role: 'user', content: '输出 {"ok":true}，不要任何其他内容。' },
      ],
      temperature: 0,
      max_tokens: 32,
      stream: false,
    }),
  }, 30000);

  const ms = Date.now() - t0;
  if (res.status !== 200) {
    let detail = res.text.slice(0, 300);
    try {
      const j = JSON.parse(res.text);
      detail = (j.error && (j.error.message || j.error.type)) || detail;
    } catch (_) {}
    throw new Error('HTTP ' + res.status + '：' + detail);
  }
  let model = ai.model;
  try { model = JSON.parse(res.text).model || model; } catch (_) {}
  return { ms, model, preview: res.text.slice(0, 200) };
}

/** 带超时的 fetch。Service Worker 里 AbortController 可用。 */
async function fetchWithTimeout(url, init, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  let resp;
  try {
    const r = await fetch(url, Object.assign({}, init, { signal: ctl.signal }));
    resp = { status: r.status, ok: r.ok, text: await r.text() };
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === 'AbortError') {
      throw new Error('请求超时（' + Math.round(timeoutMs / 1000) + ' 秒）。可以在设置里调大超时，或先测一下网络。');
    }
    throw new Error('网络请求失败：' + String((e && e.message) || e));
  }
  clearTimeout(timer);
  return resp;
}
