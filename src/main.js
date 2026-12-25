/*
 * 学习通课程助手 —— 启动器
 * 负责：读配置 → （顶层）挂面板 → 按页面类型拉起 video / quiz 模块
 * 放在加载顺序最后。
 */
(function () {
  'use strict';
  if (!window.CXH || window.__cxhMain) return;
  window.__cxhMain = true;

  const CXH = window.CXH;

  const IS_TOP = (() => { try { return window.top === window.self; } catch (_) { return false; } })();

  /* ------------------------------------------------------------------ *
   * 该不该在这个页面干活
   * ------------------------------------------------------------------ */
  function relevant() {
    // 站点适配器自己声明特征（URL 正则 + 探针选择器）
    if (CXH.siteRelevant && CXH.siteRelevant()) return true;
    return false;
  }

  function mountPanel() {
    if (!IS_TOP) return;
    if (!CXH.config || !CXH.config.ui || CXH.config.ui.panel === false) return;
    try {
      CXH.panel.mount();
      CXH.panel.setStatus('已就绪', 'idle');
    } catch (e) {
      CXH.log('面板挂载失败：' + ((e && e.message) || e));
    }
  }

  /**
   * 等页面渲染出「有活可干」的内容。
   * 只判一次就 return 是「插件在课程页上毫无反应」的另一半原因 ——
   * 视频和题目都可能是 content script 之后几秒才插进 DOM 的。
   */
  async function waitForRelevant(maxMs) {
    // 旧实现只轮询 45 秒就永久返回。平台首页 → SPA 进课程、或很慢的
    // 异步渲染都发生在这个窗口之后，表现就是「插件在页面上完全没反应」。
    // 现在用 DOM 变化 + 1 秒心跳一起等，默认最多等 30 分钟，URL 变化也能抓到。
    return new Promise((resolve) => {
      const t0 = Date.now();
      let done = false;
      let ticks = 0;
      let lastLog = 0;
      let throttle = null;
      let mo = null;
      let heartbeat = null;
      const finish = (ok) => {
        if (done) return;
        done = true;
        if (heartbeat) clearInterval(heartbeat);
        if (throttle) clearTimeout(throttle);
        try { if (mo) mo.disconnect(); } catch (_) {}
        resolve(ok);
      };
      const check = () => {
        if (done) return true;
        ticks++;
        if (relevant()) {
          CXH.log('页面内容出现了（等了约 ' + Math.round((Date.now() - t0) / 1000) + ' 秒），开始接管');
          finish(true);
          return true;
        }
        if (Date.now() - t0 >= maxMs) {
          CXH.log('等了 ' + Math.round(maxMs / 60000) + ' 分钟仍没在页面上找到课程/题目内容，本帧停止等待。');
          finish(false);
          return true;
        }
        return false;
      };
      try {
        mo = new MutationObserver(() => {
          if (throttle || done) return;
          throttle = setTimeout(() => { throttle = null; check(); }, 220);
        });
        mo.observe(document.documentElement || document, { childList: true, subtree: true });
      } catch (_) {}
      heartbeat = setInterval(() => {
        if (check()) return;
        if (Date.now() - lastLog > 30000) {
          lastLog = Date.now();
          CXH.log('还没等到页面内容（已等 ' + Math.round((Date.now() - t0) / 1000) + ' 秒），继续等…');
        }
      }, 1000);
      check();
    });
  }

  /* ------------------------------------------------------------------ *
   * 按平台分发
   * ------------------------------------------------------------------ */
  function startModules(force) {
    const site = CXH.site;
    if (!site) return;

    if (site.id === 'chaoxing') {
      try { CXH.video.start(); } catch (e) { CXH.log('视频模块启动失败：' + e.message); }
      try {
        // 手动点「▶ 开始」时要强制答一次（哪怕「自动答题」关着）；
        // 页面自动启动则尊重配置。
        if (force && (CXH.quiz.isQuizPage() || CXH.quiz.isReviewPage())) {
          if (CXH.quiz.isReviewPage()) CXH.quiz.harvest();
          else CXH.quiz.run({ force: true });
        } else {
          CXH.quiz.start();
        }
      } catch (e) { CXH.log('答题模块启动失败：' + e.message); }
      return;
    }

    if (site.id === 'zhihuishu') {
      if (typeof CXH.zhsVideo === 'undefined' || typeof CXH.zhsQuiz === 'undefined') {
        CXH.log('知到模块没加载成功（检查 manifest 的 js 列表里有没有 src/zhs/*.js）');
        CXH.status('知到模块缺失', 'err');
        return;
      }
      try { CXH.zhsVideo.start(); } catch (e) { CXH.log('知到视频模块启动失败：' + e.message); }
      try {
        if (force && CXH.zhsQuiz.isQuizPage()) CXH.zhsQuiz.run({ force: true });
        else CXH.zhsQuiz.start();
      } catch (e) { CXH.log('知到答题模块启动失败：' + e.message); }
      return;
    }

    CXH.log('未知平台：' + site.id);
  }

  /* ------------------------------------------------------------------ *
   * 启动
   * ------------------------------------------------------------------ */
  (async function boot() {
    try {
      await CXH.loadConfig();
    } catch (e) {
      CXH.log('配置加载失败：' + e.message);
    }

    CXH.site = CXH.pickSite();
    if (!CXH.site) return;

    if (!CXH.config.enabled) {
      if (IS_TOP && CXH.config.ui.panel !== false) {
        mountPanel();
        CXH.panel.setStatus('插件已关闭', 'warn');
      }
      CXH.log('插件已关闭，等待在设置或工具栏弹窗里启用（启用后本页会自动接管，无需刷新）');
      // common.js 的 storage.onChanged 会把新配置写回 CXH.config，这里等它变 true。
      while (!(CXH.config && CXH.config.enabled)) await CXH.sleep(500);
      CXH.log('检测到插件已启用，继续接管本页');
    }

    // 页面是异步渲染的：URL 特征可能对上但元素还没出来，也可能反过来。
    // 所以「有 URL 线索就先挂面板」给用户即时反馈，元素则允许等一会儿。
    const urlHint = (() => {
      try { return !!(CXH.site.urlRe && CXH.site.urlRe.test(location.href)); } catch (_) { return false; }
    })();

    // 面板尽早挂上，让用户马上能看出插件活着（而不是等页面渲染完才出现）
    if (urlHint || relevant()) mountPanel();

    if (!relevant()) {
      CXH.status('等待页面渲染…', 'busy');
      const got = await waitForRelevant(30 * 60 * 1000);
      if (!got) {
        CXH.status('这个页面上没找到可接管的内容', 'warn');
        return;
      }
    }

    // 字体反查要建一张 3755 字 × 2 字体的参照表，第一次约 4 秒。
    // 页面一进来就在后台建，真遇到加密题时已经好了。
    try { if (CXH.font && CXH.font.warmup) CXH.font.warmup(); } catch (_) {}

    mountPanel();
    if (IS_TOP && CXH.panel && CXH.panel.setStatus) {
      CXH.panel.setStatus('已接管 ' + (CXH.site.label || CXH.site.id), 'idle');
    }

    // 配置变化时刷新面板控件状态。
    // 从工具栏弹窗改开关时事件不带 detail，这时候要回读一次存储，
    // 否则页面里缓存的 CXH.config 还是旧值，开关看着动了其实没生效。
    window.addEventListener('cxh:config', async (ev) => {
      const wasEnabled = !!(CXH.config && CXH.config.enabled);
      if (ev && ev.detail) {
        CXH.config = ev.detail;
      } else {
        try { await CXH.loadConfig(); } catch (_) {}
      }
      try { CXH.panel.refreshConfig(); } catch (_) {}
      // 在弹窗里从「关闭」切回「开启」时，已经打开的课程页不需要手动刷新
      if (!wasEnabled && CXH.config && CXH.config.enabled) {
        mountPanel();
        startModules();
      }
    });

    startModules();

    // SPA 路由切换（视频 → 章节测验 → 下一门课）不会重新加载内容脚本。
    // 地址变化后重新分发一次，让新页面的模块有机会接管；模块内部都有防重入。
    let lastHref = location.href;
    setInterval(() => {
      if (location.href === lastHref) return;
      lastHref = location.href;
      if (!CXH.config || !CXH.config.enabled) return;
      if (!relevant()) return;
      CXH.log('检测到页面地址变化，重新检查本页可接管的模块');
      startModules();
    }, 1500);

    // 面板上的「▶ 开始」：各平台模块自己监听 cxh:run / cxh:quiz-now
    window.addEventListener('cxh:run', () => {
      if (!CXH.config.enabled) { CXH.log('插件已关闭，先到设置里打开'); return; }
      CXH.log('=== 手动启动 ===');
      startModules(true);
    });

    CXH.log('课程助手 v' + CXH.VERSION + ' 已加载 · ' + (CXH.site.label || CXH.site.id) +
      (IS_TOP ? '（顶层）' : '（子页面）'));
  })();
})();
