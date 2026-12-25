/*
 * 智慧树 / 知到 —— 章节测验 / 作业 / 考试
 *
 * 主要形态（共享课整卷）：
 *   URL   zhihuishu.com/stuExamWeb.html#/webExamList/dohomework | doexamination
 *   容器  .examPaper_subject（id=q0/q1/…，全部在 DOM 里，一次只显示一道）
 *   题型  span.subject_type 的文本（【单选题】【多选题】【判断题】【填空题】），
 *         没有 data-type 也没有数字编码
 *   选项  .subject_node .nodeLab（div，内含 display:none 的 input）
 *   选中  **只有 input.checked 可信** —— 每个选项都带 img.flagChecked，拿它判断会全错
 *   提交  button.btnStyleXSumit（注意官方就是这么拼错的，少一个 b）
 *
 * ⛔ 绝对不要点的：button.btnStyleX（「暂存作业」）—— 它会把答题记录上传后**关掉标签页**。
 *
 * 填空是页内原生 textarea；简答题疑似富文本（未取证），走 fillEditor 兜底。
 * 题型答案格式：多选惯例用 `#` 分隔（也接受 | 、, 、空白）。
 */
(function () {
  'use strict';
  if (!window.CXH || window.__cxhZhsQuiz) return;
  window.__cxhZhsQuiz = true;

  const CXH = window.CXH;
  const MY_SITE = CXH.pickSite && CXH.pickSite();
  if (!MY_SITE || MY_SITE.id !== 'zhihuishu') return;

  const SEL = {
    // 共享课整卷
    paper: ['.examPaper_subject'],
    typeText: ['.subject_type', '.subject_type_describe'],
    stem: ['.subject_describe', '.subject_describe-markdown', '.subject_stem'],
    node: '.subject_node .nodeLab',
    nodeText: '.node_detail',
    nodeLetter: '.ABCasr, .ABCass, span.mr10',
    // 校内课形态
    xnkBox: ['.questionBox'],
    xnkStem: ['.questionContent'],
    xnkOption: '.optionUl label',
    // 提交
    submitBtn: 'button.btnStyleXSumit',
    // ⛔ 禁止点击
    FORBIDDEN: 'button.btnStyleX',
    // 答案解析（提交后才出现）→ 用来回收官方答案
    analyze: '.analyze, .analyze-box',
    correctOps: '.correct-ops',
    // 风控
    captcha: ['.yidun_popup', '.yidun_modal__title', "[id^='tcaptcha_transform']",
      '.exam_verity-wrap', '.face-id-mask', '#captcha_iframe'],
  };

  const TYPE_BY_TEXT = [
    [/多选/, 'multi'], [/判断/, 'judge'], [/填空/, 'fill'],
    [/简答|论述|名词解释|计算|分录|其他|资料/, 'short'],
    [/单选/, 'single'],
  ];

  function qcfg() { return (CXH.config && CXH.config.quiz) || CXH.S.DEFAULTS.quiz; }

  /* ================================================================== *
   * 页面判定
   * ================================================================== */
  function isQuizPage() {
    const href = location.href;
    if (!/stuExamWeb\.html|atHomeworkExam/i.test(href)) return false;
    try { if (document.querySelector(SEL.paper[0]) || document.querySelector(SEL.xnkBox[0])) return true; } catch (_) {}
    return false;
  }

  /**
   * 已批阅 / 已提交（页面上有答案解析块）。
   * 知到**没有**学习通那种独立的"已批阅详情页"路由，解析块就出现在原卷上，
   * 所以这里只用来触发答案回收。
   */
  function hasAnalysis() {
    try { return !!document.querySelector(SEL.analyze); } catch (_) { return false; }
  }

  function captchaVisible() {
    for (const sel of SEL.captcha) {
      let list = [];
      try { list = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of list) if (CXH.visible(el)) return el;
    }
    return null;
  }

  /* ================================================================== *
   * 抽取
   * ================================================================== */
  function pickRoots() {
    for (const sel of SEL.paper.concat(SEL.xnkBox)) {
      let list = [];
      try { list = Array.from(document.querySelectorAll(sel)); } catch (_) { continue; }
      if (list.length) return { sel, list, kind: SEL.paper.indexOf(sel) >= 0 ? 'paper' : 'xnk' };
    }
    return { sel: null, list: [], kind: null };
  }

  function textOf(root, selectors) {
    for (const sel of selectors) {
      const el = root.querySelector(sel);
      const t = CXH.text(el);
      if (t) return t;
    }
    return '';
  }

  function detectType(root, stem) {
    const t = textOf(root, SEL.typeText);
    for (const [re, type] of TYPE_BY_TEXT) if (re.test(t)) return type;
    // 兜底：按控件特征
    try {
      const cb = root.querySelectorAll('input[type=checkbox]');
      if (cb.length) return 'multi';
      const radios = Array.from(root.querySelectorAll('input[type=radio]'));
      if (radios.length === 2 && radios.every((r) => /true|false|对|错/i.test(r.value || ''))) return 'judge';
      if (radios.length) return 'single';
      if (root.querySelector('textarea')) return 'fill';
    } catch (_) {}
    if (/判断/.test(stem)) return 'judge';
    return 'unknown';
  }

  function collectOptions(root, kind) {
    const out = [];
    if (kind === 'xnk') {
      let labels = [];
      try { labels = Array.from(root.querySelectorAll(SEL.xnkOption)); } catch (_) {}
      labels.forEach((el, i) => out.push({
        label: String.fromCharCode(65 + i), text: CXH.text(el), el, input: el.querySelector('input'),
      }));
      return out;
    }
    let nodes = [];
    try { nodes = Array.from(root.querySelectorAll(SEL.node)); } catch (_) {}
    nodes.forEach((el, i) => {
      const input = el.querySelector('input');
      let letter = '';
      try {
        const l = el.querySelector(SEL.nodeLetter);
        letter = l ? (CXH.text(l).match(/[A-Za-z]/) || [''])[0].toUpperCase() : '';
      } catch (_) {}
      out.push({
        label: letter || String.fromCharCode(65 + i),
        text: CXH.text(el.querySelector(SEL.nodeText)) || CXH.text(el),
        el,
        input,
      });
    });
    return out;
  }

  function collectBlanks(root) {
    let list = [];
    try { list = Array.from(root.querySelectorAll('textarea')); } catch (_) {}
    return list;
  }

  /** 选中态：智慧树只有 input.checked 可信（img.flagChecked 人人都有） */
  function optionSelected(o) {
    try {
      if (o.input && o.input.checked) return true;
      if (o.el && o.el.querySelector && o.el.querySelector('input:checked')) return true;
    } catch (_) {}
    return false;
  }

  function isAnswered(q) {
    if (q.options.some(optionSelected)) return true;
    if (q.blanks.some((t) => String(t.value || '').trim())) return true;
    return false;
  }

  /** 题干可能被平台异步填进去，空的话按实测做法重试几次 */
  async function stemWithRetry(root) {
    for (let i = 0; i < 4; i++) {
      const t = textOf(root, SEL.stem);
      if (t) return t;
      await CXH.sleep(800);
    }
    return '';
  }

  async function extractAll() {
    const { list, kind } = pickRoots();
    const qs = [];
    for (let i = 0; i < list.length; i++) {
      const root = list[i];
      const stem = (await stemWithRetry(root)).replace(/\s+/g, ' ').trim();
      const type = detectType(root, stem);
      const options = collectOptions(root, kind);
      const blanks = collectBlanks(root);
      const id = root.id || ('q' + i);
      const q = {
        index: i, id, root, stem, type, options, blanks,
        answered: false,
        unsupported: type === 'unknown' && !options.length,
      };
      q.answered = isAnswered(q);
      qs.push(q);
    }
    CXH.log('知到：识别到 ' + qs.length + ' 道题（' + (kind === 'paper' ? '共享课整卷' : '校内课') + '）');
    if (!qs.length) CXH.log('没识别到题目。如果页面还在"正在加载中"，稍等或刷新一次。');
    return qs;
  }

  /* ================================================================== *
   * 翻页（整卷一次只显示一道）
   * ================================================================== */
  function visibleIndex(roots) {
    return roots.findIndex((r) => CXH.visible(r));
  }

  function nextButton() {
    // div.operateBtn_box > button:nth-child(2)，最后一道会变成「保存」，那时不该再点
    let box = document.querySelector('.operateBtn_box');
    let scope = box || document;
    let btns = [];
    try { btns = Array.from(scope.querySelectorAll('button')); } catch (_) {}
    return btns.find((b) => CXH.visible(b) && /^\s*下一题\s*$/.test(CXH.text(b))) || null;
  }

  async function ensureVisible(roots, i) {
    let guard = 0;
    while (visibleIndex(roots) !== i && guard++ < roots.length + 3) {
      const btn = nextButton();
      if (!btn) break;
      CXH.realClick(btn);
      await CXH.sleep(700);
    }
    return visibleIndex(roots) === i;
  }

  /* ================================================================== *
   * 填充
   * ================================================================== */
  /**
   * 点选项。wantOn=false 用来**取消**一个已选中的选项（多选清理）。
   * 以前没有这个参数：函数开头「已选中就返回 true」，导致多选里
   * 不该选的旧选项永远取消不掉，答案会被平台判错。
   */
  async function clickOption(o, wantOn) {
    const want = wantOn !== false;
    if (optionSelected(o) === want) return true;
    // 智慧树：读 input.checked 但点 .nodeLab 本身（OCS 原文做法）
    const targets = [o.el, o.el && o.el.querySelector('span'), o.input].filter(Boolean);
    for (const t of targets) {
      try { t.click(); } catch (_) {}
      await CXH.sleep(180);
      if (optionSelected(o) === want) return true;
    }
    // 合成事件兜底
    try {
      o.el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    } catch (_) {}
    await CXH.sleep(200);
    return optionSelected(o) === want;
  }

  function splitAnswer(a) {
    const s = String(a == null ? '' : a);
    for (const sep of ['#', '===', '---', '###', '\x01', '|', '；', ';', '、']) {
      if (s.indexOf(sep) >= 0) return s.split(sep).map((x) => x.trim()).filter(Boolean);
    }
    return [s.trim()];
  }

  async function fillOne(q, entry) {
    if (!entry || entry.answer == null || entry.answer === '') return { ok: false, reason: '没有答案' };
    if (q.unsupported) return { ok: false, reason: '题型不支持' };

    if (q.type === 'fill' || q.type === 'short') {
      const parts = splitAnswer(entry.answer);
      if (!q.blanks.length) {
        try {
          const r = await CXH.page('fillEditor', { text: String(entry.answer) });
          if (r && r.filled && r.filled.length) return { ok: true, how: 'editor' };
        } catch (_) {}
        return { ok: false, reason: '没找到输入框' };
      }
      let ok = true;
      for (let i = 0; i < q.blanks.length; i++) {
        const val = parts[i] != null ? parts[i] : (parts.length === 1 ? parts[0] : '');
        if (!val) { ok = false; continue; }
        const t = q.blanks[i];
        try {
          // 走原生 value setter + 完整事件序列：Vue/React 包装过的 textarea
          // 直接 t.value= 可能被框架的 v-model 忽略，日志说填了提交却是空。
          if (CXH.setInputValue) CXH.setInputValue(t, val);
          else {
            t.value = val;
            t.dispatchEvent(new Event('input', { bubbles: true }));
            t.dispatchEvent(new Event('change', { bubbles: true }));
          }
        } catch (_) {}
        await CXH.sleep(120);
        if (String(t.value || '').trim() !== val.trim()) ok = false;
      }
      return { ok };
    }

    const letters = CXH.resolveChoice(entry.answer, q.options, q.type);
    if (!letters.length) return { ok: false, reason: '答案对应不到选项（' + entry.answer + '）' };

    // 多选：先清掉不该选的（复查模式下点击是 toggle，直接点会把对的取消）
    if (q.type === 'multi') {
      for (const o of q.options) {
        if (letters.indexOf(o.label) < 0 && optionSelected(o)) await clickOption(o, false);
      }
    }
    let ok = true;
    for (const L of letters) {
      const o = q.options.find((x) => x.label === L);
      if (!o) { ok = false; continue; }
      const good = await clickOption(o);
      if (!good) { ok = false; CXH.log('第 ' + (q.index + 1) + ' 题选项 ' + L + ' 点击后没能确认'); }
    }
    return { ok, letters };
  }

  /* ================================================================== *
   * 提交
   * ================================================================== */
  function confirmDialog() {
    for (const sel of ['.el-message-box', '.el-dialog', '.layui-layer', '[class*=dialog]']) {
      let list = [];
      try { list = document.querySelectorAll(sel); } catch (_) { continue; }
      for (const el of list) if (CXH.visible(el)) return el;
    }
    return null;
  }

  async function submitPaper() {
    // ⛔ 保险：永远不点「暂存作业」
    const forbidden = document.querySelector(SEL.FORBIDDEN);
    if (forbidden && !document.querySelector(SEL.submitBtn)) {
      CXH.log('⚠ 页面上只有「暂存作业」没有「提交作业」，已停手（点暂存会关掉标签页丢答案）');
      return { ok: false, detail: '只有暂存按钮' };
    }

    let btn = document.querySelector(SEL.submitBtn);
    if (!btn || !CXH.visible(btn)) {
      // 兜底：按文案找
      const scope = document.querySelector('.myschool_ewcon') || document;
      const cands = Array.from(scope.querySelectorAll('button, a, span'));
      btn = cands.find((b) => CXH.visible(b) && /^\s*(提交作业|提交考试|交卷)\s*$/.test(CXH.text(b)));
    }
    if (!btn) return { ok: false, detail: '没找到提交按钮' };

    CXH.realClick(btn);
    CXH.log('已点提交');
    await CXH.sleep(1200);

    // 确认框
    const dlg = confirmDialog();
    if (dlg) {
      const yes = Array.from(dlg.querySelectorAll('button, a, span'))
        .find((b) => CXH.visible(b) && /^\s*(确定|确认|提交)\s*$/.test(CXH.text(b)));
      if (yes) { CXH.realClick(yes); CXH.log('已点确认'); await CXH.sleep(800); }
    }
    return { ok: true };
  }

  /* ================================================================== *
   * 主流程
   * ================================================================== */
  let running = false;

  async function run(opts) {
    const o = opts || {};
    if (running) { CXH.log('答题流程正在跑，忽略重复触发'); return false; }
    if (!isQuizPage()) return false;
    running = true;
    try {
      if (!CXH.config || !CXH.config.enabled) return false;
      if (!o.force && !qcfg().autoFill) {
        CXH.log('「自动答题」没开。要现在就答一次，点面板上的「答本页」。');
        return false;
      }
      if (captchaVisible()) {
        CXH.log('⚠ 页面有人机验证，已停手，请本人先完成验证');
        CXH.status('需要人机验证，已停手', 'warn');
        return false;
      }

      CXH.status('正在识别题目', 'busy');
      let questions = await extractAll();

      // 知到的新标签页会先显示「正在加载中」，题目晚几秒才渲染 —— 抽到 0 道就收工
      // 等于页面上什么都不发生（这是「识别不到题目」的主因）。
      if (!questions.length) {
        for (let i = 0; i < 20 && !questions.length; i++) {
          CXH.log('还没识别到题目，1.5 秒后重试（' + (i + 1) + '/20）');
          await CXH.sleep(1500);
          questions = await extractAll();
        }
      }
      if (!questions.length) {
        CXH.log('等了约 30 秒仍然没识别到题目。点面板「诊断」把结果发我。');
        CXH.status('没识别到题目', 'warn');
        return false;
      }

      const todo = qcfg().skipAnswered === false ? questions : questions.filter((q) => !q.answered);
      const skipped = questions.length - todo.length;
      if (skipped) CXH.log('跳过 ' + skipped + ' 道已经答过的题');

      if (!todo.length) {
        CXH.log('所有题都答过了，不动它');
        CXH.status('题目已全部作答', 'run');
        return true;
      }

      const entries = await CXH.engine.acquireAnswers(todo, { answerAsText: true });

      // 知到的题库/AI 都答不出来的题 → 截图看。
      // 知到是「整卷一次只显示一道」，所以截图前必须先翻到那一题，
      // 否则截到的是上一题的图，模型会答错题（这个坑不踩过根本想不到）。
      const missing2 = [];
      for (let i = 0; i < todo.length; i++) if (!entries[i]) missing2.push(i);
      if (missing2.length && CXH.engine.visionReady()) {
        let got2 = 0;
        for (const qi of missing2) {
          const q2 = todo[qi];
          try {
            if (questions.length > 1 && q2.root) await ensureVisible(questions.map((x) => x.root), q2.index);
            const r2 = await CXH.engine.acquireByVision([q2], { batch: 1 });
            if (r2 && r2[0]) { entries[qi] = r2[0]; got2++; }
          } catch (e2) {
            CXH.log('第 ' + (q2.index + 1) + ' 题视觉作答失败：' + e2.message);
          }
        }
        if (got2) CXH.log('视觉作答补上 ' + got2 + '/' + missing2.length + ' 题');
      }

      const roots = questions.map((q) => q.root);
      let filled = 0, failed = 0;
      const preview = [];

      for (let i = 0; i < todo.length; i++) {
        const q = todo[i];
        const e = entries[i];

        // 整卷一次只显示一道：答之前先翻到它（也顺带让页面按顺序登记答案）
        if (questions.length > 1 && q.root) {
          const ok = await ensureVisible(roots, q.index);
          if (!ok) CXH.log('第 ' + (q.index + 1) + ' 题没能翻到，直接尝试作答');
        }

        let r = { ok: false, reason: '没有答案' };
        if (e) r = await fillOne(q, e);
        if (r.ok) filled++; else failed++;

        preview.push({
          index: q.index,
          stem: q.stem.slice(0, 60),
          answer: e ? String(e.answer) : '',
          source: e ? e.source : null,
        });

        if (e && e.source === 'ai' && r.ok) await CXH.engine.learnBack(q, e.answer, { source: 'ai' });

        await CXH.sleepRange(qcfg().perQuestionDelayMs);
      }

      CXH.preview(preview);
      CXH.log('作答完成：成功 ' + filled + ' 题，失败 ' + failed + ' 题');
      CXH.status(filled + ' 题已填' + (failed ? '，' + failed + ' 题没填上' : ''), failed ? 'warn' : 'run');

      if (qcfg().autoSubmit) {
        const allOk = entries.every((e) => e && e.answer);
        if (qcfg().submitOnlyWhenAllAnswered && !allOk) {
          CXH.log('有题没答上，按设置不自动提交');
          CXH.status('未全部答出，未提交', 'warn');
        } else {
          await CXH.sleep(qcfg().beforeSubmitDelayMs || 1500);
          const res = await submitPaper();
          CXH.log('提交结果：' + JSON.stringify(res));
          CXH.status(res.ok ? '已提交' : '提交未完成', res.ok ? 'run' : 'warn');
          // 解析块是提交后异步渲染的，等它真正出现再回收
          for (let k = 0; k < 8 && !hasAnalysis(); k++) await CXH.sleep(1000);
          await harvest();   // 提交后解析块会出现，顺手回收官方答案
        }
      } else {
        CXH.log('已按设置停手。「自动提交」关着，请自己核对后提交（面板上能看到本次答案）。');
      }
      return true;
    } catch (e) {
      CXH.log('答题流程出错：' + ((e && e.message) || e));
      CXH.status('答题出错', 'err');
      return false;
    } finally {
      running = false;
    }
  }

  /* ================================================================== *
   * 答案回收（提交后页面上的解析块）
   * ================================================================== */
  async function harvest() {
    if (!hasAnalysis()) return 0;
    const { list, kind } = pickRoots();
    if (!list.length) return 0;

    let saved = 0;
    const preview = [];
    for (let i = 0; i < list.length; i++) {
      const root = list[i];
      const stem = textOf(root, SEL.stem).replace(/\s+/g, ' ').trim();
      if (!stem) continue;
      const el = root.querySelector(SEL.correctOps);
      let answer = el ? CXH.text(el) : '';
      answer = answer.replace(/^[\s\S]*?正确答案\s*[:：]?\s*/, '').replace(/\s+/g, '').trim();
      if (!answer) continue;

      const options = collectOptions(root, kind);
      // 字母答案还原成选项原文，选项顺序变了也能匹配上
      let store = answer;
      const letters = answer.replace(/[^A-Za-z]/g, '').toUpperCase();
      if (letters && options.length) {
        const texts = [];
        for (const ch of letters.split('')) {
          const o = options.find((x) => x.label === ch);
          if (o && o.text) texts.push(o.text);
        }
        if (texts.length) store = texts.join('|||');
      }
      try {
        await CXH.bankPut(stem, store, {
          type: detectType(root, stem),
          options: options.map((o) => ({ label: o.label, text: o.text })),
          source: 'official',
        });
        saved++;
        preview.push({ index: i, stem: stem.slice(0, 60), answer: store, source: 'bank' });
      } catch (_) {}
    }
    if (saved) {
      if (preview.length) CXH.preview(preview);
      CXH.log('从解析块回收了 ' + saved + ' 条官方答案到本地题库');
    }
    return saved;
  }

  /* ================================================================== *
   * 对外接口
   * ================================================================== */
  let zhsPollTimer = null;
  let zhsPollObserver = null;

  function stopZhsPoll() {
    if (zhsPollTimer) { clearInterval(zhsPollTimer); zhsPollTimer = null; }
    if (zhsPollObserver) { try { zhsPollObserver.disconnect(); } catch (_) {} zhsPollObserver = null; }
  }

  CXH.zhsQuiz = {
    start() {
      // 只在真正的答题页上跑：否则每个视频帧都会起一个 30 秒轮询，
      // 日志里刷「仍然没有题目」，纯噪音。
      if (!/stuExamWeb\.html|atHomeworkExam/i.test(location.href)) return;
      // 已提交的卷子上解析块直接就在原卷里，而那时所有题都已是「已答」状态 ——
      // 如果只按"有没有题要答"来决定，这种页面会既不回收答案也不答题（踩过）。
      // 所以：只要看到解析块就先回收，再决定要不要作答。
      if (hasAnalysis()) setTimeout(() => harvest(), 1200);
      if (isQuizPage()) { setTimeout(() => run(), 2500); return; }

      // 页面可能还在「正在加载中」—— 持续探测，别试一次就放弃
      if (zhsPollTimer || zhsPollObserver) return;
      let tries = 0;
      const startedAt = Date.now();
      const check = () => {
        if (isQuizPage()) {
          stopZhsPoll();
          CXH.log('题目已加载出来（第 ' + Math.max(1, tries) + ' 次探测），开始作答');
          setTimeout(() => run(), 1200);
          return true;
        }
        if (hasAnalysis()) {
          stopZhsPoll();
          harvest();
          return true;
        }
        return false;
      };
      zhsPollTimer = setInterval(() => {
        tries++;
        if (check()) return;
        if (tries === 20) {
          CXH.log('已经等了约 30 秒，题目还没加载出来，继续等（最多 5 分钟）…');
        }
        if (Date.now() - startedAt >= 300000) {
          stopZhsPoll();
          CXH.log('等了约 5 分钟，这个页面上仍然没有题目。点面板「诊断」把结果发我。');
        }
      }, 1500);
      try {
        zhsPollObserver = new MutationObserver(() => { if (zhsPollTimer || zhsPollObserver) check(); });
        zhsPollObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
      } catch (_) { zhsPollObserver = null; }
    },
    run,
    harvest,
    isQuizPage,
    extractAll,
  };

  window.addEventListener('cxh:quiz-now', () => {
    if (hasAnalysis() && !isQuizPage()) harvest();
    else if (isQuizPage()) run({ force: true });
    else CXH.log('本页没有识别到题目');
  });
})();
