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

/**
 * 题库写入串行化。
 * 一次答题可能有多个 frame 同时回写答案（AI 回写、视觉降级、人工回收），
 * 旧实现各自 getBank → 修改 → set，两个写入交错时后写的会把先写的整段覆盖。
 * 所有「读-改-写」都排进同一条链，保证一次只有一个人改 bank。
 */
let bankWriteChain = Promise.resolve();
function withBankLock(fn) {
  const run = bankWriteChain.then(fn, fn);
  bankWriteChain = run.then(() => undefined, () => undefined);
  return run;
}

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
let batchSeq = 0;

async function aiAnswerBatched(questions, context) {
  return new Promise((resolve, reject) => {
    batchQueue.push({ seq: ++batchSeq, questions, context: context || {}, resolve, reject });
    if (batchTimer) clearTimeout(batchTimer);
    batchTimer = setTimeout(flushBatch, BATCH_WINDOW_MS);
  });
}

async function flushBatch() {
  batchTimer = null;
  const queue = batchQueue;
  batchQueue = [];
  if (!queue.length) return;

  /*
   * 每个调用方的题号只在它自己的 frame 里唯一（大量页面用 q0/q1/1/2）。
   * 以前把所有请求按 id 合并去重，两个 frame 同时问「q0」时后一个会被丢掉，
   * 或者拿到前一个 frame 的答案。现在：
   *   1. 每批发给模型的题号重排为 1..N，结果按块内位置映射回各自请求的原始 id；
   *   2. 只把上下文相同的请求合批，避免课程/章节串线；
   *   3. 分批请求，某一批重试后仍失败只影响那一批的题，不再整批 reject 把
   *      其它已经成功的题一起扔掉。
   */
  for (const req of queue) {
    req.answers = {};
    req.errors = [];
    req.usage = null;
    req.model = null;
    req.raw = '';
    req.successChunks = 0;
  }

  const groups = new Map();
  for (const req of queue) {
    let key;
    try { key = JSON.stringify(req.context || {}); } catch (_) { key = '{}'; }
    if (!groups.has(key)) groups.set(key, { context: req.context || {}, reqs: [] });
    groups.get(key).reqs.push(req);
  }

  for (const group of groups.values()) {
    const wire = [];
    for (const req of group.reqs) {
      (req.questions || []).forEach((q, qi) => {
        wire.push({ q, origId: String(q.id), req });
      });
    }
    for (let i = 0; i < wire.length; i += BATCH_MAX) {
      const chunk = wire.slice(i, i + BATCH_MAX);
      if (!chunk.length) continue;
      try {
        // 每次发给模型的题号都用 1..N：既在不同调用方之间隔离，
        // 又兼容模型不按 id 而按 "1.A 2.B" 顺序作答的退化解析。
        const payload = chunk.map((x, idx) => Object.assign({}, x.q, { id: String(idx + 1) }));
        const res = await aiAnswerOnce(payload, group.context);
        for (let k = 0; k < chunk.length; k++) {
          const item = chunk[k];
          const a = res && res.answers ? res.answers[String(k + 1)] : null;
          if (a != null && a !== '') {
            item.req.answers[item.origId] = a;
          }
        }
        for (const req of new Set(chunk.map((x) => x.req))) {
          req.successChunks++;
          if (res && res.usage) req.usage = res.usage;
          if (res && res.model) req.model = res.model;
          if (res && res.raw) req.raw += res.raw;
        }
      } catch (e) {
        const msg = String((e && e.message) || e);
        for (const req of new Set(chunk.map((x) => x.req))) req.errors.push(new Error(msg));
      }
    }
  }

  for (const req of queue) {
    if (req.successChunks > 0 || !req.questions || !req.questions.length) {
      req.resolve({
        answers: req.answers,
        usage: req.usage,
        model: req.model,
        raw: String(req.raw || '').slice(0, 3000),
        errors: req.errors.map((e) => e.message),
      });
    } else {
      req.reject(req.errors[req.errors.length - 1] || new Error('AI 请求失败'));
    }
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

  /**
   * 截当前标签页的可见区域。
   *
   * 为什么必须在后台：content script 没有 tabs.captureVisibleTab 的权限；
   * 而且这个 API 只认窗口 id，必须在扩展的后台上下文里调。
   *
   * 频率限制：Chrome 对 captureVisibleTab 有配额（大约每秒 2 次），
   * 调用方必须自己留间隔，这里只做一次退避重试，
   * 剩下的额度问题交给调用方（vision.js 每张之间 sleep 320ms）。
   */
  async CXH_CAPTURE_TAB(payload, sender) {
    const winId = (sender && sender.tab && sender.tab.windowId != null) ? sender.tab.windowId : null;
    const opts = { format: 'jpeg', quality: 90 };
    const grab = async (id) => (id != null
      ? chrome.tabs.captureVisibleTab(id, opts)
      : chrome.tabs.captureVisibleTab(opts));
    let dataUrl;
    try {
      dataUrl = await grab(winId);
    } catch (e1) {
      await new Promise((r) => setTimeout(r, 650));
      try {
        dataUrl = await grab(winId);
      } catch (e2) {
        throw new Error('截图失败：' + String((e2 && e2.message) || e2));
      }
    }
    if (!dataUrl || dataUrl.indexOf('data:image/') !== 0) throw new Error('截图返回的不是图片');
    return { dataUrl };
  },

  /**
   * 代取字体文件的原始字节。
   *
   * 为什么必须走后台：.font-cxsecret 的 @font-face 几乎都指向
   * https://p.cache.chaoxing.com/... 或别的子域，content script 里 fetch
   * 会被页面的 CORS 策略拦掉（no-cors 又读不到内容）。后台有 host_permissions，
   * 不受页面 CORS 限制，把字节转 base64 传回去即可。
   */
  async CXH_FONT_FETCH(payload) {
    const { url } = payload || {};
    if (!url) throw new Error('缺少字体地址');
    let u;
    try { u = new URL(url); } catch (_) { throw new Error('字体地址不合法：' + url); }
    if (!/^https?:$/.test(u.protocol)) throw new Error('只允许 http(s) 字体地址');
    if (!/(^|\.)(chaoxing|zhihuishu)\.com$/i.test(u.hostname)) {
      throw new Error('字体域名不在白名单内：' + u.hostname);
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15000);
    let r;
    try {
      r = await fetch(u.href, { credentials: 'include', signal: ctl.signal });
    } catch (e) {
      clearTimeout(timer);
      throw new Error('取字体失败：' + String((e && e.message) || e));
    }
    clearTimeout(timer);
    if (!r.ok) throw new Error('取字体失败：HTTP ' + r.status);
    const buf = await r.arrayBuffer();
    if (!buf || buf.byteLength < 100) throw new Error('字体内容过短（' + (buf ? buf.byteLength : 0) + ' 字节）');
    if (buf.byteLength > 5 * 1024 * 1024) throw new Error('字体超过 5MB，已放弃');
    let bin = '';
    const bytes = new Uint8Array(buf);
    const CH = 0x8000;
    for (let i = 0; i < bytes.length; i += CH) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
    }
    return { b64: btoa(bin), size: buf.byteLength, url: u.href };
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
    return withBankLock(async () => {
      const bank = await getBank();
      const before = Object.keys(bank.items).length;
      bank.items = S.bankPut(bank.items, stem, answer, meta);
      bank.savedAt = Date.now();
      await chrome.storage.local.set({ bank });
      invalidateBankCache();
      return { total: Object.keys(bank.items).length, added: Object.keys(bank.items).length > before };
    });
  },

  async CXH_BANK_IMPORT(payload) {
    const { items, mode } = payload || {};
    if (!items || typeof items !== 'object') throw new Error('导入内容不是合法对象');
    return withBankLock(async () => {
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
    });
  },

  async CXH_BANK_GET() {
    const bank = await getBank();
    return bank;
  },

  async CXH_BANK_CLEAR() {
    return withBankLock(async () => {
      await chrome.storage.local.set({ bank: { version: 1, items: {}, savedAt: Date.now() } });
      invalidateBankCache();
      return { total: 0 };
    });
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

  /**
   * 视觉答题：把题目截图发给多模态模型。
   * 图片走 dataURL，跟文本一起塞进 OpenAI 兼容的 content 数组。
   */
  async CXH_AI_VISION_ANSWER(payload) {
    const { questions, context } = payload || {};
    if (!Array.isArray(questions) || !questions.length) throw new Error('没有要识别的题目');
    if (questions.length > 12) throw new Error('一次最多 12 道题（图片请求很贵）');
    return aiVisionAnswer(questions, context || {});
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
      await withBankLock(async () => {
        const bank = await getBankCached();
        bank.savedAt = Date.now();
        await chrome.storage.local.set({ bank });
      });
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
  let res = await fetchWithRetries(url, makeInit, ai.timeoutMs || 90000, 'AI 接口');
  // 不是所有 OpenAI 兼容端点都支持 response_format；400 且提示到这个字段时
  // 去掉它重发一次。中转站/本地模型很常见，否则 AI 答题会直接整段失效。
  if (res.status === 400 && /response_format|json_object/i.test(res.text || '')) {
    delete body.response_format;
    res = await fetchWithRetries(url, makeInit, ai.timeoutMs || 90000, 'AI 接口');
  }

  let json;
  try {
    json = JSON.parse(res.text);
  } catch (_) {
    if (res.status !== 200) {
      throw new Error('AI 接口报错 ' + res.status + '（' + String(res.text || '').trim().slice(0, 120) + '）');
    }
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
    resp = { status: r.status, ok: r.ok, headers: r.headers, text: await r.text() };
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

/* ------------------------------------------------------------------ *
 * 临时故障重试
 * 网关 429/5xx、连接被重置、请求超时都是瞬时的：以前一次失败就整批题空白，
 * 用户只看到「AI 没给答案」。这里对瞬时错误退避重试两次；401/403/400 这类
 * 配置或请求错误不重试，直接报出来。
 * ------------------------------------------------------------------ */
const AI_RETRY_DELAYS = [600, 1800];
function sleepMs(ms) { return new Promise((r) => setTimeout(r, ms)); }
function retryAfterMs(res) {
  try {
    const h = res && res.headers && typeof res.headers.get === 'function' ? res.headers.get('retry-after') : null;
    if (!h) return 0;
    const sec = Number(h);
    if (isFinite(sec)) return Math.max(0, sec * 1000);
    const at = Date.parse(h);
    return isFinite(at) ? Math.max(0, at - Date.now()) : 0;
  } catch (_) { return 0; }
}
function isTransientStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}
async function fetchWithRetries(url, makeInit, timeoutMs, label) {
  let lastErr = null;
  for (let attempt = 0; attempt <= AI_RETRY_DELAYS.length; attempt++) {
    let res;
    try {
      res = await fetchWithTimeout(url, makeInit(), timeoutMs);
    } catch (e) {
      lastErr = e;
      if (attempt < AI_RETRY_DELAYS.length) {
        await sleepMs(AI_RETRY_DELAYS[attempt]);
        continue;
      }
      throw e;
    }
    if (isTransientStatus(res.status) && attempt < AI_RETRY_DELAYS.length) {
      const wait = Math.min(10000, Math.max(AI_RETRY_DELAYS[attempt], retryAfterMs(res)));
      lastErr = new Error((label || '接口') + '暂时不可用（HTTP ' + res.status + '）');
      await sleepMs(wait);
      continue;
    }
    return res;
  }
  throw lastErr || new Error((label || '接口') + '请求失败');
}

/* ================================================================== *
 * 视觉答题：把题目截图直接发给多模态模型
 *
 * 提示词要点（不是随便写的，每条都对应一个真实翻车点）：
 *   1. 明确告诉它「每张图就是一道题的完整区域」，否则它会去描述页面 UI；
 *   2. 强制只输出 JSON，且不写解析 —— 写了会挤掉 token，最后几题被截断；
 *   3. 判断题要「对/错」不要「A/B」：不同模板的 A/B 含义相反；
 *   4. 多选题字母升序直接拼接，不要逗号 —— 匹配器只认连续字母；
 *   5. 明确告诉它「图里有乱码/方框就按图形判断」，这是 font-cxsecret 场景的关键。
 * ================================================================== */
async function aiVisionAnswer(questions, context) {
  const cfg = await getConfig();
  const ai = cfg.ai || {};
  if (!ai.enabled) throw new Error('AI 答题没打开，请到插件设置里启用');
  if (!ai.apiKey) throw new Error('还没填 API Key，请到插件设置里填写');
  if (ai.vision === false) throw new Error('设置里关掉了「看图答题」');

  const ctxv = context || {};
  const base = String(ai.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');
  const url = base + '/chat/completions';
  const model = String(ai.visionModel || ai.model || 'deepseek-chat').trim();

  const sys = [
    '你是一名严谨的学科老师，正在替学生完成一份课程测验。',
    '用户会给你若干张图片，每张图片就是一道题的完整区域（题干 + 选项）。',
    '请逐题给出你认为正确的答案。',
    '',
    '规则：',
    '1. 单选题：只返回一个选项字母，如 "B"。',
    '2. 多选题：返回全部正确选项字母，按升序直接拼接，如 "ACD"，不要加任何分隔符。',
    '3. 判断题：返回「对」或「错」，不要返回 A/B。',
    '4. 填空题：返回填空内容；多个空用 "|||" 分隔，不要写题号、不要带括号。',
    '5. 简答题 / 论述题：不超过 120 字，分点作答。',
    '6. 如果图片里出现了乱码、方块、看不清的字，请按你看到的**图形**判断，不要输出乱码。',
    '7. 拿不准也必须给出最可能的答案，不要留空，不要输出任何解释。',
    '',
    '只输出如下 JSON，不要 markdown 代码块：',
    '{"answers":[{"id":"题号","answer":"答案"}]}',
  ].join('\n');

  const ctxLines = [];
  if (ctxv.course) ctxLines.push('课程：' + ctxv.course);
  if (ctxv.chapter) ctxLines.push('章节：' + ctxv.chapter);
  const head = (ctxLines.length ? ctxLines.join('\n') + '\n\n' : '') +
    '共 ' + questions.length + ' 道题。图片顺序与下面列出的题号顺序一致：\n' +
    questions.map((q, i) => (i + 1) + '. 题号 ' + q.id + '（' + (q.type || 'single') + '）').join('\n');

  const content = [{ type: 'text', text: head }];
  for (const q of questions) {
    content.push({ type: 'text', text: '【下面是题号 ' + q.id + ' 的图片】' });
    content.push({ type: 'image_url', image_url: { url: q.image, detail: 'high' } });
  }

  const body = {
    model,
    messages: [
      { role: 'system', content: sys },
      { role: 'user', content },
    ],
    temperature: 0,
    max_tokens: Math.min(8192, 400 + questions.length * 260),
    stream: false,
  };

  const makeInit = () => ({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + ai.apiKey,
    },
    body: JSON.stringify(body),
  });

  const timeout = ai.visionTimeoutMs || ai.timeoutMs || 120000;
  let res = await fetchWithRetries(url, makeInit, timeout, '视觉接口');
  // 有些 OpenAI 兼容端点不认 response_format / detail:high，报 400 时降级重发一次
  if (res.status === 400 && /response_format|json_object|detail|image_url/i.test(res.text || '')) {
    delete body.response_format;
    for (const q of questions) {
      if (q.image) { /* 保持 dataURL 不变 */ }
    }
    res = await fetchWithRetries(url, makeInit, timeout, '视觉接口');
  }

  let json;
  try {
    json = JSON.parse(res.text);
  } catch (_) {
    if (res.status !== 200) {
      throw new Error('视觉接口报错 ' + res.status + '（' + String(res.text || '').trim().slice(0, 120) + '）');
    }
    throw new Error('视觉接口返回的不是 JSON（HTTP ' + res.status + '）：' + String(res.text).slice(0, 200));
  }
  if (res.status !== 200) {
    const msg = (json && json.error && (json.error.message || json.error.type)) || String(res.text).slice(0, 200);
    throw new Error('视觉接口报错 ' + res.status + '：' + msg);
  }

  const out = json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content;
  if (!out) throw new Error('视觉接口返回里没有 content 字段');

  return {
    answers: S.parseAiAnswers(out, questions.map((q) => ({ id: q.id }))),
    usage: json.usage || null,
    model: json.model || model,
    raw: String(out).slice(0, 2000),
  };
}
