/*
 * 智慧树 / 知到 —— 视频课自动化
 *
 * 与学习通的关键差异（都由实证得出，不是猜测）：
 *   1. 视频**在顶层页面**，不在 iframe 里；跨版本唯一可靠的元素选择器就是裸 `video`
 *   2. **倍速上限 1.5x**。OCS.js 配置里原文写着「目前智慧树倍速最高只能1.5x，
 *      超出有封号风险」，所以这里硬夹到 1.5，用户设 2x 也不会照做
 *   3. 平台会**主动重置 playbackRate**，必须定时重新设（Autovisor 每 2 秒一轮）
 *   4. 平台独立记录学习进度，会跟播放器 currentTime **对账**；超前约 15 秒会被拉回。
 *      这里**绝不改 currentTime**（seek 会被平台记成拖动，是明确的异常特征），
 *      只提示用户降速
 *   5. 出现**易盾人机验证**时必须立刻停手等人工 —— 硬点只会加重验证
 *   6. 弹题的正确答案**拿不到**（现有实现包括 OCS.js 全是随机选）。
 *      这里用本地题库 / AI 先答，实在没有答案才退化为"选第一个"并大声告警，
 *      因为不答会让视频**整个卡住**，比答错更糟（答错只影响该节弹题得分）。
 */
