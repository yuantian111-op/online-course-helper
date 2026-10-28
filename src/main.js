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
    const t0 = Date.now();
    let n = 0;
    let loggedLong = false;
    while (Date.now() - t0 < maxMs) {
      await CXH.sleep(1500);
      n++;
      if (relevant()) {
        CXH.log('页面内容出现了（等了约 ' + Math.round((Date.now() - t0) / 1000) + ' 秒），开始接管');
        return true;
      }
      if (!loggedLong && n === 6) {
        loggedLong = true;
        CXH.log('还没等到页面内容（已等 ' + Math.round((Date.now() - t0) / 1000) + ' 秒），继续等…');
      }
    }
    CXH.log('等了 ' + Math.round(maxMs / 1000) + ' 秒仍没在页面上找到课程/题目内容，本帧放弃。');
    return false;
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
      return;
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
      const got = await waitForRelevant(45000);
      if (!got) {
        CXH.status('这个页面上没找到可接管的内容', 'warn');
        return;
      }
    }

    mountPanel();
    if (IS_TOP && CXH.panel && CXH.panel.setStatus) {
      CXH.panel.setStatus('已接管 ' + (CXH.site.label || CXH.site.id), 'idle');
    }

    // 配置变化时刷新面板控件状态。
    // 从工具栏弹窗改开关时事件不带 detail，这时候要回读一次存储，
    // 否则页面里缓存的 CXH.config 还是旧值，开关看着动了其实没生效。
    window.addEventListener('cxh:config', async (ev) => {
      if (ev && ev.detail) {
        CXH.config = ev.detail;
      } else {
        try { await CXH.loadConfig(); } catch (_) {}
      }
      try { CXH.panel.refreshConfig(); } catch (_) {}
    });

    startModules();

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
