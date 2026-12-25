/*
 * 稳定性回归测试（Node，离线）
 *   node tools/test-resilience.cjs
 *
 * 覆盖这次修复里最容易回退的几处「易失效」根因：
 *   1. 多选答案存成 选项原文|||选项原文 时的精确匹配、包含关系的选项不误选
 *   2. AI 猜测不能覆盖官方/手动答案
 *   3. Service Worker 并发写题库不丢数据
 *   4. 两个 frame 同时用相同题号问 AI 不串答案、不同上下文不混批
 *   5. AI 临时 429/5xx 自动重试；单批失败不拖垮整卷其它题
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const S = require('../src/shared.js');

let pass = 0, fail = 0;
const failures = [];
function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); return; }
  fail++; failures.push(name + (extra ? ' → ' + extra : ''));
  console.log('  ✗ ' + name + (extra ? ' → ' + extra : ''));
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(name, a === e, '实际=' + a + ' 期望=' + e);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ================================================================== *
 * 一、shared.js：答案 → 选项
 * ================================================================== */
console.log('\n--- 1. 答案 → 选项：边界与多选原文 ---');
{
  const opts = [
    { label: 'A', text: '是' },
    { label: 'B', text: '不是' },
    { label: 'C', text: '不确定' },
  ];
  eq('多选原文|||原文：包含关系不误选', S.resolveChoice('是|||不是', opts, 'multi'), ['A', 'B']);
  eq('多选原文顺序变化仍命中', S.resolveChoice('不确定|||是', opts, 'multi').slice().sort(), ['A', 'C']);
  const opts2 = [
    { label: 'A', text: '北京上海' },
    { label: 'B', text: '北京' },
  ];
  eq('原文精确命中优先于包含', S.resolveChoice('北京', opts2, 'single'), ['B']);
  eq('多选题不会因为短选项是长选项子串而全选', S.resolveChoice('北京', opts2, 'multi'), ['B']);
  const opts3 = [
    { label: 'A', text: 'DNA复制' },
    { label: 'B', text: '转录' },
    { label: 'C', text: '翻译' },
    { label: 'D', text: '逆转录' },
  ];
  eq('DNA 这种英文文本答案不被拆成选项字母 D/N/A', S.resolveChoice('DNA', opts3, 'single'), ['A']);
  eq('空格分隔的多选字母 A、C', S.resolveChoice('A、C', opts3, 'multi'), ['A', 'C']);
  eq('非法字母 N 不冒充选项', S.resolveChoice('AN', opts3, 'multi'), []);
}

/* ================================================================== *
 * 二、shared.js：题库来源优先级
 * ================================================================== */
console.log('\n--- 2. 题库来源优先级 ---');
{
  let items = S.bankPut({}, '测试题目：来源优先级', 'A', { source: 'official', type: 'single' });
  items = S.bankPut(items, '测试题目：来源优先级', 'B', { source: 'ai', type: 'single' });
  let item = items[Object.keys(items)[0]];
  eq('AI 猜测不能覆盖官方答案', item.a, 'A');
  eq('冲突仍被记录', [item.conflict.prev, item.conflict.prevSource, item.conflict.incoming], ['A', 'official', 'B']);
  items = S.bankPut(items, '测试题目：来源优先级', 'C', { source: 'manual', type: 'single' });
  item = items[Object.keys(items)[0]];
  eq('人工导入可以纠正官方答案', item.a, 'C');
  items = S.bankPut(items, '测试题目：来源优先级', 'D', { source: 'ai' });
  item = items[Object.keys(items)[0]];
  eq('人工导入后 AI 仍不能覆盖', item.a, 'C');
}

/* ================================================================== *
 * 三、bg.js（VM + mock chrome）
 * ================================================================== */
const bgSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'bg.js'), 'utf8');

function createBg(fetchImpl) {
  const store = { config: { ai: { enabled: true, apiKey: 'test-key', baseUrl: 'http://mock.local', model: 'mock-model', timeoutMs: 5000, visionTimeoutMs: 5000 } } };
  const listeners = [];
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const cloneObj = (o) => clone(o);
  const context = {
    console: { log() {}, warn() {}, error() {} },
    setTimeout, clearTimeout, Promise, URL, AbortController, Uint8Array, TextDecoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    fetch: (...args) => fetchImpl(...args),
    chrome: {
      runtime: {
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener(fn) { listeners.push(fn); } },
        getManifest: () => ({ version: 'test' }),
        openOptionsPage() {},
        getURL: (p) => p,
      },
      storage: {
        local: {
          async get(keys) {
            await sleep(2);
            const out = {};
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) if (Object.prototype.hasOwnProperty.call(store, k)) out[k] = cloneObj(store[k]);
            return out;
          },
          async set(obj) {
            await sleep(3);
            for (const k of Object.keys(obj)) store[k] = cloneObj(obj[k]);
          },
        },
      },
      action: { async setBadgeText() {}, async setBadgeBackgroundColor() {} },
      tabs: { create() {}, async captureVisibleTab() { throw new Error('not used'); } },
    },
  };
  context.self = context;
  context.globalThis = context;
  context.importScripts = () => { context.CXHShared = S; };
  vm.createContext(context);
  vm.runInContext(bgSrc, context, { filename: 'src/bg.js' });
  const call = (type, payload) => new Promise((resolve) => {
    const ret = listeners[0]({ type, payload }, {}, (res) => resolve(res));
    if (ret !== true) resolve({ ok: false, error: 'listener did not keep channel open' });
  });
  return { call, store };
}

