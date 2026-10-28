/*
 * 学习通课程助手 —— 章节测验 / 作业 / 考试 自动答题
 *
 * 三套并存的页面结构（改版时只需改 SEL 常量表）：
 *   章节测验 根 .TiMu          题干 .Zy_TItle .clearfix
 *   新版作业 根 .questionLi     题干 .mark_name .colorDeep / .splitS-left .mark_name
 *   随堂练习 根 .question-item  题干 .question-name .html-content-box
 *
 * 题型来自 input[id^="answertype"] 的 value 数字：
 *   0单选 1多选 2简答 3判断 4填空 5名词解释 6论述 7计算 8其他 9分录 10资料
 *   11连线 14完形 15阅读
 *
 * 做题顺序：本地题库 → AI（批量）→ 逐题填充（点完回读校验）
 * 提交：只调页面自己的函数（btnBlueSubmit / submitCheckTimes），调不到就停手
 */
(function () {
  'use strict';
  if (!window.CXH || window.__cxhQuiz) return;
  window.__cxhQuiz = true;

  const CXH = window.CXH;

  // 本文件是「学习通」的实现。知到/智慧树是另一套完全不同的 DOM，
  // 走 src/sites/zhihuishu.js + src/zhs/*；这里直接早退，避免两边互相干扰。
  // 站点注册表在 manifest 里排在本文件之前，所以这里能拿到 pickSite。
  const MY_SITE = CXH.pickSite && CXH.pickSite();
  if (!MY_SITE || MY_SITE.id !== 'chaoxing') return;

  /* ================================================================== *
   * 常量表
   * ================================================================== */
  const SEL = {
    roots: ['.TiMu', '.questionLi', '.question-item'],
    stem: [
      '.Zy_TItle .clearfix',
      '.Zy_TItle',
      '.mark_name .colorDeep',
      '.splitS-left .mark_name',
      '.question-name .html-content-box',
      ':scope > h3',
      ':scope > p',
    ],
    typeInput: ['input[id^="answertype"]', 'input[name^="answertype"]'],
    optionText: ['.after', 'label:not(.before)', '.answer_p', '.textDIV', '.eidtDiv', '.option-result'],
    optionInput: 'input[type=radio], input[type=checkbox]',
    // 复合题
    composite: ['.filling_answer', '.reading_answer'],
    saveSingle: 'span.saveSingleSelect',
    // 字体加密（题干被替换成私用区字形）—— 遇到要提醒用户
    fontSecret: '.font-cxsecret',
    // 已批阅页里的正确答案
    reviewAnswer: ['.Py_answer', '.mark_answer'],
    reviewRight: '.dui',
    reviewWrong: '.cuo',
    // 乱序选项标记
    randomOptions: '#randomOptions',
    // 人脸识别
    faceMasks: ['#fcqrimg', '.chapterVideoFaceMaskDiv'],
  };

  /** 题型数字编码 → 内部题型名 */
  const TYPE_BY_CODE = {
    0: 'single', 1: 'multi', 2: 'short', 3: 'judge', 4: 'fill',
    5: 'short', 6: 'short', 7: 'short', 8: 'fill', 9: 'short', 10: 'short',
    11: 'match', 14: 'composite', 15: 'composite',
  };

  const TYPE_BY_PREFIX = [
    [/单选/, 'single'], [/多选/, 'multi'], [/判断/, 'judge'],
    [/填空/, 'fill'], [/简答|论述|名词解释|计算|分录|其他|资料/, 'short'],
    [/连线/, 'match'], [/完形|阅读/, 'composite'],
  ];

  const UNSUPPORTED = ['match', 'composite'];

  function cfg() { return (CXH.config && CXH.config.quiz) || CXH.S.DEFAULTS.quiz; }
  function aiCfg() { return (CXH.config && CXH.config.ai) || CXH.S.DEFAULTS.ai; }
  function aiReady() { const a = aiCfg(); return !!(a.enabled && a.apiKey); }

  /* ================================================================== *
   * 一、抽取题目
   * ================================================================== */

  function isQuizPage() {
    for (const sel of SEL.roots) {
      try { if (document.querySelectorAll(sel).length) return true; } catch (_) {}
    }
    return false;
  }

  function isReviewPage() {
    return /selectWorkQuestionYiPiYue|\/work\/view/i.test(location.href);
  }

  function pickRoots() {
    for (const sel of SEL.roots) {
      let list = [];
      try { list = Array.from(document.querySelectorAll(sel)); } catch (_) { continue; }
      if (list.length) return { sel, list };
    }
    return { sel: null, list: [] };
  }

  /** 题目 id：从 input 的 name/id 后缀取，例如 answer1234 → 1234 */
  function extractQid(root) {
    try {
      const inp = root.querySelector('input[name^="answer"]:not([name^="answertype"]), input[id^="answer"]:not([id^="answertype"])');
      if (inp) {
        const raw = inp.name || inp.id || '';
        const m = raw.match(/(\d+)/);
        if (m) return m[1];
      }
    } catch (_) {}
    return null;
  }

  function detectType(root, qid, stem) {
    // 1) 题型 input 的 value
    let typeInput = null;
    try {
      if (qid) typeInput = document.getElementById('answertype' + qid);
      if (!typeInput) {
        for (const sel of SEL.typeInput) {
          typeInput = root.querySelector(sel);
          if (typeInput) break;
        }
      }
      // 考试页的干扰 input：只认 name 形如 type123 的
      if (!typeInput) {
        const cands = Array.from(root.querySelectorAll('input[name^="type"]'));
        typeInput = cands.find((el) => /^type\d+$/.test(el.name || '')) || null;
      }
    } catch (_) {}

    if (typeInput) {
      const code = parseInt(typeInput.value, 10);
      if (!Number.isNaN(code) && TYPE_BY_CODE[code]) return { type: TYPE_BY_CODE[code], code, how: 'input' };
    }

    // 2) 题干前缀
    for (const [re, type] of TYPE_BY_PREFIX) {
      if (re.test(stem)) return { type, code: null, how: 'prefix' };
    }

    // 3) 控件特征
    try {
      const checks = root.querySelectorAll('input[type=checkbox]');
      if (checks.length) return { type: 'multi', code: null, how: 'widget' };
      const radios = Array.from(root.querySelectorAll('input[type=radio]'));
      if (radios.length === 2 && radios.every((r) => /^(true|false)$/i.test(r.value || ''))) {
        return { type: 'judge', code: null, how: 'widget' };
      }
      if (radios.length) return { type: 'single', code: null, how: 'widget' };
      if (root.querySelector('textarea')) return { type: 'fill', code: null, how: 'widget' };
    } catch (_) {}

    return { type: 'unknown', code: null, how: 'none' };
  }

  /** 收集选项：以原生 input 为权威，配对的文本元素一起带上 */
  function collectOptions(root) {
    const out = [];
    let inputs = [];
    try { inputs = Array.from(root.querySelectorAll('ul li ' + SEL.optionInput + ', li ' + SEL.optionInput)); } catch (_) {}
    if (!inputs.length) {
      try { inputs = Array.from(root.querySelectorAll(SEL.optionInput)); } catch (_) {}
    }

    if (inputs.length) {
      inputs.forEach((inp, i) => {
        const li = inp.closest('li') || inp.parentElement || root;
        let textEl = null;
        for (const sel of SEL.optionText) {
          try { textEl = li.querySelector(sel); } catch (_) {}
          if (textEl) break;
        }
        let label = String.fromCharCode(65 + i);
        const v = String(inp.value == null ? '' : inp.value).trim();
        if (/^[A-Za-z]$/.test(v)) label = v.toUpperCase();
        const text = CXH.text(textEl) || CXH.text(li).replace(CXH.text(inp), '').trim();
        out.push({
          label,
          text,
          input: inp,
          el: textEl || li,
          judgeValue: /^(true|false)$/i.test(v) ? v.toLowerCase() : null,
        });
      });
      return out;
    }

    // 没有原生 input：用文本元素兜底
    let els = [];
    for (const sel of SEL.optionText) {
      try { els = Array.from(root.querySelectorAll('ul li ' + sel + ', li ' + sel)); } catch (_) {}
      if (els.length) break;
    }
    els.forEach((el, i) => {
      out.push({ label: String.fromCharCode(65 + i), text: CXH.text(el), input: null, el, judgeValue: null });
    });
    return out;
  }

  /**
   * 学习通会往每道题里塞一个 <input id="answertype123" value="0"> 之类的元数据输入框。
   * 它要是被当成「填空答题框」，题目就会被误判为「已经答过」而整题跳过 ——
   * 这个 bug 会让扩展在真实页面上什么都不做（E2E 抓到过）。
   */
  function isMetaInput(el) {
    if (!el) return true;
    const id = String(el.id || '');
    const nm = String(el.name || '');
    if (/^answertype/i.test(id) || /^answertype/i.test(nm)) return true;
    if (String(el.type || '').toLowerCase() === 'hidden') return true;
    return false;
  }

  function collectBlanks(root) {
    const sels = [
      'ul li textarea',
      'textarea',
      '.eidtDiv textarea',
      '.eidtDiv input[type=text]',
      'input.eidtDiv',
      'input[type=text]',
      '[contenteditable="true"]',
    ];
    const out = [];
    for (const sel of sels) {
      let list = [];
      try { list = Array.from(root.querySelectorAll(sel)); } catch (_) { continue; }
      for (const el of list) {
        if (isMetaInput(el)) continue;
        if (!out.includes(el)) out.push(el);
      }
      if (out.length) break;
    }
    return out;
  }

  /**
   * 统一的「这个选项/这道题是不是已作答」判定。
   * 优先级（来自实证）：input.checked → aria-checked → check_answer / option-result.active 类名。
   */
  function elSelected(el, input) {
    try {
      if (input && input.checked) return true;
      if (!el) return false;
      const li = el.closest('li') || el.parentElement;
      for (const p of [el, li]) {
        if (!p) continue;
        if (p.getAttribute && p.getAttribute('aria-checked') === 'true') return true;
        const cn = String(p.className || '');
        if (/check_answer/.test(cn)) return true;
        // 随堂练习的选项是 div，选中会给 .active
        if (/option-result|option-item/.test(cn) && /(^|\s)active(\s|$)/.test(cn)) return true;
        if (p.querySelector) {
          const inp = p.querySelector(SEL.optionInput);
          if (inp && inp.checked) return true;
        }
      }
    } catch (_) {}
    return false;
  }

  /** 该题是不是已经答过了（尊重用户既有作答） */
  function isAnswered(root, options) {
    try {
      for (const o of options) {
        if (elSelected(o.el, o.input)) return true;
      }
      const blanks = collectBlanks(root);
      if (blanks.length) {
        const hasContent = blanks.some((t) => {
          if (t.isContentEditable) return String(t.innerText || t.textContent || '').trim().length > 0;
          return String(t.value || '').trim().length > 0;
        });
        if (hasContent) return true;
      }
    } catch (_) {}
    return false;
  }

  function extractOne(root, index) {
    const qid = extractQid(root);
    const stem = CXH.firstText(root, SEL.stem).replace(/\s+/g, ' ').trim();
    const { type, code, how } = detectType(root, qid, stem);
    const options = collectOptions(root);
    const blanks = collectBlanks(root);
    const answered = isAnswered(root, options);

    return {
      index,
      id: qid || ('q' + (index + 1)),
      qid,
      root,
      stem,
      type,
      code,
      how,
      options,
      blanks,
      answered,
      // 复合题 / 连线题需要更复杂的交互，先明确标出来而不是瞎填
      unsupported: UNSUPPORTED.indexOf(type) >= 0 || !!(root.querySelector(SEL.composite.join(',')) && !options.length),
    };
  }

  function extractAll() {
    const { sel, list } = pickRoots();
    const qs = list.map((root, i) => extractOne(root, i)).filter((q) => q.stem || q.options.length);
    CXH.log('识别到 ' + qs.length + ' 道题（容器 ' + sel + '）');
    const bad = qs.filter((q) => q.type === 'unknown' || q.unsupported);
    if (bad.length) CXH.log('其中 ' + bad.length + ' 道题题型无法处理（连线/完形阅读/未识别），会跳过');
    return qs;
  }

  /* ================================================================== *
   * 二、取答案
   * ================================================================== */

  function shuffledOptions() {
    try {
      const el = document.querySelector(SEL.randomOptions);
      if (!el) return false;
      const v = String(el.value == null ? el.getAttribute('value') : el.value).trim();
      return !!v && v.toLowerCase() !== 'false';
    } catch (_) {}
    return false;
  }

  /**
   * 取答案。题库 → AI 合批这段与平台无关，统一走 CXH.engine，
   * 这里只补上学习通特有的输入（选项是否被打乱）。
   */
  async function acquireAnswers(questions) {
    return CXH.engine.acquireAnswers(questions, { answerAsText: shuffledOptions() });
  }

  /* ================================================================== *
   * 三、填充
   * ================================================================== */

  /** 回读：判断某个选项现在是否处于选中态 */
  function optionSelected(o) {
    return elSelected(o.el, o.input);
  }

  /** 点一个选项，点完回读确认（防静默失效） */
  async function clickOption(o, wantOn) {
    if (optionSelected(o) === wantOn) return true;

    const attempts = [
      () => o.input && o.input.click(),
      () => o.el && o.el.click(),
      () => { if (o.el) CXH.realClick(o.el); },
      () => {
        const li = o.el && (o.el.closest('li') || o.el.parentElement);
        const inp = li && li.querySelector(SEL.optionInput);
        if (inp) inp.click();
      },
    ];

    for (const act of attempts) {
      try { act(); } catch (_) {}
      await CXH.sleep(160);
      if (optionSelected(o) === wantOn) return true;
    }
    return false;
  }

  async function fillChoice(q, answer) {
    const letters = CXH.resolveChoice(answer, q.options, q.type);
    if (!letters.length) return { ok: false, reason: '答案无法对应到任何选项（' + answer + '）' };

    // 单选/判断：选中目标时浏览器会自动取消同组其它选项，不用手动清。
    // 多选才需要先取消不该选的。
    let allOk = true;
    if (q.type === 'multi') {
      for (const o of q.options) {
        if (letters.indexOf(o.label) < 0 && optionSelected(o)) await clickOption(o, false);
      }
    }
    for (const L of letters) {
      const o = q.options.find((x) => x.label === L);
      if (!o) { allOk = false; continue; }
      const ok = await clickOption(o, true);
      if (!ok) {
        allOk = false;
        CXH.log('第 ' + (q.index + 1) + ' 题选项 ' + L + ' 点击后回读失败');
      }
    }
    return { ok: allOk, letters };
  }

  function splitBlankAnswer(a) {
    let s = String(a == null ? '' : a);
    // 各来源用的分隔符不一样，统一接受
    if (s.indexOf('|||') >= 0) return s.split('|||').map((x) => x.trim());
    if (s.indexOf('\x01') >= 0) return s.split('\x01').map((x) => x.trim());
    if (s.indexOf('#') >= 0) return s.split('#').map((x) => x.trim());
    if (s.indexOf('|') >= 0) return s.split('|').map((x) => x.trim());
    return [s.trim()];
  }

  function readBlank(el) {
    if (!el) return '';
    if (el.isContentEditable) return String(el.innerText || el.textContent || '').trim();
    return String(el.value || '').trim();
  }

  async function writeBlank(el, val) {
    if (!el) return false;
    const want = String(val).trim();
    if (el.isContentEditable) {
      try {
        el.focus();
        el.textContent = want;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
      } catch (_) {}
      return readBlank(el) === want;
    }
    CXH.setInputValue(el, want);
    await CXH.sleep(120);
    if (readBlank(el) !== want) {
      // 有些页面会在 input 事件里把值重置回去，直接赋值再补一次事件
      try { el.value = want; } catch (_) {}
      CXH.setInputValue(el, want);
      await CXH.sleep(80);
    }
    return readBlank(el) === want;
  }

  async function fillBlank(q, answer) {
    const parts = splitBlankAnswer(answer);
    const blanks = q.blanks || [];
    if (!blanks.length) {
      // 可能是 UEditor 富文本框
      try {
        const r = await CXH.page('fillEditor', { text: String(answer) });
        if (r && r.filled && r.filled.length) return { ok: true, how: 'editor' };
      } catch (_) {}
      return { ok: false, reason: '没找到输入框' };
    }

    let ok = true;
    for (let i = 0; i < blanks.length; i++) {
      const val = parts[i] != null ? parts[i] : (parts.length === 1 ? parts[0] : '');
      if (!val) { ok = false; continue; }
      const good = await writeBlank(blanks[i], val);
      if (!good) {
        ok = false;
        CXH.log('第 ' + (q.index + 1) + ' 题第 ' + (i + 1) + ' 个空填不进去');
      }
    }
    return { ok, count: blanks.length, parts: parts.length };
  }

  async function fillOne(q, entry) {
    if (!entry || entry.answer == null || entry.answer === '') {
      return { ok: false, reason: '没有答案' };
    }
    if (q.unsupported) return { ok: false, reason: '题型不支持自动填写' };
    if (q.type === 'fill' || q.type === 'short') return fillBlank(q, entry.answer);
    return fillChoice(q, entry.answer);
  }

  /* ================================================================== *
   * 四、主流程
   * ================================================================== */
  let running = false;

  async function run(opts) {
    const o = opts || {};
    if (running) { CXH.log('答题流程正在运行中，忽略重复触发'); return; }
    if (!isQuizPage()) return false;
    running = true;
    try {
      if (!CXH.config || !CXH.config.enabled) { CXH.log('插件总开关是关的'); return false; }
      if (!o.force && !cfg().autoFill) {
        CXH.log('「自动答题」开关没开。要现在就答一次，请点面板上的「答本页」。');
        return false;
      }

      // 人脸识别弹窗出现时立刻停手
      try {
        const f = await CXH.page('faceCheck');
        if (f && (f.old || f.now)) {
          CXH.log('⚠ 检测到人脸识别弹窗，已停止自动操作，请本人完成验证');
          CXH.status('需要人脸验证，已停手', 'warn');
          return false;
        }
      } catch (_) {}

      // 字体加密提醒：这类题目的字被替换过，题库和 AI 都可能答错
      if (document.querySelector(SEL.fontSecret)) {
        CXH.log('⚠ 本页题干使用了字体加密（font-cxsecret），文字可能不可靠，答案仅供参考');
      }

      CXH.status('正在识别题目', 'busy');
      let questions = extractAll();

      // 真实答题页常常先显示「正在加载中」，题目晚几秒才渲染进来。
      // 抽到 0 道就收工 = 页面上什么都不发生（这是「识别不到题目」的主因）。
      if (!questions.length) {
        for (let i = 0; i < 8 && !questions.length; i++) {
          CXH.log('还没识别到题目，1.5 秒后重试（' + (i + 1) + '/8）');
          await CXH.sleep(1500);
          questions = extractAll();
        }
      }
      if (!questions.length) {
        CXH.log('等了约 12 秒仍然没识别到题目。点面板「诊断」把结果发我。');
        CXH.status('没识别到题目', 'warn');
        return false;
      }

      // 已答过的题
      let todo = questions;
      if (cfg().skipAnswered !== false) {
        const already = questions.filter((q) => q.answered);
        todo = questions.filter((q) => !q.answered);
        if (already.length) CXH.log('跳过 ' + already.length + ' 道你已经答过的题');
      }
      if (!todo.length) {
        CXH.log('所有题都已经答过了，不动它');
        CXH.status('题目已全部作答', 'run');
        if (cfg().autoSubmit) await doSubmit(questions, questions.map((q) => ({ answer: 'x' })));
        return true;
      }

      const entries = await acquireAnswers(todo);

      // 逐题填充
      let filled = 0, failed = 0;
      const preview = [];
      for (let i = 0; i < todo.length; i++) {
        const q = todo[i];
        const e = entries[i];
        let r = { ok: false, reason: '没有答案' };
        if (e) r = await fillOne(q, e);
        if (r.ok) filled++; else failed++;

        preview.push({
          index: q.index,
          stem: q.stem.slice(0, 60),
          answer: e ? String(e.answer) : '',
          source: e ? e.source : null,
        });

        // 顺手把 AI 的答案写回题库（越用越准）
        if (e && e.source === 'ai' && r.ok) {
          await CXH.engine.learnBack(q, e.answer, { source: 'ai' });
        }

        if (i < todo.length - 1) await CXH.sleepRange(cfg().perQuestionDelayMs);
      }

      CXH.preview(preview);
      CXH.log('作答完成：成功 ' + filled + ' 题，失败 ' + failed + ' 题');
      CXH.status(filled + ' 题已填' + (failed ? '，' + failed + ' 题没填上' : ''), failed ? 'warn' : 'run');

      // 提交
      if (cfg().autoSubmit) {
        await doSubmit(todo, entries);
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

  async function doSubmit(questions, entries) {
    const allAnswered = entries.length > 0 && entries.every((e) => e && e.answer != null && e.answer !== '');
    if (cfg().submitOnlyWhenAllAnswered && !allAnswered) {
      CXH.log('有题没答上，按设置不自动提交（避免白扣分）');
      CXH.status('未全部答出，未提交', 'warn');
      return;
    }

    const delay = cfg().beforeSubmitDelayMs || 1500;
    CXH.log('' + Math.round(delay / 1000) + ' 秒后自动提交…');
    await CXH.sleep(delay);

    let g = {};
    try { g = await CXH.page('globals'); } catch (_) {}
    const haveFn = ['btnBlueSubmit', 'form1submit'].filter((n) => g[n] === 'function');
    if (!haveFn.length) {
      CXH.log('页面上没有找到提交函数（btnBlueSubmit/form1submit），已停手。不会自己拼接口提交。');
      CXH.status('未能自动提交，请手动点提交', 'warn');
      return;
    }
    CXH.log('可用的提交函数：' + haveFn.join(', '));

    let r1 = {};
    try { r1 = await CXH.page('submitWork', { mode: 'submit' }); } catch (e) { CXH.log('调用提交出错：' + e.message); return; }
    CXH.log('提交调用结果：' + JSON.stringify(r1));
    if (r1.missing && r1.missing.length) {
      CXH.log('提交函数没调起来，已停手');
      return;
    }

    await CXH.sleep(1200);
    let r2 = {};
    try { r2 = await CXH.page('confirmSubmit'); } catch (e) { CXH.log('处理确认框出错：' + e.message); }
    CXH.log('确认框处理：' + JSON.stringify(r2));

    await CXH.sleep(1500);

    // 提交后如果页面还在答题状态，说明没提交成功
    if (isQuizPage()) {
      CXH.log('页面仍在答题状态，可能没提交成功或是「提交后不可改」被拦。请看一眼页面。');
      CXH.status('提交结果待确认', 'warn');
    } else {
      CXH.log('已离开答题页，提交基本成功');
      CXH.status('已提交', 'run');
    }
  }

  /* ================================================================== *
   * 五、答案回收（已批阅详情页 → 题库）
   * ================================================================== */

  /** 从「正确答案：A」这类文本里抠出答案。
   *  坑：`.Py_answer` 里同时有「正确答案：A」和「我的答案：B」，
   *  如果先按「答案：」切，会把我的答案当成正确答案。所以必须先掐掉后半段。 */
  function parseOfficialAnswer(text) {
    let t = String(text || '');
    t = t.split(/我的答案|你的答案|学生答案/)[0];   // 只留「正确答案」那一半
    t = t.replace(/^[\s\S]*?正确答案\s*[:：]?\s*/, '');
    t = t.replace(/^[\s\S]*?答案\s*[:：]?\s*/, '');
    t = t.replace(/\s+/g, '');
    t = t.replace(/[（(][^)）]*[)）]/g, '');
    return t.trim();
  }

  async function harvest() {
    if (!isReviewPage()) return false;
    const { list } = pickRoots();
    if (!list.length) return false;

    CXH.log('已批阅页面，开始回收官方答案…');
    CXH.status('回收答案中', 'busy');

    let saved = 0, skipped = 0;
    const preview = [];

    for (let i = 0; i < list.length; i++) {
      const root = list[i];
      const qid = extractQid(root);
      const stem = CXH.firstText(root, SEL.stem).replace(/\s+/g, ' ').trim();
      if (!stem) { skipped++; continue; }

      const { type } = detectType(root, qid, stem);
      const options = collectOptions(root);

      // 官方答案文本：只取第一个 span（实证做法是 .Py_answer > span:eq(0)）
      let raw = '';
      const ansEl = root.querySelector('.Py_answer');
      if (ansEl) {
        const first = ansEl.querySelector('span');
        raw = CXH.text(first) || CXH.text(ansEl);
      }
      if (!raw) {
        const alt = root.querySelector('.mark_answer');
        if (alt) raw = CXH.text(alt.querySelector('span') || alt);
      }
      let answer = parseOfficialAnswer(raw);

      // 判断题：√ / × 可能在别的地方
      if (!answer || (type === 'judge' && !/对|错|正确|错误|√|×/.test(answer))) {
        const font = root.querySelector('.font20');
        if (font) {
          const t = CXH.text(font);
          if (/[√×✓✗对错]/.test(t)) answer = /[√✓对]/.test(t) ? '对' : '错';
        }
      }
      // 用对错标记类名兜底
      if (!answer) {
        if (root.querySelector(SEL.reviewRight)) answer = '对';
        else if (root.querySelector(SEL.reviewWrong)) answer = '错';
      }

      if (!answer) { skipped++; continue; }

      // 把字母答案还原成「选项原文」，这样即使选项顺序变了也能匹配上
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
          type,
          options: options.map((o) => ({ label: o.label, text: o.text })),
          source: 'official',
        });
        saved++;
        preview.push({ index: i, stem: stem.slice(0, 60), answer: store, source: 'bank' });
      } catch (e) {
        skipped++;
      }
    }

    if (preview.length) CXH.preview(preview);
    CXH.log('答案回收完成：写入 ' + saved + ' 条，跳过 ' + skipped + ' 条');
    CXH.status('回收 ' + saved + ' 条官方答案', saved ? 'run' : 'warn');
    return true;
  }

  /* ================================================================== *
   * 对外接口
   * ================================================================== */
  let quizPollTimer = null;

  /** 页面上还没有题目时持续轮询 —— 题目往往是异步渲染进来的 */
  function pollForQuizPage() {
    if (quizPollTimer) return;
    let tries = 0;
    quizPollTimer = setInterval(() => {
      tries++;
      if (isQuizPage()) {
        clearInterval(quizPollTimer); quizPollTimer = null;
        CXH.log('题目已加载出来（第 ' + tries + ' 次探测），开始作答');
        setTimeout(() => run(), 1200);
        return;
      }
      if (tries >= 20) {
        clearInterval(quizPollTimer); quizPollTimer = null;
        CXH.log('等了约 30 秒，这个页面上仍然没有题目。点面板「诊断」把结果发我。');
      }
    }, 1500);
  }

  CXH.quiz = {
    run,
    harvest,
    extractAll,
    isQuizPage,
    isReviewPage,
    start() {
      if (isReviewPage()) {
        // 已批阅页：自动回收一次（这是纯收益动作，不需要额外开关）
        setTimeout(() => harvest(), 1500);
        return;
      }
      if (isQuizPage()) {
        setTimeout(() => run(), 1800);
        return;
      }
      // 答题页本身也可能还没渲染好（或者这是个外部套壳页）。
      // 但播放器帧/任务点帧也都会跑到这里，不加限制就会在每个视频帧里
      // 刷「等了约 30 秒仍然没有题目」—— 纯噪音。
      let isTop = false;
      try { isTop = window.top === window.self; } catch (_) {}
      if (!isTop && !/\/(work|exam)\/|selectWorkQuestion|doHomeWork|workId=|examId=/i.test(location.href)) return;
      pollForQuizPage();
    },
  };

  window.addEventListener('cxh:quiz-now', () => {
    const p = window.CXH.pageInfo();
    if (isReviewPage()) harvest();
    else if (isQuizPage()) run({ force: true });
    else CXH.log('本页没有识别到题目');
  });
})();
