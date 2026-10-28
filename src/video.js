/*
 * 学习通课程助手 —— 视频课自动化
 *
 * 结构（实测三层文档）：
 *   顶层 studentstudy   ← 课程目录、上一节/下一节按钮        → 「指挥者」角色
 *     └ iframe#iframe   ← knowledge/cards，任务点卡片 .ans-attach-ct → 「任务点」角色
 *         └ iframe      ← ananas/modules/video/index.html，内含 #video_html5_api → 「播放器」角色
 *
 * 三个角色都写在同一个文件里，每个 frame 自己判断该演哪个 —— 因为跨域 iframe
 * 互相拿不到 document，与其硬穿两层（容易踩 about:blank / 跨源异常），
 * 不如「每帧自扫自干 + postMessage 汇报」。
 *
 * 反暂停做三层（对着真实播放器代码取证后改的）：
 *   ① 主世界从 videojs 工厂/参数里拆掉 studyControl（切窗口、多标签互斥暂停就是它）
 *   ② 主世界只拦播放器区域的 mouseleave/mouseout（studyControl 的 mouseout 暂停）
 *   ③ 本文件 1 秒心跳看门狗：暂停就恢复；卡住只重试 play，绝不 seek 进度
 */
(function () {
  'use strict';
  if (!window.CXH || window.__cxhVideo) return;
  window.__cxhVideo = true;

  const CXH = window.CXH;

  // 本文件是「学习通」的实现（消息总线里的 roles 语义、目录/任务点选择器
  // 都是泛雅特有的）。知到走 src/zhs/*，这里早退避免互相干扰。
  const MY_SITE = CXH.pickSite && CXH.pickSite();
  if (!MY_SITE || MY_SITE.id !== 'chaoxing') return;

  /* ================================================================== *
   * 选择器常量表 —— 学习通改版时基本只需要改这里
   * ================================================================== */
  const SEL = {
    video: ['#video_html5_api', 'video'],
    playBtn: ['.vjs-big-play-button', '.vjs-play-control', '#videoPlay'],
    // 任务点卡片
    attach: ['.ans-attach-ct', '.ans-job-icon'],
    finishedClass: 'ans-job-finished',
    // 弹题
    quizRoot: ['.ans-videoquiz', '.tkItem', '.ans-timelineobjects'],
    quizSubmit: ['#videoquiz-submit', '.ans-videoquiz-submit'],
    quizContinue: ['#videoquiz-continue'],
    // 目录 / 下一节
    catalog: ['#coursetree', '.posCatalog_select'],
    catalogItem: '.posCatalog_select',
    catalogName: '.posCatalog_name',
    catalogActive: '.posCatalog_active',
    catalogUnfinished: '.orangeNew',
    nextBtn: [
      '#prevNextFocusNext', '.prev_next.next', '.prev_next .next', '.nextChapter',
      '#right1', '#nextChapter', '.chapterNext', 'a.next_lesson_bg',
    ],
    // 顶部步骤页签（学习目标 / 视频 / 章节测验）
    tab: ['.prev_title', 'div.prev_white'],
  };

  const FRAME_TAG = '__cxhframe';

  const IS_TOP = (() => { try { return window.top === window.self; } catch (_) { return false; } })();

  /* ================================================================== *
   * 跨帧总线
   * ================================================================== */
  function toTop(msg) {
    if (IS_TOP) { onFrameMsg(Object.assign({ [FRAME_TAG]: true }, msg)); return; }
    try { window.top.postMessage(Object.assign({ [FRAME_TAG]: true }, msg), '*'); } catch (_) {}
  }

  function allFrames(win, depth) {
    const out = [];
    const d = depth || 0;
    if (d > 4) return out;
    try {
      for (let i = 0; i < win.frames.length; i++) {
        const f = win.frames[i];
        out.push(f);
        out.push.apply(out, allFrames(f, d + 1));
      }
    } catch (_) {}
    return out;
  }

  function broadcastDown(msg) {
    const payload = Object.assign({ [FRAME_TAG]: true }, msg);
    for (const w of allFrames(window)) {
      try { w.postMessage(payload, '*'); } catch (_) {}
    }
  }

  /* 指挥者收各帧汇报 */
  const reports = { player: null, jobs: null };

  function onFrameMsg(d) {
    if (!IS_TOP) return;
    if (d.role === 'player') reports.player = Object.assign({ at: Date.now() }, d.data);
    else if (d.role === 'jobs') reports.jobs = Object.assign({ at: Date.now() }, d.data);
    else if (d.role === 'log') CXH.log(d.line);
  }

  window.addEventListener('message', (ev) => {
    const d = ev.data;
    if (!d || d[FRAME_TAG] !== true) return;
    // 子帧收到的是「命令」
    if (d.cmd) { onCommand(d); return; }
    if (IS_TOP) onFrameMsg(d);
  });

  const commandHandlers = {};
  function onCommand(d) {
    const fn = commandHandlers[d.cmd];
    if (fn) { try { fn(d.args || {}); } catch (_) {} }
  }

  /* ================================================================== *
   * 通用工具
   * ================================================================== */
  function firstEl(list) {
    for (const sel of list) {
      try {
        const el = document.querySelector(sel);
        if (el) return el;
      } catch (_) {}
    }
    return null;
  }

  function firstVisible(list) {
    for (const sel of list) {
      try {
        const els = document.querySelectorAll(sel);
        for (const el of els) if (CXH.visible(el)) return el;
      } catch (_) {}
    }
    return null;
  }

  /** 找视频，必要时穿透 Shadow DOM */
  function findVideo() {
    try {
      const direct = document.getElementById('video_html5_api');
      if (direct) return direct;
      // 裸 <video> 必须可见或者真的有源，否则很可能是模板里的隐藏预览占位元素。
      // 接管占位元素的代价是整个视频课都不工作（还会挡住任务点角色）。
      const all = document.querySelectorAll('video');
      for (const v of all) {
        try { if (CXH.visible(v) || hasSource(v)) return v; } catch (_) {}
      }
    } catch (_) {}
    try {
      const walk = (root, depth) => {
        if (depth > 6 || !root) return null;
        const hosts = root.querySelectorAll('*');
        for (const el of hosts) {
          if (el.shadowRoot) {
            const v = el.shadowRoot.querySelector('video');
            if (v && (CXH.visible(v) || hasSource(v))) return v;
            const deep = walk(el.shadowRoot, depth + 1);
            if (deep) return deep;
          }
        }
        return null;
      };
      return walk(document, 0);
    } catch (_) {
      return null;
    }
  }

  function vcfg() {
    return (CXH.config && CXH.config.video) || CXH.S.DEFAULTS.video;
  }

  /**
   * 找播放媒体：视频优先，没有就找音频。
   * 学习通的音频课（/ananas/modules/audio/）用的是裸 <audio>，
   * 只认 <video> 的话整类音频课都会「失效」。
   */
  function findMedia() {
    const v = findVideo();
    if (v) return v;
    try {
      const audios = document.querySelectorAll('audio');
      for (const a of audios) {
        try { if (CXH.visible(a) || hasSource(a)) return a; } catch (_) {}
      }
    } catch (_) {}
    return null;
  }

  /* ================================================================== *
   * 角色一：播放器
   * ================================================================== */
  const player = {
    video: null,
    lastTime: -1,
    lastChangeAt: 0,
    stallRetries: 0,
    stallLogAt: 0,
    started: false,
    endedHandled: false,
    lastResumeLogAt: 0,
    lastResumeAt: 0,
    lastNoSrcLogAt: 0,
    lastInterruptLogAt: 0,
    everPlayed: false,       // 用户（或页面）是否真的开始播过；关掉自动播放时用它决定要不要抢播
    rateMax: null,           // 平台允许的最高倍速（null = 还没读到）
    rateClamped: false,      // 是否因为平台限制而夹过倍速（只提示一次）
    forcedRate: 0,           // 最近一次实际下发的倍速
    lastRateSetAt: 0,
    rateResetCount: 0,       // 平台连续把倍速改回去的次数（兜底判定）
  };

  /**
   * 播放器到底有没有视频源。
   *
   * 为什么必须判断：**元素还没有源的时候调 play()，paused 会变成 false，
   * 但实际上什么都没播。** 看门狗看到 paused=false 就以为在播，不再抢救；
   * 卡死检测重试 3 次也放弃 —— 于是首播一直失败，用户必须手动点一次「开始」。
   * 这就是「自动播放经常失效 / 要点开始」的根因。
   */
  function hasSource(v) {
    if (!v) return false;
    try {
      if (v.readyState >= 1) return true;              // HAVE_METADATA 以上
      if (isFinite(v.duration) && v.duration > 0) return true;
      // ⚠ 不能只等 readyState>=1：preload="none" 的播放器在调 play() 之前
      // readyState 永远是 0，只等就死锁 —— 真机表现就是「必须手动点开始」。
      // 只要元素上真的挂了源，调 play() 触发加载才是正确做法。
      // 真正会假播放的是「连 src 都没有」的元素（E2E 的 lateVideo 覆盖这一条）。
      if (v.currentSrc) return true;
      if (v.getAttribute && v.getAttribute('src')) return true;
      if (v.querySelector && v.querySelector('source[src]')) return true;
    } catch (_) {}
    return false;
  }

  async function startPlayer() {
    if (player.started) return true;
    const v = findMedia();
    if (!v) return false;

    // 如果这一帧先前被当成 PDF/PPT 阅读课，先停掉阅读推进，避免一边播一边滚。
    try { stopReader(); } catch (_) {}
    player.endedHandled = false;
    player.started = true;
    player.video = v;
    CXH.log('检测到播放器：' + (v.id || v.className || 'video') + '，时长 ' + (v.duration || '?') + 's');

    // 先读平台允许的倍速，再设，避免"设 2x → 平台 pause → 再恢复"的循环
    await detectRateLimit();
    applyRate(true);
    applySilence();

    // 先把看门狗和弹题监听挂上，再去尝试播放。
    // 顺序很重要：播放这一步可能因为「播放器还没拿到 src」而长时间 pending，
    // 排在它后面的话会被一起拖住（E2E 抓到过 —— 弹题监听根本没启动）。
    setInterval(playerTick, 1000);
    startQuizWatcher();

    // 切回这个标签页时立刻校正一次，不要干等下一次心跳。
    // 后台标签页的定时器会被浏览器降频（静默超过 5 分钟后最长一分钟才跑一次），
    // 所以"切回来还是暂停着"是正常现象，这一步就是修它的。
    // 这里读的是隔离世界的 document.hidden，是真实值。
    // 主世界不再伪造可见性 —— 拦平台自己的心跳/存进度反而会被判异常。
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) playerTick();
    });

    v.addEventListener('ended', () => {
      CXH.log('本节视频播放完毕');
      onPlayerEnded();
    });
    v.addEventListener('play', () => { player.everPlayed = true; });

    // 尊重面板上的「自动播放」开关：关掉时不去点 play，等用户自己点。
    if (vcfg().autoPlay) {
      await resume('初始化');
    } else {
      CXH.log('「自动播放」关着，等你手动点播放');
      CXH.status('等你手动播放', 'idle');
    }

    return true;
  }

  /**
   * 设置播放速度。
   *
   * 两个必须同时满足的点（真机诊断报告抓出来的）：
   *   ① 从**内容脚本直接赋值**，同一帧立刻生效 —— 只靠主世界那条消息会漏；
   *   ② 必须**每次心跳都校验**：学习通的播放器初始化完会把 playbackRate 改回 1，
   *      只在 startPlayer 里设一次的话，用户看到的就是 1 倍速。
   */
  async function detectRateLimit() {
    try {
      const r = await CXH.page('rateLimit', {}, 2000);
      if (typeof r === 'number' && isFinite(r) && r > 0) {
        player.rateMax = r;
      }
    } catch (_) {}
  }

  function applyRate(force) {
    const cfg = vcfg();
    let rate = Number(cfg.playbackRate) || 1;
    if (rate > 16) { CXH.log('倍速超过上限 16，已忽略'); return; }

    // 平台允许的上限：视频课 doublespeed=0 时只有 1x，硬设 2x 会被 ratechange
    // 处理器 pause 掉。夹到上限比"看起来 2x、实际 1x"诚实，也不会被判异常。
    if (player.rateMax && rate > player.rateMax) {
      if (!player.rateClamped) {
        player.rateClamped = true;
        CXH.log('本课程允许的最高倍速是 ' + player.rateMax + 'x，已自动夹到上限（再高会被平台暂停）');
        CXH.status('倍速已按课程上限 ' + player.rateMax + 'x', 'warn');
      }
      rate = player.rateMax;
    }
    player.forcedRate = rate;

    if (rate === 1 && !force) return;
    const v = player.video;
    let drifted = false;
    if (v) {
      try {
        if (Math.abs((v.playbackRate || 1) - rate) > 0.01) {
          v.playbackRate = rate;
          drifted = true;
        }
      } catch (_) {}
    }

    if (force || drifted) {
      player.lastRateSetAt = Date.now();
      CXH.page('setRate', { rate }).then((r) => {
        if (force) CXH.log('播放速度设成 ' + rate + 'x（每秒校验，被播放器改回去会重新设）');
      }).catch(() => {});
    }
  }

  /** 这一帧有没有拿到用户交互授权（拿不到时 unmute 可能被浏览器掐掉播放） */
  function hasUserActivation() {
    try {
      const ua = navigator.userActivation;
      if (ua && typeof ua.hasBeenActive === 'boolean') return ua.hasBeenActive;
    } catch (_) {}
    return true;   // 拿不到就当"有"，保持原有行为
  }

  function applySilence() {
    const v = player.video;
    if (!v) return;
    const mode = vcfg().silenceMode || 'volume';
    const active = hasUserActivation();
    try {
      if (mode === 'volume') {
        if (v.volume !== 0) v.volume = 0;
        // 音量已经是 0 了（本来就是静音），muted 只影响浏览器允不允许自动播。
        // 没拿到用户交互时保持 muted —— 否则浏览器会把"带声音的自动播放"掐掉，
        // 表现就是「自动播放经常失效、非要手动点一下」。
        // 拿到交互之后恢复 muted=false，迎合那些读 muted 判定无效观看的平台。
        const wantMuted = !active;
        if (v.muted !== wantMuted) v.muted = wantMuted;
      } else if (mode === 'muted') {
        if (!v.muted) v.muted = true;
      } else {
        if (v.muted && active) v.muted = false;
        if (v.volume === 0) v.volume = 1;
      }
    } catch (_) {}
  }

  let resuming = false;

  /**
   * 调一次 play()，但带超时。
   *
   * 为什么不能直接 await v.play()：**元素还没有 src 时，play() 返回的 promise
   * 永远不会 settle**（既不 resolve 也不 reject）。而真实播放器普遍是「先建
   * <video>、稍后异步挂 src」，正好会撞上这个窗口 —— 一 await 就把后面的
   * 看门狗和弹题监听全卡死，表现是「只改了倍速，然后什么都不干」。
   * E2E 抓到过这个：日志里只有「检测到播放器」，弹题一行都没有。
   */
  function playOnce(v) {
    let p;
    try {
      p = v.play();
    } catch (e) {
      return Promise.reject(e);
    }
    if (!p || typeof p.then !== 'function') return Promise.resolve();
    return Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => {
        const err = new Error('play() 超过 3 秒没有回应');
        err.name = 'PlayTimeout';
        rej(err);
      }, 3000)),
    ]);
  }

  async function resume(reason) {
    const v = player.video;
    if (!v || resuming) return;

    // 没有源就别调 play()（见 hasSource 的注释：会把 paused 变成假 false）
    if (!hasSource(v)) {
      if (Date.now() - player.lastNoSrcLogAt > 15000) {
        player.lastNoSrcLogAt = Date.now();
        CXH.log('播放器还没加载出视频源，先等它（此时不调 play，避免"假装在播"）');
        CXH.status('等播放器加载视频源…', 'busy');
      }
      return;
    }

    resuming = true;
    const mode = vcfg().silenceMode || 'volume';
    try {
      // 先按用户设定的静音方式直接播 —— 多数时候页面已经有了用户手势，
      // 根本不需要动 muted。以前是「无条件先静音」，结果看门狗每秒重试一次，
      // 会把 muted 反复刷成 true，用户的静音设置等于失效。
      applySilence();
      // 已经播完就不要再调 play()，更不要 currentTime=0 ——
      // 那是 seek，平台的进度上报会带 isdrag=1，直接就是「拖动进度条」的异常特征。
      if (v.ended) return;
      await playOnce(v);
    } catch (e) {
      const name = (e && e.name) || '';
      if (name === 'NotAllowedError' && mode !== 'none') {
        // 真的被自动播放策略拦了：临时静音换播放权，播起来再恢复
        try { v.muted = true; } catch (_) {}
        try { await playOnce(v); } catch (_) {}
        setTimeout(applySilence, 500);
      } else if (name && name !== 'AbortError' && name !== 'NotSupportedError' &&
                 name !== 'PlayTimeout') {
        CXH.log('play() 失败：' + name + ' ' + ((e && e.message) || ''));
      }
    } finally {
      resuming = false;
    }

    // 还起不来就点播放器 UI（绕开手势限制最有效的一招）
    if (v.paused) {
      const btn = firstVisible(SEL.playBtn);
      if (btn) CXH.realClick(btn);
    }
  }

  /**
   * 页面上有没有平台自己的"打断层"：验证弹窗、提示弹窗、视频弹题。
   * 这些出现时平台会主动暂停视频，我们**不能**去抢播 —— 硬抢会被当成脚本，
   * 也违背提示本身的意图。等用户处理完（弹层消失）看门狗会自然恢复。
   */
  function interruptionVisible() {
    try {
      const sels = ['.configIframe', '#popIframe', '.ans-customIframeV2'];
      for (const sel of sels) {
        const els = document.querySelectorAll(sel);
        for (const el of els) if (CXH.visible(el)) return true;
      }
      // 弹题由 startQuizWatcher 单独处理，这里也算打断
      if (firstVisible(['.ans-videoquiz', '.tkItem'])) return true;
    } catch (_) {}
    return false;
  }

  function playerTick() {
    if (!CXH.config || !CXH.config.enabled) return;
    const cfg = vcfg();

    // 换节时播放器可能被整块重建，老引用会失效 —— 检测到就重新接管。
    // 用 isConnected 而不是 document.contains：后者对 Shadow DOM 里的节点会误判。
    let v = player.video;
    // 如果先前误接了一个占位 <video>（没有源），而真正的 #video_html5_api 已经出现，
    // 立刻把 player.video 置空，走下面的重新接管逻辑。
    try {
      const direct = document.getElementById('video_html5_api');
      // 只要真正的播放器元素出现，而当前挂的不是它，就切过去。
      // （隐藏预览、占位 video 也可能有源，不能只靠 hasSource 判断。）
      if (direct && direct !== v && (!v || v.id !== 'video_html5_api')) {
        player.video = null;
        v = null;
      }
    } catch (_) {}
    if (!v || !v.isConnected) {
      v = findMedia();
      if (!v) return;
      const isNew = v !== player.video;
      player.video = v;
      if (isNew) {
        player.endedHandled = false;
        player.everPlayed = false;
        player.lastTime = -1;
        player.lastChangeAt = Date.now();
        player.stallRetries = 0;
        applyRate(true);
        applySilence();
        resume('新播放器接管');
        CXH.log('检测到新的播放器实例，已重新接管');
      }
    }

    const now = Date.now();
    const advanced = Math.abs(v.currentTime - player.lastTime) > 0.05;

    // 同一个播放器实例换集时 ended 会回到 false，必须把「已处理播完」复位，
    // 否则下一节播完时 onPlayerEnded 会被吞掉，自动下一节就永远不触发。
    if (!v.ended) player.endedHandled = false;

    // 兜底：如果平台连续把倍速改回低值，说明它不允许更高倍速（rateLimit 读不到时用）
    if (!player.rateMax && player.forcedRate > 1 && v.playbackRate < player.forcedRate - 0.1 &&
        Date.now() - player.lastRateSetAt < 3000) {
      player.rateResetCount++;
      if (player.rateResetCount >= 3) {
        player.rateMax = Math.max(1, v.playbackRate);
        player.rateClamped = true;
        CXH.log('平台连续 ' + player.rateResetCount + ' 次把倍速改回去，判定本课程不允许 ' +
          player.forcedRate + 'x，已按 ' + player.rateMax + 'x 播放');
        CXH.status('倍速已按课程上限 ' + player.rateMax + 'x', 'warn');
      }
    } else if (v.playbackRate >= player.forcedRate - 0.1) {
      player.rateResetCount = 0;
    }

    // 每个心跳都校正一次倍速和静音。
    // 学习通的播放器初始化完会把这两样覆盖回默认值（1 倍速 / muted），
    // 只在 startPlayer 里设一次的话，用户看到的就是「设了 2x 但还在 1x 播」。
    applyRate(false);
    applySilence();

    if (v.ended) {
      reportPlayer(v);
      onPlayerEnded();
      return;
    }

    if (cfg.keepPlaying) {
      if (v.paused && !resuming) {
        if (!cfg.autoPlay && !player.everPlayed) {
          // 自动播放关着、用户也还没手动播过 —— 不要抢播
          player.pausedLogged = false;
        } else if (interruptionVisible()) {
          // 平台弹了验证/提示/弹题：停手等用户处理，别去抢播
          if (now - (player.lastInterruptLogAt || 0) > 30000) {
            player.lastInterruptLogAt = now;
            CXH.log('页面弹出了验证/提示层，先不自动恢复播放，等你处理');
            CXH.status('等你处理页面弹窗', 'warn');
          }
          player.pausedLogged = false;
        } else {
          // 每次「被暂停」只记一条，恢复播放后重置。
          // 平台会反复暂停（失焦/切窗口），按时间节流会把关键那条吞掉。
          if (!player.pausedLogged) {
            player.pausedLogged = true;
            CXH.log('检测到被暂停，已自动恢复播放（' +
              (document.hidden ? '页面在后台' : '页面在前台') + '）');
          }
          // 最多每 3 秒尝试一次恢复 —— 平台能记录播放/暂停事件，
          // 每秒一次 play/pause 拉扯在服务端看起来非常像脚本。
          if (now - (player.lastResumeAt || 0) > 3000) {
            player.lastResumeAt = now;
            resume('被暂停');
          }
        }
      } else if (cfg.stallGuard && !advanced) {
        if (now - player.lastChangeAt > 7000) {
          player.stallRetries++;
          if (player.stallRetries > (cfg.stallMaxRetry || 3)) {
            // 不要永久放弃，也不要每 7 秒刷一条日志：歇 1 分钟再来一轮
            if (now - player.stallLogAt > 60000) {
              player.stallLogAt = now;
              player.stallRetries = 0;
              CXH.log('视频多次卡住不动，暂停重试 1 分钟（可能是网络或视频源问题）');
              CXH.status('视频卡住，稍后重试', 'warn');
            }
            player.lastChangeAt = now;
          } else {
            // ⚠ 绝不能改 currentTime 往回拖。
            // 那是 seek，平台的进度上报里带 isdrag 字段专门记录拖动 ——
            // 「播放进度来回跳」是最典型的异常特征，会直接被判异常。
            // 卡住了就只重新调 play()，让它自然恢复；恢复不了就等用户。
            CXH.log('视频卡住不动，重新尝试播放（第 ' + player.stallRetries + ' 次，不做进度跳转）');
            player.lastChangeAt = now;
            resume('卡住重试');
          }
        }
      }
    }

    if (advanced) {
      player.lastTime = v.currentTime;
      player.lastChangeAt = now;
      player.stallRetries = 0;
    }

    // 真的在播了 → 允许下一次「被暂停」再记一条日志
    if (!v.paused) player.pausedLogged = false;

    reportPlayer(v);
  }

  function reportPlayer(v) {
    const t = v.currentTime || 0;
    const d = v.duration || 0;
    toTop({
      role: 'player',
      data: {
        currentTime: t,
        duration: d,
        paused: !!v.paused,
        ended: !!v.ended,
        rate: v.playbackRate,
        percent: d ? Math.round((t / d) * 100) : 0,
      },
    });
  }

  function onPlayerEnded() {
    if (player.endedHandled) return;
    player.endedHandled = true;
    toTop({ role: 'log', line: '播放器报告：本节已播完' });
    toTop({ role: 'player', data: { ended: true, currentTime: player.video ? player.video.currentTime : 0, duration: player.video ? player.video.duration : 0, percent: 100 } });
  }

  commandHandlers['player:resume'] = () => resume('远程指令');
  commandHandlers['player:rate'] = () => applyRate(true);
  commandHandlers['player:silence'] = () => applySilence();

  /* ================================================================== *
   * 角色一附：弹题处理
   * ================================================================== */
  let quizBusy = false;
  let lastQuizText = '';

  function popupVisible() {
    if (firstVisible(SEL.quizSubmit)) return true;
    // 有些模板的提交按钮在选中选项前是隐藏的 —— 只看按钮会漏掉弹题。
    // 只认真正的弹题容器；.ans-timelineobjects 是常驻时间轴，不能当弹题判据。
    const root = firstVisible(['.ans-videoquiz', '.tkItem']);
    return !!(root && CXH.visible(root));
  }

  function popupOptions() {
    const root = firstEl(SEL.quizRoot) || document;
    const out = [];
    try {
      const els = root.querySelectorAll('.ans-videoquiz-opt, .tkItem label');
      els.forEach((el, i) => {
        const t = CXH.text(el);
        if (t) out.push({ index: i, text: t, el });
      });
    } catch (_) {}
    // 兜底：整个文档找一遍
    if (!out.length) {
      try {
        document.querySelectorAll('.ans-videoquiz-opt').forEach((el, i) => {
          const t = CXH.text(el);
          if (t) out.push({ index: i, text: t, el });
        });
      } catch (_) {}
    }
    return out;
  }

  function popupStem(options) {
    const root = firstEl(SEL.quizRoot);
    if (!root) return '';
    let t = CXH.text(root);
    for (const o of options) t = t.split(o.text).join(' ');
    // 去掉常见的按钮文案
    t = t.replace(/提交|继续|确定|答案解析/g, ' ').replace(/\s+/g, ' ').trim();
    return t.slice(0, 600);
  }

  /** 数字题型编码 → 我们的题型名（编码表来自 ocsjs 源码注释） */
  function typeFromCode(code) {
    const n = Number(code);
    if (n === 0) return 'single';
    if (n === 1) return 'multi';
    if (n === 2) return 'short';
    if (n === 3) return 'judge';
    if (n === 4 || n === 8) return 'fill';
    return 'single';
  }

  function startQuizWatcher() {
    setInterval(async () => {
      if (quizBusy) return;
      if (!CXH.config || !CXH.config.enabled) return;
      if (!popupVisible()) { lastQuizText = ''; return; }
      const options = popupOptions();
      const stem = popupStem(options);
      // 同一题已经处理过就跳过，避免反复点
      const sig = stem + '|' + options.map((o) => o.text).join('|');
      if (sig === lastQuizText) return;
      lastQuizText = sig;
      await solvePopup(stem, options);
    }, 1200);
  }

  async function solvePopup(stem, options) {
    quizBusy = true;
    const mode = vcfg().popupQuiz || 'ask';
    try {
      CXH.log('检测到视频弹题：' + stem.slice(0, 40) + '…');
      CXH.status('正在作答弹题', 'busy');

      if (mode === 'manual') {
        CXH.log('按设置未自动作答，请手动点击选项');
        CXH.status('弹题等你手动作答', 'warn');
        return;
      }

      const optList = options.map((o, i) => ({
        label: String.fromCharCode(65 + i),
        text: o.text,
      }));

      if (mode === 'first') {
        clickOptionByIndex(0);
        await submitAndContinue();
        return;
      }

      // ---- ask 模式：题库 → AI → 官方校验接口 ----
      const probe = await CXH.page('probeQuiz').catch(() => ({}));
      const item = (probe.items || [])[0] || {};
      const qtype = typeFromCode(item.questionType);

      // 候选顺序：先试题库/AI 给的答案（大概率一次命中），再全量兜底
      const candidateOrder = [];

      let bankAnswer = null;
      try {
        const r = await CXH.bankLookup(stem);
        if (r && r.answer) { bankAnswer = r.answer; CXH.log('题库命中：' + r.answer + '（' + r.how + '）'); }
      } catch (e) { CXH.log('查题库失败：' + e.message); }

      let aiAnswer = null;
      if (!bankAnswer && CXH.config.quiz.answerSourceOrder.includes('ai') && CXH.config.ai.enabled && CXH.config.ai.apiKey) {
        try {
          const res = await CXH.send('CXH_AI_ANSWER', {
            questions: [{ id: 'popup', type: qtype, stem, options: optList }],
            context: { course: courseName(), chapter: currentChapterName() },
          });
          aiAnswer = res.answers && res.answers['popup'];
          if (aiAnswer) CXH.log('AI 给出答案：' + aiAnswer);
        } catch (e) {
          CXH.log('AI 答题失败：' + e.message);
        }
      }

      const preferred = bankAnswer || aiAnswer;
      if (preferred) {
        const letters = CXH.resolveChoice(preferred, optList, qtype);
        for (const L of letters) {
          const o = optList.find((x) => x.label === L);
          if (o) candidateOrder.push(o.text);
        }
      }

      // ---- 用播放器自己的校验接口验真 ----
      const hasValidation = !!(probe.validationUrl);
      let chosenIndex = -1;

      if (hasValidation) {
        const all = optList.map((o) => o.text).filter((t) => candidateOrder.indexOf(t) < 0);
        const candidates = candidateOrder.concat(all);
        // 校验接口可能收「选项文本」也可能收「字母」，两种都备着
        const withLabels = candidates.slice();
        for (const o of optList) if (withLabels.indexOf(o.label) < 0) withLabels.push(o.label);

        try {
          const rv = await CXH.page('validate', {
            validationUrl: probe.validationUrl,
            resourceId: item.resourceId,
            memberinfo: item.memberinfo,
            candidates: withLabels,
          }, 30000);
          if (rv && rv.answer) {
            chosenIndex = optList.findIndex((o) => o.text === rv.answer || o.label === rv.answer);
            CXH.log('校验接口确认答案：' + rv.answer + '（试了 ' + ((rv.tried || []).length) + ' 次）');
            if (chosenIndex >= 0) {
              // 存选项原文而不是字母：下次选项顺序变了也能命中
              bankPut(stem, optList[chosenIndex].text, optList, 'verified');
            }
          } else {
            CXH.log('校验接口没能确认答案，回退用题库/AI 的答案');
          }
        } catch (e) {
          CXH.log('校验接口调用失败：' + e.message);
        }
      }

      if (chosenIndex < 0 && candidateOrder.length) {
        chosenIndex = optList.findIndex((o) => o.text === candidateOrder[0]);
        if (chosenIndex >= 0) CXH.log('未经验证，直接采用：' + optList[chosenIndex].label);
      }

      if (chosenIndex < 0) {
        CXH.log('弹题没拿到可用答案，按设置停手等你手动作答');
        CXH.status('弹题需你手动作答', 'warn');
        return;
      }

      clickOptionByIndex(chosenIndex);
      await CXH.sleep(350);
      await submitAndContinue();
    } catch (e) {
      CXH.log('弹题处理出错：' + e.message);
      CXH.status('弹题处理失败', 'err');
    } finally {
      quizBusy = false;
    }
  }

  function clickOptionByIndex(i) {
    const options = popupOptions();
    if (!options.length) return;
    const o = options[Math.max(0, Math.min(options.length - 1, i))];
    // 优先点内部 label / input，学习通的事件委托挂在它们上面
    const inner = o.el.querySelector && (o.el.querySelector('input') || o.el.querySelector('label'));
    CXH.realClick(inner || o.el);
    CXH.log('已选择第 ' + (i + 1) + ' 个选项：' + o.text.slice(0, 30));
  }

  async function submitAndContinue() {
    const btn = firstVisible(SEL.quizSubmit);
    if (btn) {
      CXH.realClick(btn);
      CXH.log('已提交弹题答案');
    } else {
      CXH.log('没找到弹题提交按钮，可能选项点击后自动提交');
    }
    // 等「继续」按钮出现
    const cont = await CXH.waitFor(() => {
      const b = document.querySelector('#videoquiz-continue');
      return b && CXH.visible(b) ? b : null;
    }, { timeout: 10000, interval: 300 });
    if (cont) {
      CXH.realClick(cont);
      CXH.log('已点「继续」恢复播放');
      CXH.status('弹题已通过', 'run');
      await CXH.sleep(500);
      resume('弹题后恢复');
    } else {
      CXH.log('没等到「继续」按钮。如果视频停住不动，请手动点一下页面的继续。');
      CXH.status('弹题可能未通过', 'warn');
    }
  }

  async function bankPut(stem, answer, optList, source) {
    if (!CXH.config.quiz.learnFromAi && source !== 'verified') return;
    try {
      await CXH.bankPut(stem, answer, {
        type: 'single',
        options: optList,
        source: source || 'ai',
      });
      CXH.log('答案已写入本地题库，下次直接命中');
    } catch (e) { /* 写库失败不影响播放 */ }
  }

  function courseName() {
    try {
      return CXH.firstText(document, ['.courseName', '.chapterText', 'h1 a', '.prev_title']) || document.title.replace(/[-_].*$/, '');
    } catch (_) { return ''; }
  }

  function currentChapterName() {
    try {
      const active = document.querySelector('.posCatalog_active .posCatalog_name');
      return CXH.text(active) || document.title;
    } catch (_) { return ''; }
  }

  /* ================================================================== *
   * 角色二：任务点（cards 帧）
   * ================================================================== */
  let jobsStarted = false;

  /** 从任务点的 iframe src 判断它是哪种模块（视频 / 音频 / 测验 / 阅读…） */
  function jobType(el) {
    try {
      const f = el.querySelector('iframe');
      const src = (f && (f.getAttribute('src') || '')) || '';
      const m = src.match(/\/ananas\/modules\/([a-z0-9_-]+)\//i);
      if (m) return m[1].toLowerCase();

      // 有些模板不给 ananas 路径 —— 退到 data 属性、图标 class、整体 class 上找线索
      const d = f && (f.getAttribute('data') || el.getAttribute('data'));
      if (d) {
        try {
          const o = JSON.parse(d);
          const t = o && (o.type || o.module || o.moduleName);
          if (t) return String(t).toLowerCase();
        } catch (_) {}
      }
      const icon = (el.classList && el.classList.contains('ans-job-icon'))
        ? el : el.querySelector('.ans-job-icon');
      const hint = String((icon && icon.className) || '') + ' ' + String(el.className || '') + ' ' + src;
      if (/video/i.test(hint)) return 'video';
      if (/audio/i.test(hint)) return 'audio';
      if (/work|exam|homework/i.test(hint)) return 'work';
      if (/ppt/i.test(hint)) return 'ppt';
      if (/pdf/i.test(hint)) return 'pdf';
      if (/book|ebook/i.test(hint)) return 'innerbook';
    } catch (_) {}
    return 'unknown';
  }

  const JOB_LABEL = {
    video: '视频', audio: '音频', work: '章节测验', ppt: 'PPT',
    pdf: 'PDF', innerbook: '电子书', unknown: '未知任务',
  };

  function startJobs() {
    if (jobsStarted) return true;
    // 两种任务点标记都认：.ans-attach-ct 是常规卡片，.ans-job-icon 是另一套模板。
    // 但**不能**把两个选择器拼在一起查：常规模板里 .ans-job-icon 是卡片的子元素，
    // 拼起来会把同一张卡片数两次，任务点永远"没完成"，自动下一节就废了。
    // 有主选择器就只用主选择器，一个都没有才退回备用选择器。
    let JOB_SEL = SEL.attach[0];
    let attaches = document.querySelectorAll(JOB_SEL);
    if (!attaches.length) {
      JOB_SEL = SEL.attach[1];
      attaches = document.querySelectorAll(JOB_SEL);
    }
    if (!attaches.length) return false;
    jobsStarted = true;
    const tick = () => {
      try {
        const list = Array.from(document.querySelectorAll(JOB_SEL));
        if (!list.length) return;
        const total = list.length;
        let finished = 0;
        const unfinished = [];
        for (const el of list) {
          if (el.classList.contains(SEL.finishedClass) || el.querySelector('.' + SEL.finishedClass)) {
            finished++;
          } else {
            unfinished.push(jobType(el));
          }
        }
        // 把「还没完成的是些什么」一并上报 —— 指挥者靠它判断该不该跳下一节，
        // 也靠它给出人能看懂的原因（而不是干等着不动）
        toTop({ role: 'jobs', data: { total, finished, done: finished >= total, unfinished } });
      } catch (_) {}
    };

    tick();
    setInterval(tick, 2000);

    // class 变化立刻上报，比 2 秒轮询更及时
    try {
      const mo = new MutationObserver(tick);
      mo.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
    } catch (_) {}

    CXH.log('检测到 ' + attaches.length + ' 个任务点：' +
      Array.from(attaches).map((el) => JOB_LABEL[jobType(el)] || jobType(el)).join('、'));
    return true;
  }

  /* ================================================================== *
   * 角色三：指挥者（顶层）
   * ================================================================== */
  const conductor = {
    lastNextAt: 0,
    waitLogAt: 0,
    started: false,
    jumpAttempts: 0,      // 连续点了几次「下一节」都没检测到换节
    backoffUntil: 0,      // 冷却到这个时间点再试（不是永久放弃）
  };

  /** 正在验证上一次跳转有没有生效 —— 期间不要再点，免得连点 */
  let verifyingJump = false;

  function startConductor() {
    // 防重入：反复点「开始」不能叠加定时器
    if (conductor.started) return true;
    // 目录存在才认为自己是课程页
    const catalog = document.querySelector(SEL.catalog[0]) || document.querySelectorAll(SEL.catalogItem);
    let hasCatalog = (catalog && (catalog.length === undefined || catalog.length > 0));

    // 有些模板的目录在别的 frame 里，或者类名不一样 —— 只要有「下一节」按钮
    // 就当它是课程页。以前这种情况 startConductor 直接返回 false，
    // 整个自动连播就没启动过（「自动下一节失效」的另一个原因）。
    if (!hasCatalog) hasCatalog = !!findNextButton();

    if (!hasCatalog) return false;

    conductor.started = true;
    CXH.log('顶层：已接管课程页，等待任务点完成后自动跳转');
    setInterval(conductorTick, 1500);
    return true;
  }

  function conductorTick() {
    if (!CXH.config || !CXH.config.enabled) return;
    const cfg = vcfg();
    const p = reports.player;
    const j = reports.jobs;
    const now = Date.now();

    // 状态显示
    if (p && p.duration) {
      CXH.status(p.percent + '% · ' + fmt(p.currentTime) + '/' + fmt(p.duration), p.paused ? 'warn' : 'run');
    } else if (j && j.total) {
      CXH.status('任务点 ' + j.finished + '/' + j.total, j.done ? 'run' : 'busy');
    }

    if (!cfg.autoNext) return;

    // 正在验证上次跳转 / 还在冷却期 → 不做跳转判断，免得连点锤平台。
    // 注意：冷却不是「永久放弃」—— 有些模板的目录标记更新很慢，
    // 一旦永久放弃，整门课的自动连播就废了（这是之前「会失效」的原因之一）。
    if (verifyingJump) return;
    if (now < (conductor.backoffUntil || 0)) return;

    /* 判「本节完成」，三种情况算完成：
     *   ① 任务点全绿
     *   ② 视频/音频播完了，而且**剩下的未完成任务点只有视频/音频** ——
     *      这种是平台还没把 class 刷成已完成。以前只会干等，结果就是"看完不跳"。
     *   ③ 压根没有任务点信息（纯视频页），播放器播完即可
     */
    const jobsDone = !!(j && j.total > 0 && j.done);
    const playerEnded = !!(p && (p.ended || (p.duration > 0 && p.duration - p.currentTime < 1.5)));
    const noJobs = !j || !j.total;
    const left = (j && j.unfinished) || [];
    const onlyMediaLeft = playerEnded && left.length > 0 && left.every((t) => /video|audio/i.test(t));

    let ready = false;
    let why = '';
    if (jobsDone) { ready = true; why = '任务点全部完成'; }
    else if (onlyMediaLeft) { ready = true; why = '只剩视频任务点没刷状态'; }
    else if (playerEnded && noJobs) { ready = true; why = '无任务点的纯视频页已播完'; }

    // 用户显式打开了「没做完也跳」—— 用它兜住那些平台不给标记的奇葩章节
    const forceJump = !ready && cfg.autoNextForce && playerEnded;

    if (!ready && !forceJump) {
      const stale = (!p || now - p.at > 5000) && (!j || now - j.at > 5000);
      if (stale) return;
      // 有非视频任务没完成（比如章节测验）→ 不要乱跳，但要说清是什么
      if (j && !j.done && playerEnded && now - conductor.waitLogAt > 20000) {
        conductor.waitLogAt = now;
        const names = left.map((t) => (JOB_LABEL[t] || t)).join('、') || '未知任务';
        CXH.log('视频已播完，但本节还有 ' + (j.total - j.finished) + ' 个任务点没完成：' + names +
          '。等你处理完再自动跳下一节（面板上能看到当前答案）。');
        CXH.status('等你完成：' + names, 'warn');
      }
      return;
    }

    // 冷却，避免连点
    if (now - conductor.lastNextAt < Math.max(1500, cfg.nextDelayMs)) return;
    conductor.lastNextAt = now;

    if (forceJump && now - conductor.waitLogAt > 15000) {
      conductor.waitLogAt = now;
      CXH.log('⚠ 已开启「任务点没做完也跳」：本节还有 ' +
        (j ? (j.total - j.finished) : '?') + ' 个任务点未完成，按你的设置跳转');
    } else if (ready && why) {
      CXH.log('判定本节完成（' + why + '），准备进入下一节');
    }

    goNext();
  }

  /** 目录项是不是被锁住了（不同模板用了不同标记，全都认一下） */
  function catalogLocked(el, nameEl) {
    try {
      const cls = String(el.className || '') + ' ' + String((nameEl && nameEl.className) || '');
      if (/lock|disable|gray|orange01/i.test(cls)) return true;
      if (el.querySelector('.lock, .orange01, .icon-lock')) return true;
    } catch (_) {}
    return false;
  }

  /**
   * 找「下一节」。先按已知选择器，再按文案兜底。
   * 注意：选择器命中但被判定成"不可见"时不要立刻放弃 ——
   * 有些模板的翻页按钮是零尺寸图标，我们的可见性判断会误判。
   */
  /** 按钮是不是真的可点（禁用/锁定状态的「下一节」点了也没用，还会被平台记一次无效操作） */
  function clickable(el) {
    try {
      if (!el) return false;
      if (el.disabled) return false;
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return false;
      const cn = String(el.className || '');
      if (/\b(disabled|lock|locked)\b/i.test(cn)) return false;
    } catch (_) {}
    return true;
  }

  function findNextButton() {
    for (const sel of SEL.nextBtn) {
      let el = null;
      try { el = document.querySelector(sel); } catch (_) {}
      if (!el || !clickable(el)) continue;
      if (CXH.visible(el)) return { el, how: sel };
      let st = null;
      try { st = getComputedStyle(el); } catch (_) {}
      if (st && st.display !== 'none' && st.visibility !== 'hidden') {
        return { el, how: sel + '（弱可见）' };
      }
    }
    // 文案兜底
    try {
      const cands = document.querySelectorAll('a, button, span, div, li');
      for (const el of cands) {
        const t = CXH.text(el);
        if (!t || t.length > 12) continue;
        if (!/^(下一节|下一章|下一课|下一个)$/.test(t)) continue;
        if (!CXH.visible(el)) continue;
        let hasInner = false;
        for (const c of el.children) {
          if (/^(下一节|下一章|下一课|下一个)$/.test(CXH.text(c))) { hasInner = true; break; }
        }
        if (hasInner) continue;   // 取最内层那个
        if (!clickable(el)) continue;
        return { el, how: '文案匹配' };
      }
    } catch (_) {}
    return null;
  }

  /**
   * 当前章节的标识，用来验证「点了下一节之后是不是真的换节了」。
   *
   * 只看 .posCatalog_active 是不够的：有些模板根本不移动这个 class，
   * 结果每次跳转都被判成「没换节」，试三次就永久放弃自动连播。
   * 所以多取几个信号拼起来：
   */
  function currentChapterKey() {
    const parts = [];
    try {
      const active = document.querySelector('.posCatalog_active');
      if (active) parts.push(CXH.text(active).slice(0, 40));
    } catch (_) {}
    try {
      // 卡片帧 src 里带 knowledgeid —— 换节时它一定会变，比目录标记可靠
      const f = document.querySelector('#iframe');
      const src = f ? String(f.getAttribute('src') || '') : '';
      const m = src.match(/knowledgeid=(\d+)/i);
      if (m) parts.push('kid:' + m[1]);
      else if (src) parts.push('src:' + src.slice(-40));
    } catch (_) {}
    try {
      const btn = document.querySelector(SEL.nextBtn[0]);
      const href = btn && btn.getAttribute('href');
      if (href && !/^javascript:/i.test(href)) parts.push('href:' + href);
    } catch (_) {}
    return parts.join('|');
  }

  /**
   * 点完确认有没有真的换节。
   * 没换就记一次失败；连续失败就**退避一分钟**再试，而不是永久放弃 ——
   * 永久放弃会让整门课的自动连播彻底失效。
   */
  async function verifyJump(before) {
    verifyingJump = true;
    try {
      await CXH.sleep(6000);
      const after = currentChapterKey();
      if (before && after && before === after) {
        conductor.jumpAttempts++;
        if (conductor.jumpAttempts >= 3) {
          conductor.jumpAttempts = 0;
          conductor.backoffUntil = Date.now() + 60000;
          CXH.log('⚠ 连着几次点「下一节」都没检测到换节。先歇 1 分钟再试 —— ' +
            '有些模板的目录标记更新很慢。如果一直这样，请手动点一次，' +
            '或者在设置里打开「没做完也跳」。');
          CXH.status('跳转没验证成功，1 分钟后重试', 'warn');
        } else {
          CXH.log('⚠ 点了「下一节」但没检测到换节（第 ' + conductor.jumpAttempts + ' 次）');
        }
      } else {
        conductor.jumpAttempts = 0;
        conductor.backoffUntil = 0;
      }
    } finally {
      verifyingJump = false;
    }
  }

  let lastNoNextLogAt = 0;

  function goNext() {
    const before = currentChapterKey();

    // 1) 官方「下一节」按钮
    const found = findNextButton();
    if (found) {
      CXH.log('本节已完成，点「下一节」（' + found.how + '）');
      CXH.realClick(found.el);
      CXH.status('正在进入下一节', 'busy');
      resetReports();
      verifyJump(before);
      return;
    }

    // 2) 退而求其次：目录里当前节的下一项
    const items = Array.from(document.querySelectorAll(SEL.catalogItem));
    if (items.length) {
      const idx = items.findIndex((el) =>
        el.classList.contains('posCatalog_active') || !!el.querySelector('.posCatalog_active'));

      // 找不到「当前节」标记时**绝不能**从第 0 项开始点 —— 那会往回跳到第一节。
      // 这里原来写的是 for (let i = idx + 1; ...)，idx 为 -1 时就踩了这个坑。
      if (idx < 0) {
        CXH.log('目录里找不到「当前节」标记，已停止自动跳转（避免误跳到别的章节）');
        CXH.status('需要你手动进入下一节', 'warn');
        return;
      }

      for (let i = idx + 1; i < items.length; i++) {
        const nameEl = items[i].querySelector(SEL.catalogName) || items[i];
        if (catalogLocked(items[i], nameEl)) continue;
        CXH.log('本节已完成，跳转下一节目录项：' + CXH.text(nameEl).slice(0, 24));
        CXH.realClick(nameEl);
        CXH.status('正在进入下一节', 'busy');
        resetReports();
        verifyJump(before);
        return;
      }
      CXH.log('已经是最后一节了，没有可跳转的下一节');
      CXH.status('全部完成', 'run');
      CXH.setBadge('OK', '#16a34a');
      return;
    }

    // 3) 都没有 —— 静默停住，绝不乱点（30 秒内只提示一次，别刷屏）
    if (Date.now() - lastNoNextLogAt > 30000) {
      lastNoNextLogAt = Date.now();
      CXH.log('没找到「下一节」按钮，也没找到课程目录，已停止自动跳转（不强行点击，避免触发平台校验）');
      CXH.status('需要你手动进入下一节', 'warn');
    }
  }

  function resetReports() {
    reports.player = null;
    reports.jobs = null;
    player.endedHandled = false;
    player.lastTime = -1;
  }

  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return m + ':' + String(r).padStart(2, '0');
  }

  /* ================================================================== *
   * 角色四：阅读类任务点（PPT / PDF / 电子书）
   *
   * 这类课时**没有视频**，以前插件在这一帧找不到 video 就什么都不做 ——
   * 表现就是「不是视频的课会失效」。平台通常按「翻到底」来记完成，
   * 所以这里向下滚动推进。尽力而为：如果平台的完成条件不是这个，
   * 会在日志里说清楚，让人工接管。
   * ================================================================== */
  const reader = { started: false, timer: null, bottomHits: 0, pageTurns: 0, ticks: 0 };

  function isReaderFrame() {
    // ⚠ 播放器帧绝不能当阅读帧处理：它一开始可能还没有 <video>（异步插入），
    // 里面也可能存在 #reader / canvas 之类的元素。一旦误判，阅读角色会"抢占"
    // 这一帧，导致轮询等待不再启动，播放器永远接管不到（真机诊断报告抓到的）。
    try {
      if (/ananas\/modules\/(video|audio)/i.test(location.href)) return false;
    } catch (_) {}

    // 1) URL 是最可靠的判据。
    //    - 外层：/ananas/modules/{ppt,pdf,innerbook,doc,read}/index.html
    //    - 真 PDF/PPT 的正文在 /mooc-ans/screen/file?objectid=... 这个**同源 iframe** 里。
    //      以前没认这个 URL：外层只看到 iframe，内层又不接管 —— 这就是"PDF 识别不行"。
    try {
      const href = location.href;
      if (/ananas\/modules\/(ppt|pdf|innerbook|doc|read|word|excel|office)/i.test(href)) return true;
      if (/innerbook|ebook|pdfview|screen\/file/i.test(href)) return true;
    } catch (_) {}

    // 2) 内容特征（只在子 frame 里用，而且必须"确实像阅读器"）
    if (IS_TOP) return false;
    try {
      // 有播放器元素就绝不是阅读帧
      if (document.querySelector('video, audio')) return false;
      // #panView 是学习通 PDF/PPT 模块里真正装正文的 iframe；
      // 其余是 PDF.js / PPT / 电子书的已知容器。
      // 不用裸 canvas 做判据（播放器/图表里到处都是，误判代价太大）。
      // 必须可见：很多模板会在页面里塞隐藏的 .pdf-container 模板。
      const known = document.querySelector('#panView, #viewerContainer, .pdfViewer, .pdf-container, .ans-ppt, .ans-pdf, .innerbook-wrap, .imglook');
      if (known && CXH.visible(known)) return true;
    } catch (_) {}
    return false;
  }

  /** 找出某个 document 里所有"真的能滚"的容器。PDF.js 之类往往滚的是内层 div 而不是 window */
  function scrollTargets(doc) {
    const scope = doc || document;
    const view = (() => { try { return scope.defaultView || window; } catch (_) { return window; } })();
    const out = [];
    try {
      const d = scope.scrollingElement || scope.documentElement;
      if (d && d.scrollHeight > d.clientHeight + 40) out.push(d);
    } catch (_) {}
    try {
      const all = scope.querySelectorAll('div, main, section, article');
      let n = 0;
      for (const el of all) {
        if (n >= 4) break;
        if (el.clientHeight < 120) continue;
        if (el.scrollHeight <= el.clientHeight + 60) continue;
        let oy = '';
        // ⚠ 必须用元素自己那个 document 的 view：拿外层 window.getComputedStyle
        // 去算 iframe 里的元素，部分浏览器会抛错，内层滚动容器就漏掉了。
        try { oy = view.getComputedStyle(el).overflowY; } catch (_) {}
        if (!/auto|scroll|overlay/i.test(oy)) continue;
        out.push(el);
        n++;
      }
    } catch (_) {}
    return out;
  }

  /**
   * 把同一帧里能访问到的同源 iframe document 也收进来。
   * 学习通 PDF/PPT 的正文就在 #panView → /mooc-ans/screen/file 里，
   * 外层 document 本身往往一点都滚不动。
   */
  function sameOriginDocs(root, depth, out) {
    const list = out || [];
    if (!root || depth > 2) return list;
    if (list.indexOf(root) < 0) list.push(root);
    let frames = [];
    try { frames = root.querySelectorAll('iframe'); } catch (_) {}
    for (const f of frames) {
      try {
        const d = f.contentDocument;
        if (d && d.documentElement) sameOriginDocs(d, depth + 1, list);
      } catch (_) {}
    }
    return list;
  }

  function stopReader() {
    if (reader.timer) { clearInterval(reader.timer); reader.timer = null; }
    if (!reader.started) return;
    reader.started = false;
    reader.ticks = 0;
    reader.bottomHits = 0;
    reader.pageTurns = 0;
    CXH.log('播放器已接管，停止阅读类自动推进');
  }

  /** 跨 document 的可见性判断（CXH.visible 用的是外层 window） */
  function visibleIn(scope, el) {
    try {
      if (!el || !el.getClientRects || !el.getClientRects().length) return false;
      const view = (scope && scope.defaultView) || window;
      const st = view.getComputedStyle(el);
      return st.visibility !== 'hidden' && st.display !== 'none' && st.opacity !== '0';
    } catch (_) {
      return false;
    }
  }

  /** 分页式阅读器：找「下一页」点一下 */
  function clickNextPage(doc) {
    const scope = doc || document;
    const sels = ['.button.next', '.next-page', '.page-next', '#next', '#nextPage',
      '.pdf-toolbar .next', '[class*="nextPage"]', '[class*="next-page"]'];
    for (const sel of sels) {
      let el = null;
      try { el = scope.querySelector(sel); } catch (_) {}
      if (el && visibleIn(scope, el) && !/disabled/i.test(String(el.className || ''))) {
        CXH.realClick(el);
        return true;
      }
    }
    try {
      const cands = scope.querySelectorAll('button, a, span');
      for (const el of cands) {
        const t = CXH.text(el);
        if (!t || t.length > 8) continue;
        if (!/^(下一页|下一頁|Next|next)$/.test(t)) continue;
        if (!visibleIn(scope, el)) continue;
        CXH.realClick(el);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function startReader() {
    if (reader.started) return false;
    if (!isReaderFrame()) return false;
    reader.started = true;
    reader.ticks = 0;
    reader.bottomHits = 0;
    reader.pageTurns = 0;

    const docs0 = sameOriginDocs(document, 0);
    let n0 = 0;
    for (const d of docs0) { try { n0 += scrollTargets(d).length; } catch (_) {} }
    CXH.log('本帧是阅读类任务点（PPT/PDF/电子书）：' +
      (document.querySelector('canvas') ? 'canvas 渲染' : (document.querySelector('embed, object') ? 'embed 渲染' : '普通文档')) +
      '，同源文档 ' + docs0.length + ' 个，可滚容器 ' + n0 + ' 个');
    CXH.status('阅读内容自动推进中', 'run');

    reader.timer = setInterval(() => {
      reader.ticks++;
      if (reader.ticks > 450) {   // 最多推进约 15 分钟（长 PDF 真有可能要这么久）
        clearInterval(reader.timer); reader.timer = null;
        CXH.log('阅读类任务点处理超时（约 15 分钟），停止自动推进，请手动看完。');
        CXH.status('阅读内容需要你手动看完', 'warn');
        return;
      }
      if (reader.ticks === 150) {
        CXH.log('阅读内容已经推进约 5 分钟，继续（最长 15 分钟）');
      }

      let moved = false;
      const docs = sameOriginDocs(document, 0);
      for (const doc of docs) {
        const targets = scrollTargets(doc);
        for (const el of targets) {
          try {
            const before = el.scrollTop;
            const step = Math.max(240, Math.round((el.clientHeight || 600) * 0.9));
            el.scrollTop = before + step;
            // 有些阅读器只监听 scroll 事件做懒加载，手动派发一下
            try { el.dispatchEvent(new Event('scroll', { bubbles: true })); } catch (_) {}
            // 还有一类（WPS/图片阅读器）只认 wheel，不认 scrollTop
            try {
              const view = (doc && doc.defaultView) || window;
              el.dispatchEvent(new view.WheelEvent('wheel', {
                deltaY: step, bubbles: true, cancelable: true,
              }));
            } catch (_) {}
            if (el.scrollTop > before + 4) moved = true;
          } catch (_) {}
        }
        // 滚 window 本身（有些阅读器滚的是 documentElement，不是内层 div）
        try {
          const win = doc.defaultView;
          if (win) {
            const before = win.scrollY || 0;
            win.scrollBy(0, Math.max(240, Math.round((win.innerHeight || 600) * 0.9)));
            if ((win.scrollY || 0) > before + 4) moved = true;
          }
        } catch (_) {}
      }

      if (moved) {
        reader.bottomHits = 0;
        return;
      }

      // 滚不动了 = 到底 → 可能是分页式，试着翻页
      let turned = false;
      for (const doc of docs) {
        if (clickNextPage(doc)) { turned = true; break; }
      }
      if (turned) {
        reader.pageTurns++;
        reader.bottomHits = 0;
        CXH.log('已到底，翻到下一页（第 ' + reader.pageTurns + ' 次）');
        return;
      }

      reader.bottomHits++;
      if (reader.bottomHits === 1) CXH.log('已到底，等平台记一下完成状态');
      if (reader.bottomHits >= 4) {
        clearInterval(reader.timer); reader.timer = null;
        reader.started = false;
        CXH.log('阅读类任务点处理结束（滚到底且没有可翻的下一页）。' +
          '如果这一节还没被标记完成，说明平台的判定条件不是"翻到底"，需要你手动看一遍。');
        CXH.status('阅读内容已到底，可能要手动看', 'warn');
      }
    }, 2000);
    return true;
  }

  /* ================================================================== *
   * 对外接口
   * ================================================================== */
  let attachTimer = null;
  let attachTries = 0;
  let attachLogged = false;

  /** 试一次接管。返回 true 表示这一帧已经有角色了。 */
  async function tryAttach() {
    // ⚠ 任务点优先于播放器。
    // 课程目录/cards 帧里可能有一个**隐藏的预览 <video>**（没有源、也不可见）。
    // 旧顺序先 startPlayer，它会把这种占位元素当成播放器接管，
    // 于是这一帧再也不会去跑 startJobs —— 任务点永远不上报，自动下一节必然失效。
    // 真正播放器所在的是独立 iframe（/ananas/modules/video/），那里没有 .ans-attach-ct。
    if (startJobs()) {
      if (!attachLogged) { attachLogged = true; CXH.log('本帧角色：任务点'); }
      return true;
    }
    if (await startPlayer()) {
      if (!attachLogged) { attachLogged = true; CXH.log('本帧角色：播放器'); }
      return true;
    }
    if (IS_TOP && startConductor()) return true;

    // 阅读类是「附带角色」：它**不阻止继续重试**。
    // 播放器帧一开始没有 <video>、或者某个模板里恰好有个 pdf 容器，
    // 都可能误判成阅读帧；如果这时就返回 true 并把轮询关掉，
    // 真正后到的播放器就永远接管不到了（真机诊断抓到的就是这个）。
    if (startReader() && !attachLogged) {
      attachLogged = true;
      CXH.log('本帧角色：阅读类任务点（仍会继续等待视频，以防它其实是播放器帧）');
    }

    // 都不是 —— 可能是「学习目标」页签挡在前面
    maybeSwitchToVideoTab();
    return false;
  }

  /**
   * 真实页面是**异步渲染**的：播放器往往比 content script 晚几秒才插进 DOM，
   * 任务点卡片、课程目录也一样。所以只试一次就放弃 = 页面上什么都不发生。
   *
   * 这就是「视频播放没反应」的主因，而且它一挂会连带一串：
   * 播放器没接管 → 看门狗不跑（鼠标移开就不会自动恢复）→ 弹题监听不启动
   * → 不往顶层汇报 → 指挥者收不到「播完了」→ 不跳下一节。
   */
  function scheduleAttachRetry() {
    if (attachTimer) return;
    // 上一轮轮询过 40 次放弃后，手动点「▶ 开始」必须能重新开始计数，
    // 否则 attachTries 从 41 开始，第一次 tick 就直接再次放弃。
    attachTries = 0;
    CXH.log('本帧暂时没找到视频/任务点/目录，开始轮询等待页面渲染（最多 60 秒）');
    attachTimer = setInterval(async () => {
      attachTries++;
      let ok = false;
      try { ok = await tryAttach(); } catch (_) {}
      if (ok) {
        clearInterval(attachTimer); attachTimer = null;
        CXH.log('第 ' + attachTries + ' 次尝试成功，已接管');
        return;
      }
      if (attachTries === 20) {
        CXH.log('已经等了约 30 秒还没找到视频/任务点/目录。' +
          '如果视频明明在播，点面板上的「诊断」把结果发我。');
      }
      if (attachTries >= 40) {
        clearInterval(attachTimer); attachTimer = null;
        CXH.log('放弃自动接管（等了约 60 秒）。点面板「诊断」可以看这一帧到底有什么。');
        CXH.status('这个页面上没找到可接管的内容', 'warn');
      }
    }, 1500);
  }

  CXH.video = {
    async start() {
      if (!CXH.config || !CXH.config.enabled) return false;

      // 把反暂停配置推给主世界（主世界默认就是开的，这里只是同步用户的开关）
      const cfg = vcfg();
      CXH.page('configure', {
        antiBlur: !!cfg.antiBlur,
        rate: Number(cfg.playbackRate) || 1,
      }).catch(() => {});

      if (await tryAttach()) return true;
      scheduleAttachRetry();
      return false;
    },

    goNext,
    resume: () => resume('手动'),
    report: () => reports,
  };

  /** 有些章节默认停在「学习目标」页，需要切到「视频」标签 */
  let tabTried = false;
  function maybeSwitchToVideoTab() {
    if (!IS_TOP || tabTried) return;
    const cfg = vcfg();
    if (!cfg.autoPlay) return;
    const tabs = Array.from(document.querySelectorAll('.prev_title, div.prev_white'));
    if (!tabs.length) return;
    const videoTab = tabs.find((el) => {
      const t = (el.getAttribute('title') || '') + CXH.text(el);
      return /视频|音频/.test(t) && !/active|current/i.test(el.className);
    });
    if (videoTab && !/active|current/i.test(videoTab.className)) {
      tabTried = true;
      CXH.log('切到「视频」页签');
      CXH.realClick(videoTab);
    }
  }

  /* 收到「开始」命令时，让播放器帧重新尝试播放 */
  window.addEventListener('cxh:run', () => {
    CXH.video.start();
    broadcastDown({ cmd: 'player:resume' });
  });

  window.addEventListener('cxh:config', () => {
    applyRate(true);
    applySilence();
    broadcastDown({ cmd: 'player:rate' });
    broadcastDown({ cmd: 'player:silence' });
  });

  window.addEventListener('cxh:apply-rate', () => {
    applyRate(true);
    broadcastDown({ cmd: 'player:rate' });
  });
})();