function mockResponse(status, bodyObjOrText, headers) {
  const text = typeof bodyObjOrText === 'string' ? bodyObjOrText : JSON.stringify(bodyObjOrText);
  return {
    status, ok: status >= 200 && status < 300,
    headers: { get: (k) => (headers && headers[k.toLowerCase()]) || null },
    async text() { return text; },
  };
}
function answerFromRequest(body, mapFn) {
  const content = String(body.messages[1].content);
  const ids = [];
  let m; const re = /【题 ([^】]+)】/g;
  while ((m = re.exec(content))) ids.push(m[1]);
  const answers = ids.map((id) => ({ id, answer: mapFn(content, id) }));
  return { model: body.model, choices: [{ message: { content: JSON.stringify({ answers }) } }], usage: { prompt_tokens: 10, completion_tokens: 2 } };
}

(async () => {
  console.log('\n--- 3. 后台：并发写题库不丢数据 ---');
  {
    const bg = createBg(async () => mockResponse(200, {}));
    const putAll = [];
    for (let i = 0; i < 24; i++) putAll.push(bg.call('CXH_BANK_PUT', { stem: '并发写入测试题目编号' + i + '内容', answer: String(i), meta: { source: 'ai' } }));
    const res = await Promise.all(putAll);
    ok('24 个并发写入全部成功返回', res.every((r) => r && r.ok), JSON.stringify(res.filter((r) => !r.ok).slice(0, 2)));
    const bank = bg.store.bank;
    eq('题库里 24 条一条不少（旧实现会互相覆盖）', Object.keys(bank.items).length, 24);
  }

  console.log('\n--- 4. 后台：同题号不同 frame 不串答案 / 不同上下文不混批 ---');
  {
    const seen = [];
    const bg = createBg(async (url, init) => {
      const body = JSON.parse(init.body);
      seen.push(body);
      return mockResponse(200, answerFromRequest(body, (content) => (content.includes('数学题') ? 'A' : 'B')));
    });
    const r1 = bg.call('CXH_AI_ANSWER', { questions: [{ id: 'q1', type: 'single', stem: '数学题一', options: [] }], context: { chapter: '数学' } });
    const r2 = bg.call('CXH_AI_ANSWER', { questions: [{ id: 'q1', type: 'single', stem: '语文题一', options: [] }], context: { chapter: '语文' } });
    const [a, b] = await Promise.all([r1, r2]);
    ok('两个请求都成功', a.ok && b.ok);
    eq('数学请求拿到自己的 A', a.data.answers.q1, 'A');
    eq('语文请求拿到自己的 B（同题号没被去重丢掉）', b.data.answers.q1, 'B');
    ok('上下文不同分成两次请求', seen.length === 2, '实际 ' + seen.length + ' 次');
  }
  {
    const bg = createBg(async (url, init) => {
      const body = JSON.parse(init.body);
      return mockResponse(200, answerFromRequest(body, (content, id) => (id === '1' ? 'A' : 'C')));
    });
    const r1 = bg.call('CXH_AI_ANSWER', { questions: [{ id: 'q0', type: 'single', stem: '第一题内容', options: [] }], context: { chapter: '同一章' } });
    const r2 = bg.call('CXH_AI_ANSWER', { questions: [{ id: 'q0', type: 'single', stem: '第二题内容', options: [] }], context: { chapter: '同一章' } });
    const [a, b] = await Promise.all([r1, r2]);
    eq('同上下文同题号，第一帧拿到 A', a.data.answers.q0, 'A');
    eq('同上下文同题号，第二帧拿到 C', b.data.answers.q0, 'C');
  }

  console.log('\n--- 5. 后台：瞬时 429 自动重试 ---');
  {
    let n = 0;
    const bg = createBg(async (url, init) => {
      n++;
      if (n === 1) return mockResponse(429, { error: { message: 'rate limited' } }, { 'retry-after': '0' });
      const body = JSON.parse(init.body);
      return mockResponse(200, answerFromRequest(body, () => 'D'));
    });
    const r = await bg.call('CXH_AI_ANSWER', { questions: [{ id: 'q1', type: 'single', stem: '重试题', options: [] }], context: {} });
    ok('重试后请求成功', r && r.ok, JSON.stringify(r));
    eq('答案正确返回', r && r.data && r.data.answers.q1, 'D');
    eq('第一次 429 后又请求了一次', n, 2);
  }

  console.log('\n--- 6. 后台：41 题分块，第一块失败不影响第二块 ---');
  {
    let calls = 0;
    const bg = createBg(async (url, init) => {
      calls++;
      if (calls === 1) return mockResponse(400, { error: { message: 'bad request' } });
      const body = JSON.parse(init.body);
      return mockResponse(200, answerFromRequest(body, (content) => (content.includes('题号40') || content.includes('第41题') ? 'B' : 'A')));
    });
    const questions = [];
    for (let i = 0; i < 41; i++) questions.push({ id: 'id' + i, type: 'single', stem: '第' + (i + 1) + '题 填充内容', options: [] });
    const r = await bg.call('CXH_AI_ANSWER', { questions, context: {} });
    ok('一块失败后整体仍返回成功（不再整卷 reject）', r && r.ok, JSON.stringify(r && r.error));
    ok('第二块的第 41 题答案保留，失败块不返回假答案', !!(r && r.data && r.data.answers && r.data.answers.id40 === 'B' && r.data.answers.id39 === undefined),
      JSON.stringify(r && r.data && r.data.answers));
    eq('失败块只发一次（400 非瞬时错误不重试），成功块一次', calls, 2);
    ok('失败块的错误随结果上报', !!(r && r.data && r.data.errors && r.data.errors.length === 1), JSON.stringify(r && r.data && r.data.errors));
  }

  console.log('\n========================================');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (failures.length) { console.log('失败项：'); failures.forEach((f) => console.log('  - ' + f)); }
  console.log('========================================');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