(function () {
  'use strict';
  if (!window.CXH || window.__cxhZhsVideo) return;
  window.__cxhZhsVideo = true;

  const CXH = window.CXH;
  const MY_SITE = CXH.pickSite && CXH.pickSite();
  if (!MY_SITE || MY_SITE.id !== 'zhihuishu') return;

  /* ================================================================== *
   * 常量表
   * ================================================================== */

  /** 平台安全上限。别改大 —— 见文件头注释第 2 条。 */
  const MAX_RATE = 1.5;

  /** 人机验证 / 人脸识别：出现就停手 */
  const CAPTCHA_SEL = [
    '.yidun_popup', '.yidun_modal__title', '.yidun_intelli-tips',
    "[id^='tcaptcha_transform']", '#captcha_iframe', '.yidun_slider',
    '.exam_verity-wrap', '.face-id-mask',
  ];

  /** 弹题容器：三代互不兼容，全部列上 */
  const QUIZ_DIALOG_SEL = [
    '#playTopic-dialog',            // 老共享课
    '.ai-test-question-wrapper',    // AI 教学空间
    '.ai-class-exercise-dialog',    // 新版 AI 随堂
    '.ss2077-custom-dialog',
  ];

  /** 选项：同样多套并存，命中即停 */
  const QUIZ_OPTION_SEL = [
    '.topic-item', '.options .option', '.option-item',
    '.option', '.answer-item', '.choice-item',
  ];

  /** 目录：四套结构 + OCS.js 的两套变体 */
  const CATALOGS = [
    { id: 'legacy', item: '.clearfix.video', current: 'current_play', done: '.time_icofinish', name: '#lessonOrder' },
    { id: 'hike', item: '.file-item', current: 'active', done: '.icon-finish', name: 'span[title]' },
    { id: 'wisdom', item: '.child-info.hasvideo', current: 'current', done: '.child-check', name: '.child-name' },
    { id: 'studyplus', item: '.child-main', current: 'current', done: '.finish-icon', name: '.child-name' },
    { id: 'wisdomh5', item: '.chapter-content-second', current: 'current', done: '.finish-icon', name: '.item-name' },
    { id: 'fusion', item: '.chapter-item', current: 'current', done: '.finish-icon', name: '.item-name' },
  ];

  /** 进度条：融合课/新智慧会给中间值，不是只有 0/100 */
  const PROGRESS_SEL = [
    "[role='progressbar'][aria-valuenow]",
    '.el-progress [aria-valuenow]',
    '.el-progress-bar__inner',
    '.progress-num',
  ];

  const SUMBIT_TEXT = /^(提交|确定|确认|继续|我知道了|知道了|完成)$/;

  function vcfg() { return (CXH.config && CXH.config.video) || CXH.S.DEFAULTS.video; }

  /* ================================================================== *
   * 基础工具
   * ================================================================== */
  function firstVisible(selectors, root) {
    const scope = root || document;
    for (const sel of selectors) {
      let list = [];
      try { list = scope.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of list) if (CXH.visible(el)) return el;
    }
    return null;
  }

  function getVideo() {
    try { return document.querySelector('video'); } catch (_) { return null; }
  }

  /** 在 root 里找「文本匹配且可见」的最内层元素 —— 智慧树的点击回调常绑在内层 span/svg 上 */
  function deepestByText(root, re) {
    if (!root) return null;
    let best = null;
    const all = root.querySelectorAll('button, a, span, div, i, p, input[type=button]');
    for (const el of all) {
      const t = CXH.text(el);
      if (!t || !re.test(t)) continue;
      if (!CXH.visible(el)) continue;
      // 取最内层：没有同样命中的子元素
      let hasInner = false;
      for (const child of el.children) {
        if (re.test(CXH.text(child)) && CXH.visible(child)) { hasInner = true; break; }
      }
      if (!hasInner) best = el;
    }
    return best;
  }

  /* ================================================================== *
   * 人机验证 / 弹题 检测
   * ================================================================== */
  function captchaVisible() {
    return firstVisible(CAPTCHA_SEL);
  }

  function quizDialog() {
    return firstVisible(QUIZ_DIALOG_SEL);
  }

  function quizOptions(dialog) {
    for (const sel of QUIZ_OPTION_SEL) {
      let list = [];
      try { list = Array.from(dialog.querySelectorAll(sel)); } catch (_) { continue; }
      list = list.filter((el) => CXH.visible(el));
      // 有些容器会同时匹配到父子，去掉包含关系里的外层
      const inner = list.filter((el) => !list.some((o) => o !== el && el.contains(o)));
      if (inner.length) return inner;
    }
    return [];
  }

  function quizStem(dialog, options) {
    let t = CXH.text(dialog);
    for (const o of options) t = t.split(CXH.text(o)).join(' ');
    t = t.replace(/提交|确定|确认|继续|关闭|下一题|答题|解析/g, ' ');
    return t.replace(/\s+/g, ' ').trim().slice(0, 600);
  }

  function letter(i) { return String.fromCharCode(65 + i); }

  /* ================================================================== *
   * 弹题作答
   * ================================================================== */
  let quizBusy = false;
  let lastQuizSig = '';

  async function handleQuiz(dialog) {
    if (quizBusy) return;
    const mode = vcfg().popupQuiz || 'ask';
    const options = quizOptions(dialog);
    const stem = quizStem(dialog, options);
    const sig = stem + '|' + options.length;
    if (sig === lastQuizSig) return;   // 同一题处理过了，别反复点
    lastQuizSig = sig;

    if (mode === 'manual') {
      CXH.log('检测到知到弹题，按设置未自动作答（不答视频会卡住，请手动处理）');
      CXH.status('弹题等你手动作答', 'warn');
      return;
    }

    quizBusy = true;
    try {
      CXH.log('检测到知到弹题：' + stem.slice(0, 40) + '…');
      CXH.status('正在作答弹题', 'busy');

      const optList = options.map((el, i) => ({ label: letter(i), text: CXH.text(el) }));
      const qtype = guessQuizType(optList);

      let answer = null, source = null;

      if (mode === 'ask') {
        try {
          const r = await CXH.bankLookup(stem);
          if (r && r.answer) { answer = r.answer; source = 'bank'; CXH.log('题库命中：' + answer); }
        } catch (_) {}
        if (!answer && CXH.engine && CXH.engine.aiReady()) {
          try {
            const res = await CXH.send('CXH_AI_ANSWER', {
              questions: [{ id: 'zhs-popup', type: qtype, stem, options: optList }],
              context: { course: pageCourseName() },
            });
            const a = res.answers && res.answers['zhs-popup'];
            if (a) { answer = a; source = 'ai'; CXH.log('AI 给出答案：' + a); }
          } catch (e) { CXH.log('AI 答题失败：' + e.message); }
        }
      }

      let picked = answer ? CXH.resolveChoice(answer, optList, qtype) : [];

      // 实在没有答案 —— 退化为选第一个，但必须让用户知道这是猜的。
      // 理由：不答 = 视频永久卡住；答错 = 只影响这一节的弹题得分。
      if (!picked.length) {
        picked = [optList.length ? optList[0].label : 'A'];
        CXH.log('⚠ 没有可用答案，只能盲选第一个（这道弹题大概率是错的，请留意）');
        CXH.status('弹题盲选中', 'warn');
        source = 'guess';
      }

      const hit = optList.find((o) => o.label === picked[0]);
      const idx = hit ? optList.indexOf(hit) : 0;
      const ok = await clickQuizOption(options[idx], idx);
      if (!ok) CXH.log('选项点击后没能确认选中，知到这版可能要求真实鼠标事件');

      await CXH.sleep(400);
      await submitQuiz(dialog);

      if (answer && source !== 'guess') {
        try {
          // 存选项原文而不是字母：选项顺序被平台打乱时字母会选错
          let store = String(answer);
          const letters = CXH.resolveChoice(answer, optList, qtype);
          const texts = [];
          for (const L of letters) {
            const o = optList.find((x) => x.label === L);
            if (o && o.text) texts.push(o.text);
          }
          if (texts.length) store = texts.join('|||');
          await CXH.bankPut(stem, store, { type: qtype, options: optList, source });
          CXH.log('答案已写入本地题库');
        } catch (_) {}
      }
    } catch (e) {
      CXH.log('弹题处理出错：' + e.message);
    } finally {
      quizBusy = false;
    }
  }

  function guessQuizType(opts) {
    if (opts.length === 2) {
      const t = opts.map((o) => CXH.text(o)).join('');
      if (/对|错|正确|错误|是|否|√|×/.test(t)) return 'judge';
    }
    return 'single';
  }

  /** 点选项。优先点最内层可点元素，点完回读确认。 */
  async function clickQuizOption(el, idx) {
    if (!el) return false;
    const before = isQuizOptionSelected(el);
    // 智慧树把回调绑在内层 span/svg 上，点外层容器不触发
    let target = el;
    for (const sel of ['span', 'i', 'p', 'label', 'div']) {
      const inner = el.querySelector(sel);
      if (inner && CXH.visible(inner)) { target = inner; break; }
    }
    for (const t of [target, el]) {
      try {
        CXH.realClick(t);
      } catch (_) {}
      await CXH.sleep(250);
      if (isQuizOptionSelected(el) !== before || isQuizOptionSelected(el)) return true;
    }
    return isQuizOptionSelected(el);
  }

  /** 选中态：新版 AI 课用 isSelect（不是 is-select），统一多种类名一起看 */
  function isQuizOptionSelected(el) {
    try {
      const cn = String(el.className || '');
      if (/isSelect|is-select|isChecked|is-checked|selected|active|checked/.test(cn)) return true;
      if (el.getAttribute && el.getAttribute('aria-checked') === 'true') return true;
      if (el.querySelector && el.querySelector('input:checked')) return true;
    } catch (_) {}
    return false;
  }

  async function submitQuiz(dialog) {
    // 优先在有提交按钮的容器里找，找不到就在整个文档找
    const scopes = [dialog, dialog.querySelector('.el-dialog__footer'), document].filter(Boolean);
    for (const scope of scopes) {
      const btn = deepestByText(scope, /^(提交|确定|确认|继续|完成)$/);
      if (btn) {
        CXH.realClick(btn);
        CXH.log('已提交弹题');
        await CXH.sleep(600);
        // 有时还有一层确认框
        const again = deepestByText(document, /^(确定|确认|继续)$/);
        if (again && CXH.visible(again) && again !== btn) {
          CXH.realClick(again);
          CXH.log('已点二次确认');
        }
        return true;
      }
    }
    CXH.log('没找到弹题提交按钮，可能选中即提交');
    return false;
  }

  /* ================================================================== *
   * 目录 / 下一节
   * ================================================================== */
  function detectCatalog() {
    for (const c of CATALOGS) {
      let items = [];
      try { items = Array.from(document.querySelectorAll(c.item)); } catch (_) { continue; }
      items = items.filter((el) => CXH.visible(el) || el.getClientRects().length === 0);
      if (items.length) return Object.assign({}, c, { items });
    }
    return null;
  }

  function catalogIndex(cat) {
    return cat.items.findIndex((el) =>
      el.classList.contains(cat.current) || !!el.querySelector('.' + cat.current));
  }

  /** 读某节课的完成度（0~100，读不到返回 null） */
  function itemProgress(el) {
    try {
      const done = el.querySelector(CATALOGS.map((c) => c.done).join(','));
      if (done) return 100;
      for (const sel of PROGRESS_SEL) {
        const p = el.querySelector(sel);
        if (!p) continue;
        const v = p.getAttribute && p.getAttribute('aria-valuenow');
        if (v != null && v !== '') return parseFloat(v);
        const st = p.getAttribute && p.getAttribute('aria-valuetext');
        if (st) { const m = String(st).match(/(\d+(\.\d+)?)\s*%/); if (m) return parseFloat(m[1]); }
        const t = CXH.text(p);
        const m2 = t.match(/(\d+(\.\d+)?)\s*%/);
        if (m2) return parseFloat(m2[1]);
        const w = (p.style && p.style.width) || '';
        const m3 = w.match(/(\d+(\.\d+)?)\s*%/);
        if (m3) return parseFloat(m3[1]);
      }
    } catch (_) {}
    return null;
  }

  function currentItemProgress(cat) {
    const i = catalogIndex(cat);
    if (i < 0) return null;
    return itemProgress(cat.items[i]);
  }

  let lastNextAt = 0;

  async function goNext(cat) {
    const now = Date.now();
    if (now - lastNextAt < 8000) return false;   // 冷却，别连点
    lastNextAt = now;

    const i = catalogIndex(cat);
    if (i < 0) {
      CXH.log('目录里找不到"当前节"标记，无法自动跳转');
      return false;
    }
    for (let j = i + 1; j < cat.items.length; j++) {
      const el = cat.items[j];
      if (/lock|disable/i.test(el.className || '')) continue;
      const target = el.querySelector(cat.name) || el;
      CXH.log('本节已完成，进入下一节：' + CXH.text(target).slice(0, 30));
      CXH.status('正在进入下一节', 'busy');
      CXH.realClick(target);
      // 点击后确认真的切过去了（Autovisor 的做法）
      const ok = await waitActive(cat, j);
      if (!ok) CXH.log('点了下一节但没检测到切换，可能被拦或需要手动');
      return true;
    }
    CXH.log('已经是最后一节了');
    CXH.status('全部完成', 'run');
    CXH.setBadge('OK', '#16a34a');
    return false;
  }

  async function waitActive(cat, idx) {
    return CXH.waitUntil(() => {
      const cur = catalogIndex(cat);
      return cur === idx;
    }, { timeout: 10000, interval: 400 });
  }

  /* ================================================================== *
   * 播放器主循环
   * ================================================================== */
  const P = {
    video: null,
    lastTime: -1,
    lastChangeAt: 0,
    stallRetries: 0,
    started: false,
    captchaLatched: false,
    lastPullBackAt: 0,
    endedHandled: false,
    lastResumeLogAt: 0,
    everPlayed: false,
  };

  function applyRate(force) {
    const v = P.video;
    if (!v) return;
    // 硬夹上限：用户在学习通那边设的 2x 不能带过来
    const want = Math.min(Math.max(Number(vcfg().playbackRate) || 1, 1), MAX_RATE);
    if (Math.abs((v.playbackRate || 1) - want) > 0.01) {
      try {
        v.playbackRate = want;
        if (force) CXH.log('已设置播放速度 ' + want + 'x（知到安全上限 ' + MAX_RATE + 'x）');
      } catch (_) {}
    }
  }

  /** 这一帧有没有拿到用户交互授权（拿不到时 unmute 可能被浏览器掐掉播放） */
  function hasUserActivation() {
    try {
      const ua = navigator.userActivation;
      if (ua && typeof ua.hasBeenActive === 'boolean') return ua.hasBeenActive;
    } catch (_) {}
    return true;
  }

  function applySilence() {
    const v = P.video;
    if (!v) return;
    const mode = vcfg().silenceMode || 'volume';
    const active = hasUserActivation();
    try {
      if (mode === 'volume') {
        if (v.volume !== 0) v.volume = 0;
        // 没有用户交互时保持 muted，否则浏览器会掐掉自动播放 ——
        // 这正是"知到也需要手动点开始"的一个原因。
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

  function playOnce(v) {
    let p;
    try { p = v.play(); } catch (e) { return Promise.reject(e); }
    if (!p || typeof p.then !== 'function') return Promise.resolve();
    return Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => {
        const e = new Error('play() 超时');
        e.name = 'PlayTimeout';
        rej(e);
      }, 3000)),
    ]);
  }

  let resuming = false;
  async function resume(reason) {
    const v = P.video;
    if (!v || resuming) return;
    resuming = true;
    try {
      // 已经播完就不要再 play()，更不要 currentTime=0 —— 那是 seek，
      // 平台的进度对账会把它记成拖动，属于明确的异常特征。
      if (v.ended) return;
      await playOnce(v);
    } catch (e) {
      const n = (e && e.name) || '';
      if (n === 'NotAllowedError') {
        try { v.muted = true; } catch (_) {}
        try { await playOnce(v); } catch (_) {}
        setTimeout(applySilence, 500);
      } else if (n && n !== 'AbortError' && n !== 'NotSupportedError' && n !== 'PlayTimeout') {
        CXH.log('play() 失败：' + n);
      }
    } finally {
      resuming = false;
    }
  }

  /** 平台进度 vs 播放器进度对账：超前太多只提示，绝不回拉（seek = 拖动） */
  function progressReconcile(cat, v) {
    if (!vcfg().progressGuard) return;
    if (!cat || !v.duration || !isFinite(v.duration)) return;
    const pct = currentItemProgress(cat);
    if (pct == null || pct <= 0) return;
    const expected = v.duration * (pct / 100);
    if (v.currentTime - expected > 15) {
      const now = Date.now();
      if (now - P.lastPullBackAt < 60000) return;
      P.lastPullBackAt = now;
      // ⚠ 只提示、不回拉。改 currentTime 就是 seek，会被平台当成拖动记录，
      // 是明确的异常特征 —— 宁可慢一点，也不要"看起来在跳进度"。
      CXH.log('提醒：播放器比平台记录超前约 ' + Math.round(v.currentTime - expected) +
        ' 秒。建议把倍速降到 1x 让它追上（本插件不会去拖进度条）。');
      CXH.status('进度超前，建议降速', 'warn');
    }
  }

  function fmt(s) {
    s = Math.max(0, Math.floor(s || 0));
    return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  }

  async function tick() {
    if (!CXH.config || !CXH.config.enabled) return;

    // ---- 1. 人机验证优先：出现就彻底停手 ----
    const cap = captchaVisible();
    if (cap) {
      if (!P.captchaLatched) {
        P.captchaLatched = true;
        CXH.log('⚠ 检测到人机验证 / 人脸识别，已停止所有自动操作，请本人完成验证');
        CXH.status('需要人机验证，已停手', 'warn');
        CXH.setBadge('!', '#dc2626');
        try { if (P.video) P.video.pause(); } catch (_) {}
      }
      return;
    }
    if (P.captchaLatched) {
      P.captchaLatched = false;
      CXH.log('人机验证已通过，恢复自动播放');
      CXH.status('已恢复', 'run');
      CXH.setBadge('ON', '#2563eb');
    }

    // ---- 2. 弹题：优先作答，别去抢播 ----
    const dialog = quizDialog();
    if (dialog) {
      await handleQuiz(dialog);
      return;
    }

    // ---- 3. 正常播放维护 ----
    // 平台换集/切课时可能把 <video> 整个换掉；老引用断了就重新找，
    // 否则 tick 会直接 return，整节课再也不管了（"自动播放失效"的一种）。
    let v = P.video;
    if (!v || !v.isConnected) {
      v = getVideo();
      if (!v) return;
      P.video = v;
      P.lastTime = -1;
      P.lastChangeAt = Date.now();
      P.stallRetries = 0;
      P.endedHandled = false;
      P.everPlayed = false;
      CXH.log('知到：检测到新的播放器实例，已重新接管');
    }

    // 同一实例换集时 ended 会回到 false，必须复位，否则下一节播完不会触发 goNext
    if (!v.ended) P.endedHandled = false;

    // 平台会重置倍速，所以每次心跳都校正（Autovisor 每 2 秒一轮）
    applyRate(false);
    applySilence();

    const now = Date.now();
    const cat = detectCatalog();
    const advanced = Math.abs(v.currentTime - P.lastTime) > 0.05;

    if (v.ended) {
      report(v, cat);
      onEnded(cat);
      return;
    }

    if (vcfg().keepPlaying && v.paused && !resuming) {
      if (!vcfg().autoPlay && !P.everPlayed) {
        // 自动播放关着、用户还没手动播过：不要抢播
      } else {
        // 打日志（5 秒节流）：不然"切走就暂停"时用户完全看不出插件有没有在救
        if (now - P.lastResumeLogAt > 5000) {
          P.lastResumeLogAt = now;
          CXH.log('检测到被暂停，已自动恢复播放（' +
            (document.hidden ? '页面在后台' : '页面在前台') + '）');
        }
        resume('被暂停');
      }
    } else if (advanced) {
      P.lastTime = v.currentTime;
      P.lastChangeAt = now;
      P.stallRetries = 0;
      progressReconcile(cat, v);
    } else if (vcfg().stallGuard && now - P.lastChangeAt > 9000) {
      P.stallRetries++;
      if (P.stallRetries > (vcfg().stallMaxRetry || 3)) {
        CXH.log('视频多次卡住不动，已停止重试');
        CXH.status('视频卡住', 'warn');
      } else {
        CXH.log('视频卡住不动，尝试恢复（第 ' + P.stallRetries + ' 次）');
        P.lastChangeAt = now;
        resume('卡住恢复');
      }
    }

    report(v, cat);
  }

  async function onEnded(cat) {
    if (P.endedHandled) return;
    P.endedHandled = true;
    CXH.log('本节视频播放完毕');
    if (!vcfg().autoNext) return;
    // 给平台一点时间把进度刷到 100，别立刻切走（否则丢进度）
    await CXH.sleep(Math.max(3000, Number(vcfg().nextDelayMs) || 2500));
    // 视频结束时目录可能刚被平台重绘过，重新探测一次再跳
    const nowCat = detectCatalog() || cat;
    if (nowCat) await goNext(nowCat);
  }

  function report(v, cat) {
    const t = v.currentTime || 0;
    const d = v.duration || 0;
    const pct = cat ? currentItemProgress(cat) : null;
    CXH.status(
      (d ? Math.round((t / d) * 100) + '% · ' : '') + fmt(t) + (d ? '/' + fmt(d) : '') +
      (pct != null ? ' · 本节记录 ' + pct + '%' : ''),
      v.paused ? 'warn' : 'run'
    );
  }

  function pageCourseName() {
    try {
      return (document.title || '').replace(/[-_|].*$/, '').trim().slice(0, 80);
    } catch (_) { return ''; }
  }

  /* ================================================================== *
   * 对外接口
   * ================================================================== */
  let retryTimer = null;
  let retryTries = 0;

  /** 知到的播放器也是异步插进来的，只试一次就放弃等于什么都不做 */
  function scheduleRetry() {
    if (retryTimer) return;
    // 放弃过一轮后，用户点「▶ 开始」要能重新从 0 计数
    retryTries = 0;
    CXH.log('知到：暂时没找到播放器，开始轮询等待渲染（最多 60 秒）');
    retryTimer = setInterval(() => {
      retryTries++;
      if (getVideo()) {
        clearInterval(retryTimer); retryTimer = null;
        CXH.log('第 ' + retryTries + ' 次尝试找到播放器，开始接管');
        CXH.zhsVideo.start();
        return;
      }
      if (retryTries === 20) {
        CXH.log('已经等了约 30 秒还没找到 <video>。点面板「诊断」把结果发我。');
      }
      if (retryTries >= 40) {
        clearInterval(retryTimer); retryTimer = null;
        CXH.log('放弃自动接管（等了约 60 秒），这个页面上没找到视频。');
      }
    }, 1500);
  }

  CXH.zhsVideo = {
    async start() {
      if (P.started) {
        // 之前接管过，但播放器可能已经被平台换掉了：顺手把引用更新一下
        const old = P.video;
        const now = getVideo();
        if (now && now !== old) {
          P.video = now;
          P.lastTime = -1;
          P.lastChangeAt = Date.now();
          P.stallRetries = 0;
          P.endedHandled = false;
          P.everPlayed = false;
        }
        return true;
      }
      const v = getVideo();
      if (!v) {
        // 知到的播放器也是异步插进来的：只试一次就放弃 = 页面上什么都不发生
        scheduleRetry();
        return false;
      }
      P.started = true;
      P.video = v;
      P.lastChangeAt = Date.now();

      const cat = detectCatalog();
      CXH.log('知到：已接管播放器（时长 ' + (v.duration || '?') + 's）' +
        (cat ? '，目录结构 ' + cat.id + '（' + cat.items.length + ' 节）' : '，未识别到目录'));
      if (!cat) CXH.log('没识别到课程目录结构，自动下一节会不可用（其余功能正常）');

      applyRate(true);
      applySilence();
      v.addEventListener('play', () => { P.everPlayed = true; });

      if (vcfg().autoPlay) resume('初始化');
      else {
        CXH.log('知到：「自动播放」关着，等你手动点播放');
        CXH.status('等你手动播放', 'idle');
      }

      setInterval(() => { tick().catch(() => {}); }, 1500);

      // 切回来立刻校正一次，别干等下一次心跳。
      // 后台标签页定时器会被浏览器降频（静默 5 分钟后最长一分钟一次），
      // 所以"切回来还暂停着"是正常现象，这一步就是修它的。
      document.addEventListener('visibilitychange', () => {
        if (!document.hidden) tick().catch(() => {});
      });
      return true;
    },
    goNext() {
      const cat = detectCatalog();
      return cat ? goNext(cat) : Promise.resolve(false);
    },
    state() { return { started: P.started, captcha: P.captchaLatched }; },
  };

  window.addEventListener('cxh:run', () => {
    CXH.zhsVideo.start();
  });

  window.addEventListener('cxh:apply-rate', () => {
    applyRate(true);
  });
  window.addEventListener('cxh:config', () => {
    applyRate(true);
    applySilence();
  });
})();
