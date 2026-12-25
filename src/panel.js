/*
 * 学习通课程助手 —— 浮动控制面板
 *
 * 设计要点：
 *   1. 用 Shadow DOM 挂载，避免和学习通自身的 CSS 互相污染（学习通有不少全局
 *      `div{}` / `a{}` 规则，直接注入普通 DOM 很容易被搞变形）
 *   2. 只在整个页面的顶层 frame 渲染面板；子 frame 里的日志/状态通过
 *      postMessage 转发到顶层（跨域也能用），否则每个 iframe 都长一个面板
 *   3. 面板只是「显示 + 改配置」，不直接操纵视频和答题；改完配置广播
 *      cxh:config 事件，由 video.js / quiz.js 自己响应
 */
(function () {
  'use strict';
  if (!window.CXH) return;
  const CXH = window.CXH;

  const IS_TOP = (() => {
    try { return window.top === window.self; } catch (_) { return false; }
  })();

  /* ------------------------------------------------------------------ *
   * UI 消息总线
   * 子 frame → 顶层：{__cxh:'ui', kind:'log'|'status'|'preview', ...}
   * ------------------------------------------------------------------ */

  let uiHandler = null; // 由顶层面板注册

  function postToTop(msg) {
    const payload = Object.assign({ __cxh: 'ui' }, msg);
    if (IS_TOP) {
      // 顶层自己的消息也要 postMessage 广播一份出去。
      // 原来这里直接 return，导致外部观察者（调试脚本、E2E）只能拿到子 frame 的日志，
      // 而"自动连播为什么没跳"这类判断**恰恰是在顶层做的** —— 正好看不到。
      // 面板那边靠 ev.source 去重，不会重复显示。
      if (uiHandler) uiHandler(msg);
      try { window.postMessage(payload, '*'); } catch (_) {}
      return;
    }
    try { window.top.postMessage(payload, '*'); } catch (_) {}
  }

  if (IS_TOP) {
    window.addEventListener('message', (ev) => {
      const d = ev.data;
      if (!d || d.__cxh !== 'ui') return;
      if (ev.source === window.self) return;   // 自己广播的那份，上面已经处理过了
      if (uiHandler) uiHandler(d);
    });
  }

  /* 供 common.js 的 log() 调用 */
  CXH.onLogLine = function (line) { postToTop({ kind: 'log', line }); };

  /** 模块汇报状态：文字 + 状态色（idle|run|busy|warn|err） */
  CXH.status = function status(text, kind) {
    const state = kind || 'run';
    postToTop({ kind: 'status', text: text, state: state });
    // 状态信标：写到 documentElement 上。
    // 两个用处：① E2E 能在不方便读扩展日志的页面（比如知到视频在顶层帧）断言状态；
    //          ② 用户自查时在控制台敲 document.documentElement.dataset.cxhStatus 就能看到。
    try {
      document.documentElement.setAttribute('data-cxh-status', String(text == null ? '' : text));
      document.documentElement.setAttribute('data-cxh-state', state);
    } catch (_) {}
  };

  /** 模块提交答案预览列表 */
  CXH.preview = function preview(items) {
    postToTop({ kind: 'preview', items: items || [] });
  };

  /* ------------------------------------------------------------------ *
   * 面板本体
   * ------------------------------------------------------------------ */
  const panel = { mounted: false, root: null, shadow: null, el: {} };
  CXH.panel = panel;

  const CSS_URL = (() => {
    try { return chrome.runtime.getURL('src/panel.css'); } catch (_) { return ''; }
  })();

  panel.mount = function mount() {
    if (!IS_TOP || panel.mounted || !CXH.config) return;
    panel.mounted = true;

    const host = document.createElement('div');
    host.id = 'cxh-panel-host';
    // 面板本身不能被抓取课程正文的逻辑当成题干
    host.setAttribute('data-cxh-ui', '1');
    const shadow = host.attachShadow({ mode: 'open' });

    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = CSS_URL;
    shadow.appendChild(link);

    const wrap = document.createElement('div');
    wrap.className = 'wrap';
    wrap.innerHTML = `
      <div class="head" part="head">
        <span class="dot" data-el="dot"></span>
        <span class="title">网课助手</span>
        <span class="sub" data-el="sub">就绪</span>
        <button class="iconbtn" data-el="min" title="折叠/展开">−</button>
      </div>
      <div class="body">
        <div class="group">
          <div class="grouptitle">视频</div>
          <div class="toggles">
            <label class="tg"><input type="checkbox" data-cfg="video.autoPlay"><span>自动播放</span></label>
            <label class="tg"><input type="checkbox" data-cfg="video.keepPlaying"><span>防暂停</span></label>
            <label class="tg"><input type="checkbox" data-cfg="video.autoNext"><span>自动下一节</span></label>
            <label class="tg"><input type="checkbox" data-cfg="video.antiBlur"><span>防失焦</span></label>
          </div>
          <div class="row">
            <select data-el="rate" title="播放速度">
              <option value="1">1x</option>
              <option value="1.25">1.25x</option>
              <option value="1.5">1.5x</option>
              <option value="1.75">1.75x</option>
              <option value="2">2x</option>
              <option value="3">3x</option>
            </select>
            <select data-el="popup" title="视频弹窗题怎么处理">
              <option value="ask">弹窗题：查答案</option>
              <option value="first">弹窗题：选第一个</option>
              <option value="manual">弹窗题：只提示</option>
            </select>
          </div>
        </div>

        <div class="group">
          <div class="grouptitle">答题</div>
          <div class="toggles">
            <label class="tg"><input type="checkbox" data-cfg="quiz.autoFill"><span>自动答题</span></label>
            <label class="tg danger"><input type="checkbox" data-cfg="quiz.autoSubmit"><span>自动提交</span></label>
          </div>
          <div class="row">
            <button class="btn primary" data-act="run">▶ 开始</button>
            <button class="btn" data-act="quiz">📝 答本页</button>
            <button class="btn ghost" data-act="vision" title="对当前页截图，让模型直接看题（题干加密时用这个）">👁</button>
            <button class="btn ghost" data-act="diag" title="生成诊断报告并复制到剪贴板">🩺</button>
            <button class="btn ghost" data-act="options" title="设置">⚙</button>
          </div>
        </div>

        <div class="group" data-el="pvgroup" style="display:none">
          <div class="grouptitle">本次答案</div>
          <div class="preview" data-el="preview"></div>
        </div>

        <div class="log" data-el="log"></div>
      </div>
    `;

    shadow.appendChild(wrap);
    (document.body || document.documentElement).appendChild(host);

    panel.root = host;
    panel.shadow = shadow;
    panel.el = {
      wrap,
      dot: shadow.querySelector('[data-el=dot]'),
      sub: shadow.querySelector('[data-el=sub]'),
      log: shadow.querySelector('[data-el=log]'),
      rate: shadow.querySelector('[data-el=rate]'),
      popup: shadow.querySelector('[data-el=popup]'),
      pvgroup: shadow.querySelector('[data-el=pvgroup]'),
      preview: shadow.querySelector('[data-el=preview]'),
    };

    bindEvents(shadow, wrap);
    restorePosition(wrap);
    refreshFromConfig();

    uiHandler = (msg) => {
      if (msg.kind === 'log') panel.log(msg.line, true);
      else if (msg.kind === 'status') panel.setStatus(msg.text, msg.state);
      else if (msg.kind === 'preview') panel.showPreview(msg.items);
    };

    panel.log('面板已就绪，v' + CXH.VERSION);
    return panel;
  };

  /* ---------------- 事件绑定 ---------------- */
  function bindEvents(shadow, wrap) {
    // 折叠
    shadow.querySelector('[data-el=min]').addEventListener('click', () => {
      wrap.classList.toggle('min');
      CXH.saveConfig({ ui: { collapsed: wrap.classList.contains('min') } }).catch(() => {});
    });

    // 开关
    shadow.querySelectorAll('input[data-cfg]').forEach((input) => {
      input.addEventListener('change', async () => {
        const path = input.getAttribute('data-cfg').split('.');
        const patch = path.length === 2 ? { [path[0]]: { [path[1]]: input.checked } } : { [path[0]]: input.checked };
        try {
          await CXH.saveConfig(patch);
          panel.log((input.checked ? '开启 ' : '关闭 ') + input.parentElement.innerText.trim());
          broadcastConfig();
        } catch (e) {
          panel.log('保存配置失败：' + e.message);
        }
      });
    });

    // 倍速
    panel.el.rate.addEventListener('change', async () => {
      const v = parseFloat(panel.el.rate.value) || 1;
      await CXH.saveConfig({ video: { playbackRate: v } });
      panel.log('播放速度 → ' + v + 'x');
      broadcastConfig();
      window.dispatchEvent(new CustomEvent('cxh:apply-rate'));
    });

    // 弹窗题策略
    panel.el.popup.addEventListener('change', async () => {
      await CXH.saveConfig({ video: { popupQuiz: panel.el.popup.value } });
      panel.log('弹窗题策略 → ' + panel.el.popup.value);
      broadcastConfig();
    });

    // 动作按钮
    shadow.querySelector('[data-act=run]').addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('cxh:run'));
    });
    shadow.querySelector('[data-act=quiz]').addEventListener('click', () => {
      window.dispatchEvent(new CustomEvent('cxh:quiz-now'));
    });
    // 手动触发一次「截图看题」：题干加密、或自动答题没动静时，这是最直接的兜底
    shadow.querySelector('[data-act=vision]').addEventListener('click', async () => {
      const btn = shadow.querySelector('[data-act=vision]');
      btn.disabled = true;
      try {
        if (!CXH.quiz || !CXH.quiz.runVision) throw new Error('答题模块没加载');
        const r = await CXH.quiz.runVision({ force: true });
        CXH.log(r && r.message ? r.message : '截图看题已执行');
      } catch (e) {
        CXH.log('截图看题失败：' + ((e && e.message) || e));
      } finally {
        btn.disabled = false;
      }
    });

    shadow.querySelector('[data-act=options]').addEventListener('click', () => {
      CXH.send('CXH_OPEN_OPTIONS').catch(() => {});
    });
    shadow.querySelector('[data-act=diag]').addEventListener('click', async () => {
      const btn = shadow.querySelector('[data-act=diag]');
      btn.disabled = true;
      try {
        const report = await buildDiagnostic();
        const okCopy = await copyToClipboard(report);
        if (okCopy) {
          CXH.log('🩺 诊断报告已复制到剪贴板，直接粘贴发给开发者即可');
          CXH.status('诊断报告已复制', 'run');
        } else {
          try { console.log(report); } catch (_) {}
          CXH.log('🩺 复制失败，报告已打印到控制台（按 F12 打开 Console 就能看到）');
          CXH.status('诊断报告已打印到控制台', 'warn');
        }
      } catch (e) {
        CXH.log('诊断生成失败：' + ((e && e.message) || e));
      } finally {
        btn.disabled = false;
      }
    });

    // 拖拽
    const head = shadow.querySelector('.head');
    let dragging = false, sx = 0, sy = 0, ox = 0, oy = 0;
    head.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return;
      dragging = true;
      const r = wrap.getBoundingClientRect();
      sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const r = wrap.getBoundingClientRect();
      let nx = ox + (e.clientX - sx);
      let ny = oy + (e.clientY - sy);
      nx = Math.max(4, Math.min(window.innerWidth - r.width - 4, nx));
      ny = Math.max(4, Math.min(window.innerHeight - r.height - 4, ny));
      wrap.style.left = nx + 'px';
      wrap.style.top = ny + 'px';
      wrap.style.right = 'auto';
      wrap.style.bottom = 'auto';
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      const r = wrap.getBoundingClientRect();
      CXH.saveConfig({ ui: { panelPos: { x: Math.round(r.left), y: Math.round(r.top) } } }).catch(() => {});
    });
  }

  function broadcastConfig() {
    window.dispatchEvent(new CustomEvent('cxh:config', { detail: CXH.config }));
  }

  function restorePosition(wrap) {
    const cfg = CXH.config || {};
    if (cfg.ui && cfg.ui.panelPos) {
      wrap.style.left = cfg.ui.panelPos.x + 'px';
      wrap.style.top = cfg.ui.panelPos.y + 'px';
      wrap.style.right = 'auto';
      wrap.style.bottom = 'auto';
    }
    if (cfg.ui && cfg.ui.collapsed) wrap.classList.add('min');
  }

  /** 用当前配置刷新控件状态 */
  function refreshFromConfig() {
    if (!panel.mounted || !CXH.config) return;
    const shadow = panel.shadow;
    shadow.querySelectorAll('input[data-cfg]').forEach((input) => {
      const path = input.getAttribute('data-cfg').split('.');
      let v = CXH.config;
      for (const p of path) v = v && v[p];
      input.checked = !!v;
    });
    const rate = String((CXH.config.video && CXH.config.video.playbackRate) || 2);
    if (!Array.from(panel.el.rate.options).some((o) => o.value === rate)) {
      const o = document.createElement('option');
      o.value = rate; o.textContent = rate + 'x';
      panel.el.rate.appendChild(o);
    }
    panel.el.rate.value = rate;
    panel.el.popup.value = (CXH.config.video && CXH.config.video.popupQuiz) || 'ask';
  }
  panel.refreshConfig = refreshFromConfig;

  /* ---------------- 状态 / 日志 / 预览 ---------------- */
  const STATE_CLASS = { idle: '', run: 'run', busy: 'busy', warn: 'warn', err: 'err' };

  panel.setStatus = function setStatus(text, state) {
    if (!panel.mounted) return;
    const st = STATE_CLASS[state == null ? 'run' : state];
    panel.el.dot.className = 'dot' + (st ? ' ' + st : '');
    panel.el.sub.textContent = text || '';
    panel.el.sub.title = text || '';
  };

  panel.log = function log(line, fromRelay) {
    if (!panel.mounted) return;
    const el = panel.el.log;
    const atBottom = el.scrollTop + el.clientHeight >= el.scrollHeight - 12;
    const div = document.createElement('div');
    div.textContent = line;
    el.appendChild(div);
    while (el.childElementCount > 160) el.removeChild(el.firstElementChild);
    if (atBottom) el.scrollTop = el.scrollHeight;
  };

  panel.showPreview = function showPreview(items) {
    if (!panel.mounted) return;
    if (!items || !items.length) { panel.el.pvgroup.style.display = 'none'; return; }
    panel.el.pvgroup.style.display = '';
    panel.el.preview.innerHTML = '';
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'pv';
      const no = document.createElement('span');
      no.className = 'no';
      no.textContent = it.index != null ? (it.index + 1) : '·';
      const stem = document.createElement('span');
      stem.className = 'stem';
      stem.textContent = it.stem || '';
      stem.title = it.stem || '';
      const ans = document.createElement('span');
      // official = 从平台官方答案回收来的，最可信；bank = 题库里其它来源；ai = 模型猜的
      const src = it.source === 'ai' ? 'ai'
        : (it.source === 'official' ? 'bank'
          : (it.source === 'bank' ? 'bank' : 'none'));
      ans.className = 'ans ' + (it.conflict ? 'conflict' : src);
      ans.textContent = it.answer ? it.answer : '未答';
      if (it.source) {
        const b = document.createElement('span');
        b.className = 'badge';
        b.textContent = it.source === 'ai' ? 'AI'
          : (it.source === 'official' ? '官方'
            : (it.source === 'bank' ? '题库' : it.source));
        ans.appendChild(b);
      }
      row.appendChild(no); row.appendChild(stem); row.appendChild(ans);
      panel.el.preview.appendChild(row);
    }
  };

  /* 顶层之外的 frame 不建面板，但保留 status/log API */
  panel.setStatusRelayOnly = function () {};

  /* ================================================================== *
   * 一键诊断
   *
   * 远程排障最缺的是"这一帧到底有什么"。让用户口头描述十个字，
   * 不如把这个打出来：视频/题目/任务点的真实数量、主世界有没有活着、
   * 最近日志。全部复制成纯文本，粘过来就能定位。
   * ================================================================== */

  /** 收集本帧的 DOM 摘要（纯同步，安全） */
  function frameSummary() {
    const q = (sel) => { try { return document.querySelectorAll(sel).length; } catch (_) { return -1; } };
    const has = (sel) => { try { return !!document.querySelector(sel); } catch (_) { return false; } };
    let v = null;
    try { v = document.querySelector('video'); } catch (_) {}

    return {
      url: String(location.href).slice(0, 170),
      host: location.hostname,
      iframes: q('iframe'),
      bodyKids: document.body ? document.body.children.length : 0,
      // 阅读类课时（PPT/PDF/电子书）靠这些判断：它到底用什么渲染、滚的是哪个容器
      viewer: (function () {
        const info = {
          canvas: q('canvas'), embed: q('embed'), object: q('object'),
          known: has('#viewerContainer') || has('.pdfViewer') || has('.pdf-container') ||
                 has('.ans-ppt') || has('.ans-pdf') || has('#reader') || has('.innerbook-wrap'),
          scrollables: [],
          doc: null,
        };
        try {
          const d = document.scrollingElement || document.documentElement;
          info.doc = { sh: d.scrollHeight, ch: d.clientHeight, top: Math.round(d.scrollTop) };
        } catch (_) {}
        try {
          const all = document.querySelectorAll('div, main, section, article');
          let n = 0;
          for (const el of all) {
            if (n >= 3) break;
            if (el.clientHeight < 120) continue;
            if (el.scrollHeight <= el.clientHeight + 60) continue;
            let oy = '';
            try { oy = getComputedStyle(el).overflowY; } catch (_) {}
            if (!/auto|scroll|overlay/i.test(oy)) continue;
            info.scrollables.push({
              tag: el.tagName.toLowerCase(),
              cls: String(el.className || '').slice(0, 32),
              sh: el.scrollHeight, ch: el.clientHeight, top: Math.round(el.scrollTop),
            });
            n++;
          }
        } catch (_) {}
        return info;
      })(),
      videoCount: q('video'),
      videoById: has('#video_html5_api'),
      videoSrc: v ? String(v.currentSrc || v.src || '').slice(0, 90) : '',
      videoDur: v ? (isFinite(v.duration) ? Math.round(v.duration) : 'NaN') : null,
      videoPaused: v ? !!v.paused : null,
      videoRate: v ? v.playbackRate : null,
      videoMuted: v ? !!v.muted : null,
      videoVol: v ? v.volume : null,
      ansAttach: q('.ans-attach-ct'),
      ansFinished: q('.ans-job-finished'),
      coursetree: has('#coursetree'),
      posCatalog: q('.posCatalog_select'),
      posActive: q('.posCatalog_active'),
      tiMu: q('.TiMu'),
      questionLi: q('.questionLi'),
      examPaper: q('.examPaper_subject'),
      nodeLab: q('.subject_node .nodeLab'),
      fontSecret: q('.font-cxsecret'),
      vqSubmit: has('#videoquiz-submit'),
      yidun: has('.yidun_popup'),
      zhsChapter: q('.chapter-item'),
      zhsChildVideo: q('.child-info.hasvideo'),
      zhsCard: q('.chapter-content-second'),
      beacon: document.documentElement.getAttribute('data-cxh-status') || '',
      quizState: (function () {
        try {
          if (CXH.quiz && CXH.quiz.quizState) return CXH.quiz.quizState();
        } catch (_) {}
        return '';
      })(),
      catalogActiveText: (function () {
        try {
          const a = document.querySelector('.posCatalog_active');
          return a ? CXH.text(a).slice(0, 60) : '';
        } catch (_) { return ''; }
      })(),
      emptyText: (function () {
        try {
          let t = document.body ? document.body.innerText : '';
          try {
            const f = document.querySelector('#iframe');
            const d = f && f.contentDocument;
            if (d && d.body) t += ' ' + (d.body.innerText || '');
          } catch (_) {}
          return t.indexOf('暂无内容') >= 0 ? '暂无内容' : '';
        } catch (_) { return ''; }
      })(),
      nextBtns: (function () {
        const out = [];
        try {
          for (const el of document.querySelectorAll('a, button, span, div, li')) {
            const t = CXH.text(el);
            if (!t || t.length > 16) continue;
            if (!/^(下一节|下一章|下一课|下一个)[\s>»→·]*$/.test(t)) continue;
            let r = { left: 0, top: 0, width: 0, height: 0 };
            try { r = el.getBoundingClientRect(); } catch (_) {}
            out.push({
              tag: el.tagName,
              cls: String(el.className || '').slice(0, 60),
              text: t,
              vis: CXH.visible(el),
              rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
            });
            if (out.length >= 8) break;
          }
        } catch (_) {}
        return out;
      })(),
    };
  }

  /** 每个 frame 都注册：收到询问就把自己的摘要 + 主世界状态回给顶层 */
  window.addEventListener('message', async (ev) => {
    const d = ev.data;
    if (!d || d.__cxhdiag !== 'ask') return;
    let info = {};
    try { info = frameSummary(); } catch (_) {}
    try {
      info.main = await CXH.page('state', {}, 1500);
    } catch (e) {
      info.main = { error: String((e && e.message) || e) };
    }
    info._top = IS_TOP;
    // 关键：把这一帧自己的日志也带上。
    // 以前只汇总顶层日志，而「播放器接到了吗 / 倍速设上没」全在子 frame 里，
    // 报告上看不到就等于瞎猜。
    try { info.logs = (CXH.logs || []).slice(-18); } catch (_) { info.logs = []; }
    try {
      (IS_TOP ? window : window.top).postMessage({ __cxhdiag: 'reply', data: info }, '*');
    } catch (_) {}
  });

  /** 顶层向所有子 frame 收集摘要 */
  function collectFrames(timeoutMs) {
    return new Promise((resolve) => {
      const got = [];
      const onMsg = (ev) => {
        const d = ev.data;
        if (d && d.__cxhdiag === 'reply' && d.data) got.push(d.data);
      };
      window.addEventListener('message', onMsg);
      let n = 0;
      const walk = (win, depth) => {
        if (depth > 4) return;
        try {
          for (let i = 0; i < win.frames.length; i++) {
            const f = win.frames[i];
            n++;
            try { f.postMessage({ __cxhdiag: 'ask' }, '*'); } catch (_) {}
            walk(f, depth + 1);
          }
        } catch (_) {}
      };
      walk(window, 0);
      setTimeout(() => {
        window.removeEventListener('message', onMsg);
        resolve({ replies: got, asked: n });
      }, timeoutMs || 1400);
    });
  }

  function yn(v) { return v ? '是' : '否'; }

  async function buildDiagnostic() {
    const L = [];
    const now = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    L.push('===== 网课助手 诊断报告 =====');
    L.push('时间: ' + now.getFullYear() + '-' + p2(now.getMonth() + 1) + '-' + p2(now.getDate()) +
      ' ' + p2(now.getHours()) + ':' + p2(now.getMinutes()) + ':' + p2(now.getSeconds()));
    L.push('扩展版本: ' + CXH.VERSION);
    L.push('浏览器: ' + (navigator.userAgent || '').slice(0, 120));
    L.push('站点适配器: ' + (CXH.site ? CXH.site.id + ' / ' + (CXH.site.label || '') : '未匹配（不支持这个域名？）'));
    L.push('页面: ' + String(location.href).slice(0, 200));
    L.push('标题: ' + String(document.title).slice(0, 80));

    const c = CXH.config || {};
    const cv = c.video || {};
    const cq = c.quiz || {};
    L.push('');
    L.push('[生效配置]');
    L.push('  enabled=' + c.enabled +
      ' 自动播放=' + cv.autoPlay + ' 防暂停=' + cv.keepPlaying + ' 防失焦=' + cv.antiBlur +
      ' 自动下一节=' + cv.autoNext + ' 没做完也跳=' + cv.autoNextForce);
    L.push('  倍速=' + cv.playbackRate + ' 静音方式=' + cv.silenceMode + ' 弹题=' + cv.popupQuiz);
    L.push('  自动答题=' + cq.autoFill + ' 自动提交=' + cq.autoSubmit + ' 答案来源=' + (cq.answerSourceOrder || []).join(','));
    L.push('  AI=' + ((c.ai && c.ai.enabled) ? ('开 模型=' + c.ai.model) : '关'));
    L.push('  看图答题=' + ((c.ai && c.ai.vision !== false) ? '开' : '关') +
      ' 视觉模型=' + ((c.ai && (c.ai.visionModel || c.ai.model)) || '-') +
      ' 单次最多 ' + ((c.ai && c.ai.visionBatch) || 6) + ' 张');

    L.push('');
    L.push('[顶层本帧]');
    const own = frameSummary();
    L.push('  video=' + own.videoCount + '  #video_html5_api=' + yn(own.videoById) +
      '  iframe=' + own.iframes);
    L.push('  .ans-attach-ct=' + own.ansAttach + '  已完成=' + own.ansFinished +
      '  coursetree=' + yn(own.coursetree) + '  目录项=' + own.posCatalog + '  当前=' + own.posActive);
    L.push('  当前目录文字=' + (own.catalogActiveText || '（空）') + '  空内容=' + (own.emptyText || '否'));
    L.push('  「下一节」候选: ' + JSON.stringify(own.nextBtns || []));
    L.push('  .TiMu=' + own.tiMu + '  .questionLi=' + own.questionLi +
      '  .examPaper_subject=' + own.examPaper + '  .nodeLab=' + own.nodeLab);
    L.push('  知到目录: .chapter-item=' + own.zhsChapter + ' .child-info.hasvideo=' + own.zhsChildVideo +
      ' .chapter-content-second=' + own.zhsCard);
    L.push('  状态信标: ' + (own.beacon || '（空）'));
    L.push('  字体加密题干=' + own.fontSecret + ' 处');
    // 顶层没有题、也没有加密题干是正常的：题在卡片的孙 iframe 里。
    // 这里明说一句，否则看报告的人会以为"页面上没题"。
    if (own.tiMu === 0 && own.questionLi === 0 && own.ansAttach > 0) {
      L.push('  （本帧没有题目，但有 ' + own.ansAttach + ' 个任务点卡片 —— 题在内嵌的作业 iframe 里，看下面的子 frame）');
    }

    // 字体加密是「题库永远命中 0」的根因，诊断里必须能一眼看到反查结果
    if (CXH.quiz && CXH.quiz.fontState) {
      try {
        const fs2 = CXH.quiz.fontState();
        L.push('  字体反查: ' + (fs2.ok ? '成功（已还原 ' + fs2.mapped + ' 个码位）' : '未完成') +
          (fs2.detail ? ' · ' + String(fs2.detail).slice(0, 80) : ''));
      } catch (_) {}
    }
    if (CXH.font && CXH.font.status) {
      try {
        const fst = CXH.font.status();
        L.push('  反查环境: canvas=' + yn(fst.hasCanvas) +
          ' 本机参照字体=' + (fst.families || []).slice(0, 4).join('/') +
          ' 已抓到字体URL=' + fst.urls + ' 条 · CSS @font-face=' + fst.cssFaces + ' 条');
      } catch (_) {}
    }

    L.push('');
    L.push('[主世界 inject.js]');
    let mainTop = null;
    try { mainTop = await CXH.page('state', {}, 2000); } catch (e) { mainTop = { error: String((e && e.message) || e) }; }
    if (mainTop && mainTop.error) {
      L.push('  ✗ 无响应（' + mainTop.error + '）—— 主世界脚本没注入或没起来，');
      L.push('    意味着：反暂停、倍速锁定、弹题校验、提交函数全都不可用');
    } else {
      L.push('  响应正常  hooked(ans.VideoJs)=' + yn(mainTop && mainTop.hooked) +
        (mainTop && mainTop.hookedVia ? '(' + mainTop.hookedVia + ')' : '') +
        '  videojs=' + yn(mainTop && mainTop.videojsHooked) +
        '  cookieGuard=' + yn(mainTop && mainTop.cookieGuarded) +
        '  extDefine=' + yn(mainTop && mainTop.extDefinePatched) +
        '  后台拦暂停=' + ((mainTop && mainTop.pauseBlocked) || 0) +
        '  antiBlur=' + yn(mainTop && mainTop.antiBlur));
      L.push('  拦截过的事件=' + ((mainTop && mainTop.patched) || []).join('/') +
        '  已拆限制插件=' + (((mainTop && mainTop.blockedPlugins) || []).join(',') || '无'));
      if (mainTop && !mainTop.hooked && !mainTop.videojsHooked) {
        L.push('  （顶层页面通常没有播放器脚本，videojs=否 是正常的；看下面子 frame 里 videojs=是 的那一帧）');
      }
      if (mainTop && mainTop.hookWhy) {
        L.push('  hookWhy=' + JSON.stringify(mainTop.hookWhy));
      }
    }

    L.push('');
    const frames = await collectFrames(1500);
    L.push('[子 frame：询问 ' + frames.asked + ' 个，回报 ' + frames.replies.length + ' 个]');
    frames.replies.forEach((r, i) => {
      L.push('  #' + (i + 1) + ' ' + (r.host || '?') + ' | video=' + r.videoCount +
        ' #vid=' + yn(r.videoById) + ' 时长=' + r.videoDur + ' 暂停=' +
        (r.videoPaused === null ? '-' : yn(r.videoPaused)) + ' 倍速=' + r.videoRate +
        ' 音量=' + r.videoVol + ' 静音=' + (r.videoMuted === null ? '-' : yn(r.videoMuted)));
      L.push('     任务点=' + r.ansAttach + ' 完成=' + r.ansFinished +
        ' 题目=' + (r.tiMu + r.questionLi + r.examPaper) +
        ' 主世界=' + (r.main && r.main.error ? '✗' : '✓') +
        (r.main && !r.main.error
          ? (' hooked=' + yn(r.main.hooked) +
             ' videojs=' + yn(r.main.videojsHooked) +
             ' cookieGuard=' + yn(r.main.cookieGuarded) +
             ' extDefine=' + yn(r.main.extDefinePatched))
          : ''));
      // 阅读类课时（PPT/PDF）的关键证据：用什么渲染、滚的是哪个容器
      if (r.viewer) {
        const vw = r.viewer;
        L.push('     阅读类: canvas=' + vw.canvas + ' embed=' + vw.embed + ' object=' + vw.object +
          ' 已知容器=' + yn(vw.known) +
          ' 文档可滚=' + (vw.doc ? (vw.doc.sh + '/' + vw.doc.ch + ' @' + vw.doc.top) : '-'));
        (vw.scrollables || []).forEach((s, k) => {
          L.push('       容器#' + (k + 1) + ' <' + s.tag + '> .' + s.cls +
            ' 高度 ' + s.sh + '/' + s.ch + ' @' + s.top);
        });
      }
      if (r.fontSecret > 0) {
        L.push('     ⚠ 本帧有 ' + r.fontSecret + ' 处加密题干');
      }
      if (r.quizState) L.push('     答题状态: ' + r.quizState);
      if (r.emptyText) L.push('     空内容: ' + r.emptyText + '  当前目录: ' + (r.catalogActiveText || '（空）'));
      if (r.nextBtns && r.nextBtns.length) L.push('     下一节候选: ' + JSON.stringify(r.nextBtns));
      L.push('     ' + String(r.url || '').slice(0, 150));
      // 这一帧自己的日志（最关键：播放器接没接管、倍速设没设上都在这里）
      if (r.logs && r.logs.length) {
        r.logs.slice(-8).forEach((x) => L.push('       | ' + x));
      }
    });
    if (!frames.replies.length) {
      L.push('  （没有 frame 回报 —— 子 frame 的脚本可能没注入，或者都被跨域挡住）');
    }

    L.push('');
    L.push('[最近日志]');
    (CXH.logs || []).slice(-40).forEach((x) => L.push('  ' + x));

    L.push('');
    L.push('===== 报告结束 =====');
    return L.join('\n');
  }

  function copyToClipboard(text) {
    return new Promise((resolve) => {
      const fallback = () => {
        try {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.left = '-9999px';
          ta.style.top = '0';
          document.body.appendChild(ta);
          ta.focus();
          ta.select();
          const ok = document.execCommand('copy');
          document.body.removeChild(ta);
          resolve(!!ok);
        } catch (_) {
          resolve(false);
        }
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(() => resolve(true)).catch(fallback);
          return;
        }
      } catch (_) {}
      fallback();
    });
  }
})();
