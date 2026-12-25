/*
 * 学习通课程助手 —— 内容脚本公共层
 * 依赖 src/shared.js（必须在其之前加载）。本文件只做三件事：
 *   1. 把纯逻辑层的 API 挂到 window.CXH 上，并补 DOM / chrome 相关能力
 *   2. 与后台通信（配置、题库、AI）
 *   3. 与页面主世界脚本（inject.js）通过 postMessage 通信
 */
(function () {
  'use strict';
  if (window.CXH || !window.CXHShared) return;

  const S = window.CXHShared;
  const CXH = { S };
  window.CXH = CXH;

  // 版本号从 manifest 读，不要硬编码。
  // 硬编码过一次：manifest 已经 1.1.0，日志还在报 v1.0.0，排障时会被当成"装的是旧版"。
  try {
    CXH.VERSION = chrome.runtime.getManifest().version;
  } catch (_) {
    CXH.VERSION = '0.0.0';
  }

  /* 把纯逻辑直接透出来，调用方少写一层 */
  CXH.norm = S.norm;
  CXH.hash = S.hash;
  CXH.similarity = S.similarity;
  CXH.questionKey = S.questionKey;
  CXH.resolveChoice = S.resolveChoice;

  CXH.sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  CXH.rand = (min, max) => min + Math.random() * (max - min);
  CXH.sleepRange = (range) => {
    const a = Array.isArray(range) ? range[0] : 0;
    const b = Array.isArray(range) ? range[1] : a;
    return CXH.sleep(CXH.rand(Math.min(a, b), Math.max(a, b)));
  };

  /* ------------------------------------------------------------------ *
   * 与后台通信
   * ------------------------------------------------------------------ */
  CXH.send = function send(type, payload, opts) {
    // MV3 后台 Service Worker 可能刚好被浏览器回收：第一次 sendMessage 无响应
    // 或返回「message port closed」是瞬时状态，稍等重发一次即可，不该让整题直接没答案。
    // 业务层明确返回的 { ok:false } 不重试（那是配置/参数错误）。
    const maxAttempts = (opts && opts.retries) || 2;
    return new Promise((resolve, reject) => {
      let attempt = 0;
      const attemptOnce = () => {
        attempt++;
        let done = false;
        const retryOrReject = (msg) => {
          if (attempt < maxAttempts) {
            setTimeout(attemptOnce, 180 * attempt);
            return;
          }
          reject(new Error(msg));
        };
        try {
          chrome.runtime.sendMessage({ type, payload }, (res) => {
            done = true;
            const err = chrome.runtime.lastError;
            if (err) return retryOrReject(err.message || '扩展后台无响应');
            if (!res) return retryOrReject('扩展后台无响应（可能刚被浏览器回收，已重试）');
            if (!res.ok) return reject(new Error(res.error || '未知错误'));
            resolve(res.data);
          });
        } catch (e) {
          if (!done) {
            const msg = String((e && e.message) || e);
            // 扩展刚被重载的旧标签页，重发也没有意义
            if (/context invalidated/i.test(msg)) return reject(e);
            retryOrReject(msg);
          }
        }
      };
      attemptOnce();
    });
  };

  /* ------------------------------------------------------------------ *
   * 配置
   * ------------------------------------------------------------------ */
  CXH.config = null;

  CXH.loadConfig = async function loadConfig() {
    try {
      CXH.config = await CXH.send('CXH_GET_CONFIG');
    } catch (e) {
      CXH.log('读取配置失败，用默认值：' + e.message);
      CXH.config = JSON.parse(JSON.stringify(S.DEFAULTS));
    }
    return CXH.config;
  };

  CXH.saveConfig = async function saveConfig(patch) {
    CXH.config = await CXH.send('CXH_SET_CONFIG', patch);
    return CXH.config;
  };

  /**
   * 配置变更要同步到**所有 frame**。
   *
   * 以前只有顶层面板会 dispatch cxh:config，而播放器在子 frame 里 ——
   * 子 frame 的 CXH.config 是加载时缓存的，所以面板上改倍速/防暂停，
   * 子 frame 根本收不到，表现就是"改了没反应，刷新页面才生效"。
   * chrome.storage.onChanged 会在每个 content script 里触发，用它做广播。
   */
  let cfgReloadTimer = null;
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes || !changes.config) return;
      if (cfgReloadTimer) clearTimeout(cfgReloadTimer);
      cfgReloadTimer = setTimeout(async () => {
        cfgReloadTimer = null;
        try {
          await CXH.loadConfig();
          window.dispatchEvent(new CustomEvent('cxh:config', { detail: CXH.config }));
        } catch (_) {}
      }, 120);
    });
  } catch (_) {}

  /* ------------------------------------------------------------------ *
   * 题库（读写都走后台，保证多 frame 下不会互相踩）
   * ------------------------------------------------------------------ */
  CXH.bankLookup = async function bankLookup(stem) {
    const threshold = (CXH.config && CXH.config.quiz && CXH.config.quiz.fuzzyThreshold) || 0.82;
    return CXH.send('CXH_BANK_LOOKUP', { stem, threshold });
  };

  CXH.bankPut = async function bankPut(stem, answer, meta) {
    return CXH.send('CXH_BANK_PUT', { stem, answer, meta });
  };

  /* ------------------------------------------------------------------ *
   * 日志
   * ------------------------------------------------------------------ */
  CXH.logs = [];
  CXH.log = function log() {
    const parts = [];
    for (let i = 0; i < arguments.length; i++) {
      const a = arguments[i];
      if (typeof a === 'string') parts.push(a);
      else {
        try { parts.push(JSON.stringify(a)); } catch (_) { parts.push(String(a)); }
      }
    }
    const line = parts.join(' ');
    const d = new Date();
    const stamp = String(d.getHours()).padStart(2, '0') + ':' +
      String(d.getMinutes()).padStart(2, '0') + ':' +
      String(d.getSeconds()).padStart(2, '0');
    const full = stamp + ' ' + line;
    CXH.logs.push(full);
    const cap = (CXH.config && CXH.config.ui && CXH.config.ui.logLines) || 120;
    if (CXH.logs.length > cap) CXH.logs.splice(0, CXH.logs.length - cap);
    try { console.log('%c[学习通助手]', 'color:#2563eb;font-weight:bold', line); } catch (_) {}
    if (CXH.panel && CXH.panel.onLog) { try { CXH.panel.onLog(full); } catch (_) {} }
    if (CXH.onLogLine) { try { CXH.onLogLine(full); } catch (_) {} }
  };

  /* ------------------------------------------------------------------ *
   * DOM 工具
   * ------------------------------------------------------------------ */
  CXH.text = function text(el) {
    if (!el) return '';
    return String(el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  };

  CXH.firstText = function firstText(root, selectors) {
    for (const sel of selectors) {
      let el = null;
      try { el = root.querySelector(sel); } catch (_) { continue; }
      const t = CXH.text(el);
      if (t) return t;
    }
    return '';
  };

  CXH.qsa = function qsa(root, selectors) {
    const out = [];
    for (const sel of selectors) {
      try {
        root.querySelectorAll(sel).forEach((el) => { if (!out.includes(el)) out.push(el); });
      } catch (_) {}
      if (out.length) return out; // 命中就够，避免把兜底选择器也扫一遍
    }
    return out;
  };

  CXH.waitFor = async function waitFor(target, opts) {
    const o = opts || {};
    const root = o.root || document;
    const timeout = o.timeout == null ? 15000 : o.timeout;
    const interval = o.interval || 200;
    const t0 = Date.now();
    for (;;) {
      let el = null;
      try {
        el = typeof target === 'function' ? target(root) : root.querySelector(target);
      } catch (_) {}
      if (el) return el;
      if (Date.now() - t0 > timeout) return null;
      await CXH.sleep(interval);
    }
  };

  CXH.waitUntil = async function waitUntil(fn, opts) {
    const o = opts || {};
    const timeout = o.timeout == null ? 15000 : o.timeout;
    const interval = o.interval || 250;
    const t0 = Date.now();
    for (;;) {
      let v = false;
      try { v = fn(); } catch (_) {}
      if (v) return v;
      if (Date.now() - t0 > timeout) return null;
      await CXH.sleep(interval);
    }
  };

  /**
   * 真实鼠标事件序列。学习通不少控件是 <a>/<li> 且只在特定事件里改状态，
   * 光 .click() 有时候不生效，所以默认把整串都补上。
   */
  CXH.realClick = function realClick(el) {
    if (!el) return false;
    try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch (_) {}
    let win = window;
    try { win = (el.ownerDocument && el.ownerDocument.defaultView) || window; } catch (_) {}
    let r = { left: 0, top: 0, width: 0, height: 0 };
    try { r = el.getBoundingClientRect(); } catch (_) {}
    const opts = {
      bubbles: true, cancelable: true, view: win, button: 0,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
    };
    try {
      if (typeof win.PointerEvent === 'function') {
        const pOpts = Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true }, opts);
        el.dispatchEvent(new win.PointerEvent('pointerover', pOpts));
        el.dispatchEvent(new win.PointerEvent('pointerenter', pOpts));
        el.dispatchEvent(new win.PointerEvent('pointerdown', pOpts));
        el.dispatchEvent(new win.PointerEvent('pointerup', pOpts));
      }
    } catch (_) {}
    try {
      const M = win.MouseEvent || MouseEvent;
      el.dispatchEvent(new M('mouseover', opts));
      el.dispatchEvent(new M('mousedown', opts));
      try { el.focus && el.focus(); } catch (_) {}
      el.dispatchEvent(new M('mouseup', opts));
      el.dispatchEvent(new M('click', opts));
    } catch (_) {
      try { el.click(); } catch (_) { return false; }
    }
    return true;
  };

  CXH.clickTargetFor = function (el) {
    let cur = el;
    for (let i = 0; i < 8 && cur; i++) {
      try {
        const tag = cur.tagName;
        const role = cur.getAttribute && cur.getAttribute('role');
        const cn = String(cur.className || '');
        if (tag === 'A' || tag === 'BUTTON' || role === 'button' || cur.onclick ||
            /(^|\s)(btn|button|next|prev|cmd)(\s|$)/i.test(cn)) return cur;
      } catch (_) {}
      cur = cur.parentElement;
    }
    return el;
  };

  CXH.deepRoots = function (root, depth) {
    const out = [];
    const d0 = depth || 0;
    const seen = [];
    function walk(scope, depth) {
      if (!scope || depth > 3) return;
      if (seen.indexOf(scope) >= 0) return;
      seen.push(scope);
      out.push(scope);
      let all = [];
      try { all = scope.querySelectorAll('*'); } catch (_) { return; }
      for (const el of all) {
        try { if (el.shadowRoot) walk(el.shadowRoot, depth + 1); } catch (_) {}
      }
      if (scope.querySelectorAll) {
        try {
          for (const f of scope.querySelectorAll('iframe')) {
            try { if (f.contentDocument) walk(f.contentDocument, depth + 1); } catch (_) {}
          }
        } catch (_) {}
      }
    }
    walk(root || document, d0);
    return out;
  };

  /** 设置 input 的值并触发框架能感知到的事件。 */
  CXH.setInputValue = function setInputValue(el, value) {
    if (!el) return false;
    try {
      const proto = el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value');
      if (setter && setter.set) setter.set.call(el, value);
      else el.value = value;
    } catch (_) {
      el.value = value;
    }
    for (const ev of ['input', 'change', 'keyup', 'blur']) {
      try { el.dispatchEvent(new Event(ev, { bubbles: true })); } catch (_) {}
    }
    return true;
  };

  /** 判断元素真的可见（学习通把很多题藏在 display:none 的模板里）。 */
  CXH.visible = function visible(el) {
    if (!el) return false;
    if (!el.getClientRects || el.getClientRects().length === 0) return false;
    let win = window;
    try { win = (el.ownerDocument && el.ownerDocument.defaultView) || window; } catch (_) {}
    const st = win.getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
  };

  /* ------------------------------------------------------------------ *
   * 与页面主世界（inject.js）通信
   * ------------------------------------------------------------------ */
  const pending = new Map();
  let seq = 0;

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d.__cxh !== 'reply') return;
    const cb = pending.get(d.id);
    if (cb) { pending.delete(d.id); cb(d); }
  });

  /** 调用主世界脚本里的能力（例如强制播放、解除暂停守卫）。 */
  CXH.page = function page(action, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      const id = 'r' + (++seq);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('页面脚本无响应：' + action));
      }, timeoutMs || 5000);
      pending.set(id, (d) => {
        clearTimeout(timer);
        if (d.error) reject(new Error(d.error));
        else resolve(d.result);
      });
      try {
        window.postMessage({ __cxh: 'call', id, action, args: args || {} }, '*');
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(e);
      }
    });
  };

  /* ------------------------------------------------------------------ *
   * 页面识别
   * ------------------------------------------------------------------ */
  CXH.pageInfo = function pageInfo() {
    const href = location.href;
    let inIframe = false;
    try { inIframe = window.top !== window.self; } catch (_) { inIframe = true; }
    return {
      href,
      host: location.host,
      path: location.pathname,
      inIframe,
      // 视频课：studentstudy / knowledge cards
      isVideo: /studentstudy|knowledge\/cards|\/mycourse\//i.test(href) || /video/i.test(href),
      // 答题页
      isWork: /\/work\//i.test(href),
      isExam: /\/exam\//i.test(href),
      isExamPage: /\/(work|exam)\//i.test(href),
    };
  };

  CXH.setBadge = function setBadge(text, color) {
    CXH.send('CXH_BADGE', { text, color }).catch(() => {});
  };
})();
