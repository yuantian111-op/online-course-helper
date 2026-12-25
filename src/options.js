/*
 * 学习通课程助手 —— 设置页逻辑
 * 依赖 src/shared.js（提供 DEFAULTS / mergeDeep）
 */
(function () {
  'use strict';
  const S = window.CXHShared;

  const $ = (id) => document.getElementById(id);

  function send(type, payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, payload }, (res) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message || '扩展后台无响应'));
        if (!res) return reject(new Error('扩展后台无响应'));
        if (!res.ok) return reject(new Error(res.error || '未知错误'));
        resolve(res.data);
      });
    });
  }

  function showMsg(el, text, kind) {
    el.className = 'msg show ' + (kind || 'info');
    el.textContent = text;
  }
  function hideMsg(el) { el.className = 'msg'; }

  let cfg = null;

  /* ------------------------------------------------------------------ *
   * DOM ↔ config 映射
   * ------------------------------------------------------------------ */
  const BINDINGS = [
    // [元素 id, 配置路径, 类型]
    ['enabled', 'enabled', 'bool'],
    ['ui-panel', 'ui.panel', 'bool'],

    ['ai-enabled', 'ai.enabled', 'bool'],
    ['ai-baseUrl', 'ai.baseUrl', 'text'],
    ['ai-apiKey', 'ai.apiKey', 'text'],
    ['ai-model', 'ai.model', 'text'],
    ['ai-vision', 'ai.vision', 'bool'],
    ['ai-visionModel', 'ai.visionModel', 'text'],
    ['ai-visionTimeout', 'ai.visionTimeoutMs', 'sec'],
    ['ai-timeout', 'ai.timeoutMs', 'sec'],
    ['ai-maxTokens', 'ai.maxTokens', 'num'],

    ['v-autoPlay', 'video.autoPlay', 'bool'],
    ['v-keepPlaying', 'video.keepPlaying', 'bool'],
    ['v-antiBlur', 'video.antiBlur', 'bool'],
    ['v-autoNext', 'video.autoNext', 'bool'],
    ['v-autoNextForce', 'video.autoNextForce', 'bool'],
    ['v-rate', 'video.playbackRate', 'float'],
    ['v-silenceMode', 'video.silenceMode', 'text'],
    ['v-popupQuiz', 'video.popupQuiz', 'text'],
    ['v-nextDelay', 'video.nextDelayMs', 'num'],

    ['q-autoFill', 'quiz.autoFill', 'bool'],
    ['q-autoSubmit', 'quiz.autoSubmit', 'bool'],
    ['q-submitAll', 'quiz.submitOnlyWhenAllAnswered', 'bool'],
    ['q-skipAnswered', 'quiz.skipAnswered', 'bool'],
    ['q-fuzzy', 'quiz.fuzzyThreshold', 'float'],
    ['q-learn', 'quiz.learnFromAi', 'bool'],
    ['q-delayMin', 'quiz.perQuestionDelayMs.0', 'num'],
    ['q-delayMax', 'quiz.perQuestionDelayMs.1', 'num'],
  ];

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }

  function setPath(obj, path, value) {
    const parts = path.split('.');
    let cur = obj;
    for (let i = 0; i < parts.length - 1; i++) {
      const k = parts[i];
      if (cur[k] == null || typeof cur[k] !== 'object') {
        cur[k] = /^\d+$/.test(parts[i + 1]) ? [] : {};
      }
      cur = cur[k];
    }
    cur[parts[parts.length - 1]] = value;
  }

  function toForm() {
    for (const [id, path, kind] of BINDINGS) {
      const el = $(id);
      if (!el) continue;
      const v = getPath(cfg, path);
      if (kind === 'bool') el.checked = !!v;
      else if (kind === 'sec') el.value = Math.round((v || 60000) / 1000);
      else if (kind === 'float' || kind === 'num') el.value = v == null ? '' : v;
      else el.value = v == null ? '' : v;
    }

    const order = (cfg.quiz && cfg.quiz.answerSourceOrder) || ['bank', 'ai'];
    $('q-src-bank').checked = order.includes('bank');
    $('q-src-ai').checked = order.includes('ai');

    try { $('ver').textContent = 'v' + chrome.runtime.getManifest().version; } catch (_) {}
  }

  function fromForm() {
    const out = JSON.parse(JSON.stringify(cfg));
    for (const [id, path, kind] of BINDINGS) {
      const el = $(id);
      if (!el) continue;
      let v;
      if (kind === 'bool') v = el.checked;
      else if (kind === 'sec') v = Math.max(10, Math.min(600, parseInt(el.value, 10) || 90)) * 1000;
      else if (kind === 'num') v = parseInt(el.value, 10);
      else if (kind === 'float') v = parseFloat(el.value);
      else v = el.value;

      if ((kind === 'num' || kind === 'float') && (v === undefined || Number.isNaN(v))) continue;
      setPath(out, path, v);
    }

    // 答案来源顺序
    const order = [];
    if ($('q-src-bank').checked) order.push('bank');
    if ($('q-src-ai').checked) order.push('ai');
    out.quiz.answerSourceOrder = order.length ? order : ['bank', 'ai'];

    // 延迟区间保证 min<=max
    const d = out.quiz.perQuestionDelayMs;
    if (!Array.isArray(d) || d.length < 2) out.quiz.perQuestionDelayMs = [420, 900];
    else {
      if (d[0] > d[1]) { const t = d[0]; d[0] = d[1]; d[1] = t; }
    }

    // 速度兜底
    out.video.playbackRate = Math.max(1, Math.min(4, out.video.playbackRate || 2));

    // 地址兜底
    out.ai.baseUrl = String(out.ai.baseUrl || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
    out.ai.model = String(out.ai.model || 'deepseek-chat').trim();
    out.ai.apiKey = String(out.ai.apiKey || '').trim();

    return out;
  }

  /* ------------------------------------------------------------------ *
   * 保存 / 读取
   * ------------------------------------------------------------------ */
  const saveState = $('save-state');

  /**
   * 自定义 AI 接口（中转站 / 本地模型）需要运行时申请该域名的 host 权限，
   * 否则 service worker 里的 fetch 会被 CORS 拦住 —— 设置页能填地址，
   * 但答题时永远"网络请求失败"。
   * DeepSeek 官方已在 manifest 里授权，contains 返回 true，不会弹框。
   */
  async function ensureAiHostPermission() {
    try {
      if (!chrome.permissions || !chrome.permissions.request) return true;
      const base = String(($('ai-baseUrl') && $('ai-baseUrl').value) || '').trim();
      if (!base) return true;
      const origin = new URL(base).origin + '/*';
      const has = await chrome.permissions.contains({ origins: [origin] });
      if (has) return true;
      return await chrome.permissions.request({ origins: [origin] });
    } catch (_) {
      return false;
    }
  }

  async function save(quiet) {
    try {
      const patch = fromForm();
      if (!quiet && patch.ai && patch.ai.enabled) {
        // 只在用户明确点「保存」时申请，避免每次勾开关都弹权限框
        await ensureAiHostPermission();
      }
      cfg = await send('CXH_SET_CONFIG', patch);
      toForm();
      saveState.textContent = '已保存 ' + new Date().toLocaleTimeString('zh-CN', { hour12: false });
      if (!quiet) {
        saveState.textContent += '（学习通页面需要刷新一次才生效）';
      }
      return true;
    } catch (e) {
      saveState.textContent = '保存失败：' + e.message;
      return false;
    }
  }

  async function load() {
    cfg = await send('CXH_GET_CONFIG');
    toForm();
    saveState.textContent = '';
  }

  /* ------------------------------------------------------------------ *
   * 题库
   * ------------------------------------------------------------------ */
  async function refreshStats() {
    try {
      const st = await send('CXH_BANK_STATS');
      $('s-total').textContent = st.total;
      $('s-ai').textContent = st.ai;
      $('s-manual').textContent = st.manual + st.imported;
      $('s-conflict').textContent = st.conflict;
    } catch (e) {
      showMsg($('bank-msg'), '读取题库统计失败：' + e.message, 'err');
    }
  }

  async function exportBank() {
    try {
      const bank = await send('CXH_BANK_GET');
      const json = JSON.stringify(bank, null, 2);
      $('bank-text').value = json;
      showMsg($('bank-msg'), '已导出 ' + Object.keys(bank.items || {}).length + ' 条。内容已填到下面的文本框，全选复制即可备份。', 'ok');
      try {
        const blob = new Blob([json], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        const d = new Date();
        const stamp = d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
        a.download = 'chaoxing-bank-' + stamp + '.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 3000);
      } catch (_) { /* 下载失败也不影响文本框里的内容 */ }
    } catch (e) {
      showMsg($('bank-msg'), '导出失败：' + e.message, 'err');
    }
  }

  async function importBank(mode) {
    const raw = $('bank-text').value.trim();
    if (!raw) { showMsg($('bank-msg'), '文本框是空的，先把 JSON 粘进来。', 'err'); return; }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      showMsg($('bank-msg'), 'JSON 解析失败：' + e.message, 'err');
      return;
    }
    // 允许直接把某一条的 items 贴进来，或者贴一个「题干→答案」的简单对象
    let items = parsed.items;
    if (!items && parsed.bank && parsed.bank.items) items = parsed.bank.items;
    if (!items && typeof parsed === 'object') {
      const looksLikeSimple = Object.keys(parsed).every((k) => typeof parsed[k] === 'string');
      if (looksLikeSimple) {
        items = {};
        for (const k of Object.keys(parsed)) {
          const key = S.questionKey(k);
          items[key] = { q: k, n: S.norm(k), a: parsed[k], source: 'import', ts: Date.now() };
        }
      }
    }
    if (!items || typeof items !== 'object') {
      showMsg($('bank-msg'), '没找到题库数据。需要有 items 字段，或者直接是「题干: 答案」的对象。', 'err');
      return;
    }
    try {
      const r = await send('CXH_BANK_IMPORT', { items, mode: mode || 'merge' });
      showMsg($('bank-msg'), '导入完成：新增 ' + r.added + ' 条，覆盖 ' + r.updated + ' 条，现有 ' + r.total + ' 条。', 'ok');
      refreshStats();
    } catch (e) {
      showMsg($('bank-msg'), '导入失败：' + e.message, 'err');
    }
  }

  async function clearBank() {
    if (!confirm('确定清空全部题库？这个操作不能撤销。建议先「导出 JSON」备份。')) return;
    try {
      await send('CXH_BANK_CLEAR');
      showMsg($('bank-msg'), '题库已清空。', 'ok');
      refreshStats();
    } catch (e) {
      showMsg($('bank-msg'), '清空失败：' + e.message, 'err');
    }
  }

  /* ------------------------------------------------------------------ *
   * 测试连接
   * ------------------------------------------------------------------ */
  async function testAi() {
    const btn = $('btn-test');
    const msg = $('test-msg');
    btn.disabled = true;
    $('test-state').textContent = '正在请求…';
    hideMsg(msg);
    try {
      const patch = fromForm();
      const allowed = await ensureAiHostPermission();
      if (!allowed) throw new Error('没有获得该接口域名的访问权限（浏览器弹窗里点「允许」后再试）');
      const r = await send('CXH_AI_TEST', { ai: patch.ai });
      showMsg(msg, '连接成功 ✓\n模型：' + r.model + '\n耗时：' + r.ms + ' ms\n返回：' + r.preview, 'ok');
      $('test-state').textContent = '';
    } catch (e) {
      showMsg(msg, '连接失败 ✗\n' + e.message, 'err');
      $('test-state').textContent = '';
    } finally {
      btn.disabled = false;
    }
  }

  /**
   * 测试截图：直接对当前活动标签页截一张，看能不能拿到图。
   * 截图失败一般是① 页面不是 http(s)（chrome:// 之类）② 窗口最小化。
   * 这只是自检，不发请求、不花钱。
   */
  async function testVision() {
    const btn = $('btn-vision-test');
    const msg = $('vision-msg');
    const st = $('vision-test-state');
    btn.disabled = true;
    st.textContent = '正在截图…';
    hideMsg(msg);
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs[0];
      if (!tab) throw new Error('没有活动标签页');
      if (!/^https?:/i.test(tab.url || '')) throw new Error('当前页面不是普通网页（' + String(tab.url || '').slice(0, 40) + '），换一个课程页再测');
      const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: 'jpeg', quality: 70 });
      if (!dataUrl) throw new Error('没有拿到图片');
      const kb = Math.round(dataUrl.length / 1024);
      showMsg(msg, '截图成功 ✓\n当前页面：' + String(tab.title || '').slice(0, 40) +
        '\n图片大小：约 ' + kb + ' KB（JPEG）\n\n说明：视觉答题时还会按题目区域裁剪并缩放到长边 1280，实际每张约 120~200 KB。', 'ok');
      st.textContent = '';
    } catch (e) {
      showMsg(msg, '截图失败 ✗\n' + e.message, 'err');
      st.textContent = '';
    } finally {
      btn.disabled = false;
    }
  }

  /* ------------------------------------------------------------------ *
   * 事件
   * ------------------------------------------------------------------ */
  function bind() {
    $('btn-save').addEventListener('click', () => save(false));
    $('btn-reload').addEventListener('click', () => { load().then(refreshStats); });
    $('btn-test').addEventListener('click', testAi);
    $('btn-vision-test').addEventListener('click', testVision);
    $('btn-export').addEventListener('click', exportBank);
    $('btn-import').addEventListener('click', () => importBank('replace'));
    $('btn-import-merge').addEventListener('click', () => importBank('merge'));
    $('btn-clear').addEventListener('click', clearBank);

    // 开关变化立刻存（只存开关类，不存文本框，避免打字中途触发校验）
    document.querySelectorAll('input[type=checkbox]').forEach((el) => {
      el.addEventListener('change', () => save(true));
    });
    document.querySelectorAll('select').forEach((el) => {
      el.addEventListener('change', () => save(true));
    });

    // Ctrl+S
    window.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        save(false);
      }
    });
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */
  (async function init() {
    bind();
    try {
      await load();
      await refreshStats();
    } catch (e) {
      saveState.textContent = '初始化失败：' + e.message;
    }
    if (location.search.includes('first=1')) {
      showMsg($('test-msg'), '第一次使用：\n1. 先在下面「AI 答题」里填 API Key 并点「测试连接」\n2. 本插件的核心开关在右下角浮动面板上\n3. 「自动提交」默认关闭，建议先手动核对答案再打开', 'info');
      $('test-msg').classList.add('show');
    }
  })();
})();
