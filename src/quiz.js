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

  const IS_QUIZ_CHILD = (() => { try { return window.top !== window.self; } catch (_) { return true; } })();

  /* ================================================================== *
   * 常量表
   * ================================================================== */
  const SEL = {
    // .singleQuesId 是作业/考试页另一种题根（真实页面实测存在）
    roots: ['.TiMu', '.questionLi', '.question-item', '.singleQuesId'],
    // 真实作业页的题干在 .Zy_TItle .fontLabel / h3.mark_name 里；
    // 老结构（章节测验）是 .Zy_TItle .clearfix。都要认，且顺序不能乱。
    stem: [
      '.Zy_TItle .clearfix',
      '.Zy_TItle .fontLabel',
      '.fontLabel',
      'h3.mark_name',
      '.mark_name .colorDeep',
      '.splitS-left .mark_name',
      '.question-name .html-content-box',
      '.Zy_TItle',
      ':scope > h3',
      ':scope > p',
    ],
    typeInput: ['input[id^="answertype"]', 'input[name^="answertype"]'],
    optionText: ['.after', '.answer_p', '.textDIV', '.eidtDiv', '.option-result', 'label:not(.before)'],
    // 真实作业页的选项是 <li role="radio|checkbox" data="A" onclick=...>，没有 input
    optionLi: 'li[role="radio"], li[role="checkbox"], li[data], .answerBg, li.before-after, li.before-after-radio, li.before-after-checkbox',
    optionLabelSpan: '.num_option, .num_option_dx, span[data]',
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

  /* ================================================================== *
   * 零、字体加密（font-cxsecret）
   *
   * 学习通部分测验的题干被换成私用/错位字形：DOM 里读出来是乱码，
   * 屏幕上却是正常汉字。题库查的是乱码 → 永远命中 0；AI 拿到的也是乱码 → 答不对。
   * 这里在抽题前后做一次反查，把「码位 → 真字」的表建出来，
   * 之后所有题干、答案回写、AI 提示词都用还原后的文本。
   * ================================================================== */
  const fontState = { map: null, tried: false, ok: false, detail: '', lastAttemptAt: 0, inFlight: null, seen: new Set() };

  function decodeText(s) {
    if (!fontState.map || !s) return s;
    return CXH.font.apply(s, fontState.map);
  }

  /** 页面上还有没有没还原干净的加密题干 */
  function hasEncryptedStem() {
    try {
      const els = document.querySelectorAll(SEL.fontSecret);
      for (const el of els) {
        if (CXH.text(el)) return true;
      }
    } catch (_) {}
    return false;
  }

  /**
   * 建反查表。用页面上所有 .font-cxsecret 的文字当样本 ——
   * 样本越长，一次要反查的字越多，但摊到每题上的耗时反而更省。
   */
  async function buildFontMap(force) {
    if (!CXH.font) { fontState.detail = 'font.js 没加载'; return false; }
    if (!CXH.config || !CXH.config.quiz || CXH.config.quiz.fontDecode === false) {
      fontState.detail = '设置里关掉了字体解密';
      return false;
    }
    if (!hasEncryptedStem()) { fontState.detail = '页面上没有 .font-cxsecret'; return false; }

    const parts = [];
    try {
      document.querySelectorAll(SEL.fontSecret).forEach((el) => {
        const t = CXH.text(el);
        if (t) parts.push(t);
      });
    } catch (_) {}
    const sample = parts.join('');
    if (sample.length < 2) { fontState.detail = '加密题干是空的'; return false; }

    const codes = new Set(Array.from(sample).map((ch) => ch.codePointAt(0)));
    // 已成功还原过、且当前页面所有加密字符都在已见过的集合里 → 直接复用
    if (fontState.ok && fontState.map && Array.from(codes).every((c) => fontState.seen.has(c))) return true;
    // 同一个页面可能同时触发 run/harvest，合并成一次解码
    if (fontState.inFlight) return fontState.inFlight;
    // 旧实现 tried=true 后永久返回 false：第一次字体还没加载好失败一次，
    // 整场测验就再也不重试，只能整页降级。现在失败后允许冷却 1.5 秒再试。
    if (!force && fontState.tried && Date.now() - fontState.lastAttemptAt < 1500) return false;
    fontState.tried = true;
    fontState.lastAttemptAt = Date.now();

    const run = (async () => {
      CXH.log('检测到 ' + parts.length + ' 处字体加密题干（' + sample.length + ' 字），开始反查字形…');
      // 把"能不能反查"的前提条件先打出来：UV 抓到了几个、CSS 里有几个 @font-face。
      try {
        const st = CXH.font.status ? CXH.font.status() : null;
        if (st) {
          CXH.log('反查前提：本机参照字体 ' + (st.families || []).length + ' 种（' +
            (st.families || []).slice(0, 5).join('/') + '）· 已抓到字体URL ' + st.urls +
            ' 条 · CSS @font-face ' + st.cssFaces + ' 条');
        }
      } catch (_) {}
      CXH.status('正在还原加密题干', 'busy');
      try {
        const r = await CXH.font.decode(sample);
        if (!r || !r.map) {
          fontState.detail = '没能匹配到字体（可能字体不在本页加载、或子集里没有这些字）';
          try {
            const dbg = CXH.font && CXH.font.debug;
            if (dbg && dbg.runs && dbg.runs.length) {
              const last = dbg.runs[dbg.runs.length - 1];
              CXH.log('字体反查现场：' + (last.steps || []).join(' / '));
              const g0 = (last.glyphs || [])[0];
              if (g0) {
                CXH.log('样例字 "' + g0.ch + '" top5=' +
                  (g0.top || []).map((t) => t.ch + ':' + t.s).join(' '));
              }
            }
          } catch (_) {}
          CXH.log('⚠ 字体反查失败：' + fontState.detail +
            '。本题干仍是乱码，题库和 AI 都可能答错，请自己核对。');
          CXH.status('加密题干未能还原', 'warn');
          return false;
        }
        fontState.map = r.map;
        fontState.ok = true;
        fontState.detail = r.url || '';
        for (const c of codes) fontState.seen.add(c);
        const preview = CXH.font.apply(sample.slice(0, 24), r.map);
        CXH.log('字体反查成功：' + r.matched + '/' + r.total + ' 个字命中（参照字体 ' +
          (r.refFamily || '?') + '，精确 ' + (r.exact || 0) + '，平均 ' +
          Math.round((r.score || 0) * 100) + '%）');
        CXH.log('还原样例：' + preview + '…');
        CXH.status('加密题干已还原', 'run');
        return true;
      } catch (e) {
        fontState.detail = String((e && e.message) || e);
        CXH.log('字体反查出错：' + fontState.detail);
        return false;
      }
    })();
    fontState.inFlight = run;
    try { return await run; } finally { if (fontState.inFlight === run) fontState.inFlight = null; }
  }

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
      // ⚠ 填空题的答题框是 <textarea name="answer444">，不是 input。
      //   只查 input 会让填空题拿不到题号 → id 退化成 q4 → 回填时答案对错位置。
      const inp = root.querySelector(
        'input[name^="answer"]:not([name^="answertype"]), input[id^="answer"]:not([id^="answertype"]), ' +
        'textarea[name^="answer"], textarea[id^="answer"]');

      if (inp) {
        const raw = inp.name || inp.id || '';
        const m = raw.match(/(\d+)/);
        if (m) return m[1];
      }
      // 真实作业页：题号挂在选项 li 的 qid 上（同一题的 li 共用同一个 qid）
      const li = root.querySelector('li[qid]');
      if (li) {
        const q = String(li.getAttribute('qid') || '');
        if (/^\d+$/.test(q)) return q;
      }
      // 兜底：容器 id 形如 question123 / timu123 / singleQuesId
      const m2 = String(root.id || '').match(/(\d{4,})/);
      if (m2) return m2[1];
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

      // 真实作业页没有 input，靠 li[role] + data 判型
      const roleLis = Array.from(root.querySelectorAll('li[role="radio"], li[role="checkbox"]'));
      if (roleLis.length) {
        const anyCheckbox = roleLis.some((li) => String(li.getAttribute('role')) === 'checkbox');
        if (anyCheckbox) return { type: 'multi', code: null, how: 'role' };
        const datas = roleLis.map((li) => String(li.getAttribute('data') || '').toLowerCase());
        if (datas.length === 2 && datas.every((d) => d === 'true' || d === 'false')) {
          return { type: 'judge', code: null, how: 'role' };
        }
        return { type: 'single', code: null, how: 'role' };
      }
      if (root.querySelector('textarea')) return { type: 'fill', code: null, how: 'widget' };
    } catch (_) {}

    return { type: 'unknown', code: null, how: 'none' };
  }

  /**
   * 真实作业页（doHomeWorkNew / exam）的选项**没有 input**：
   *
   *   <li role="checkbox" class="before-after-checkbox" onclick="addMultipleChoice(this)"
   *       qid="411484618" qtype="1">
   *     <label><span class="num_option_dx" data="A">A</span></label>
   *     马克思主义哲学
   *   </li>
   *
   * 判断题的 data 是 "true"/"false" 而不是字母；选中状态看 li[aria-checked]。
   * 老代码只认 input，于是整页一道题都抽不到（日志表现为「识别到 0 道题」）。
   */
  const LETTER_RE = /^[A-Za-z]$/;

  function optionLabelOf(li) {
    // 1) 显式 data 属性（判断题会返回 true/false，不能当字母用）
    const span = li.querySelector(SEL.optionLabelSpan);
    if (span) {
      const d = String(span.getAttribute('data') || '').trim();
      if (d) return d;
    }
    const own = String(li.getAttribute('data') || '').trim();
    if (own) return own;
    // 2) 首个 <label> / 文本里的 A. 前缀
    const t = CXH.text(li);
    const m = t.match(/^([A-Za-z])[\.、．\s]/);
    if (m) return m[1].toUpperCase();
    return '';
  }

  function collectRoleOptions(root) {
    let lis = [];
    try { lis = Array.from(root.querySelectorAll(SEL.optionLi)); } catch (_) {}
    // 别把复合题内部的 li 也捞进来
    lis = lis.filter((li) => {
      try { return li.closest('.TiMu, .questionLi, .question-item, .singleQuesId') === root; } catch (_) { return true; }
    });
    const out = [];
    let auto = 0;
    for (const li of lis) {
      let label = optionLabelOf(li);
      const judge = /^(true|false)$/i.test(label);
      if (!label || (!judge && !LETTER_RE.test(label))) {
        label = String.fromCharCode(65 + auto);
      }
      auto++;
      // 选项正文 = li 的文本去掉开头那个字母标号
      let text = CXH.text(li);
      const span = li.querySelector(SEL.optionLabelSpan);
      if (span) {
        const st = CXH.text(span);
        if (st && text.indexOf(st) === 0) text = text.slice(st.length).trim();
      }
      text = text.replace(/^[A-Za-z][\.、．\s]+/, '').trim();
      out.push({
        label: judge ? (/^true$/i.test(label) ? 'A' : 'B') : label.toUpperCase(),
        text,
        input: null,
        el: li,
        judgeValue: /^(true|false)$/i.test(label) ? label.toLowerCase() : null,
        rawLabel: label,
      });
    }
    return out;
  }

  /** 收集选项：以原生 input 为权威，配对的文本元素一起带上 */
  function collectOptions(root) {
    const out = [];
    let inputs = [];
    try { inputs = Array.from(root.querySelectorAll('ul li ' + SEL.optionInput + ', li ' + SEL.optionInput)); } catch (_) {}
    if (!inputs.length) {
      try { inputs = Array.from(root.querySelectorAll(SEL.optionInput)); } catch (_) {}
    }

    // 没有 input 但页面是「li[role] + aria-checked」那套 → 走角色版收集
    if (!inputs.length) {
      const role = collectRoleOptions(root);
      if (role.length) return role;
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
    if (/^(type|qtype)\d*$/i.test(nm)) return true;
    if (String(el.type || '').toLowerCase() === 'hidden') return true;
    // 藏在选项卡里的 input（真实作业页每个 li 里都有一个隐藏 radio）
    try { if (el.closest && el.closest('li[role]')) return true; } catch (_) {}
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
        // ★ 真实作业页的权威标记是 aria-checked。
        //   绝不能拿 className 里的 "check" 判：选项基础类名就叫
        //   before-after-checkbox，里面天生带 check —— 那样每个选项都会被判成"已选中"，
        //   结果插件一个都不点。
        if (p.getAttribute && p.getAttribute('aria-checked') === 'true') return true;
        const cn = String(p.className || '');
        // 只认明确表示"选中"的类名，且要排除基础类名里的误伤
        if (/(^|\s)(check_answer|check_answer_dx|isSelect|selected)(\s|$)/.test(cn)) return true;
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
    const rawStem = CXH.firstText(root, SEL.stem).replace(/\s+/g, ' ').trim();
    // 题干里只要有一处 .font-cxsecret，就整段过一遍反查表。
    // 表里没有的码位原样保留 —— 宁可留一个乱码，也不要猜错一个字。
    const encrypted = !!root.querySelector(SEL.fontSecret);
    const stem = encrypted ? decodeText(rawStem) : rawStem;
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
      rawStem,
      encrypted,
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
    // 题少的时候把每题的解剖结果打出来：类型、选项数、填空数、是否已答。
    // 「明明有题却填不上」时，这几行是唯一能定位问题的线索。
    if (qs.length && qs.length <= 12) {
      const desc = qs.map(function (x) {
        return '#' + (x.index + 1) + (x.qid ? '(' + x.qid + ')' : '') +
          ' ' + x.type + (x.encrypted ? '·加密' : '') +
          ' 选项' + x.options.length + ' 填空' + x.blanks.length +
          (x.answered ? ' 已答' : '');
      });
      CXH.log('逐题解剖：' + desc.join(' | '));
    }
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
    const entries = await CXH.engine.acquireAnswers(questions, { answerAsText: shuffledOptions() });

    // 兜底：题库和文本 AI 都没给出答案，而页面确实读不出干净文字（加密/乱码/空题干），
    // 这时候不要再问文本模型了 —— 直接截图看。
    const missing = [];
    for (let i = 0; i < questions.length; i++) {
      if (!entries[i] && !questions[i].unsupported) missing.push(i);
    }
    const dirty = missing.filter(function (i) {
      const q = questions[i];
      return q.encrypted || !q.stem || q.stem.length < 4;
    });
    if (dirty.length && !CXH.engine.visionReady()) {
      // 这里必须说清楚"为什么没答"，否则用户只知道"答不出"，
      // 不知道差的是一个 API Key。报告里 AI=关 就是这个状态。
      const a = (CXH.config && CXH.config.ai) || {};
      let why = '看图答题没启用';
      if (!a.enabled) why = '设置里「AI 答题」没打开';
      else if (!a.apiKey) why = '设置里没填 API Key';
      else if (a.vision === false) why = '设置里「看图答题」被关掉了';
      else if (!CXH.vision) why = 'vision.js 没加载（重新加载扩展）';
      CXH.log('⚠ 有 ' + dirty.length + ' 道题读不出干净题干，需要用视觉答题，但' + why);
      CXH.status('需要配 AI 才能答加密题', 'warn');
    }
    if (dirty.length && CXH.engine.visionReady()) {
      CXH.log('有 ' + dirty.length + ' 道题读不出干净题干，改用截图让模型直接看');
      try {
        const sub = dirty.map(function (i) { return questions[i]; });
        const got = await CXH.engine.acquireByVision(sub, { context: { chapter: currentChapterName() } });
        let hit = 0;
        dirty.forEach(function (qi, k) {
          if (got[k]) { entries[qi] = got[k]; hit++; }
        });
        if (hit) CXH.log('视觉作答补上 ' + hit + '/' + dirty.length + ' 题');
      } catch (e) {
        CXH.log('视觉作答出错：' + e.message);
      }
    }
    return entries;
  }

  function currentChapterName() {
    try {
      return CXH.text(document.querySelector('.posCatalog_active .posCatalog_name')) || '';
    } catch (_) { return ''; }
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
      // 有原生 input 就走它（兼容章节测验）
      () => o.input && o.input.click(),
      // 真实作业页的选项是 <li onclick="addMultipleChoice(this)">，
      // 必须把 click 事件真的发到 li 上，否则页面的 handler 不跑
      () => { if (o.el) CXH.realClick(o.el); },
      () => o.el && o.el.click(),
      () => {
        const li = o.el && (o.el.closest('li') || o.el.parentElement);
        if (!li) return;
        const inp = li.querySelector(SEL.optionInput);
        if (inp) inp.click();
        else CXH.realClick(li);
      },
      () => {
        // 有些模板把 handler 挂在内部的 label / span 上
        const li = o.el && (o.el.closest('li') || o.el.parentElement);
        const inner = li && (li.querySelector('label') || li.querySelector('.num_option_dx'));
        if (inner) CXH.realClick(inner);
      },
    ];

    for (const act of attempts) {
      try { act(); } catch (_) {}
      await CXH.sleep(160);
      if (optionSelected(o) === wantOn) return true;
    }
    // 有些模板点了不动 aria-checked，只在内部 span 上加 check_answer_dx；
    // 也有把状态写在父级 li 上的。最后再宽一点判一次。
    try {
      const li = o.el && (o.el.closest('li') || o.el.parentElement);
      if (li && wantOn) {
        const cn = String(li.className || '');
        const span = li.querySelector(SEL.optionLabelSpan);
        const scn = String((span && span.className) || '');
        if (/check_answer|checked|active/.test(cn + ' ' + scn)) return true;
      }
    } catch (_) {}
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
    // 认领：告诉顶层这一帧有题，顶层就不会再喊"没找到可答的题目"
    try { window.top.postMessage({ __cxhframe: true, role: 'quiz' }, '*'); } catch (_) {}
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

      // 字体加密：先建反查表，再抽题 —— 顺序不能反，
      // 反了的话抽出来的 stem 是乱码，题库必然查不到（真机就是这个现象）。
      await buildFontMap();

      CXH.status('正在识别题目', 'busy');
      let questions = extractAll();

      // 反查表晚到（页面后加载字体）时补一遍
      if (!fontState.ok && questions.some(function (q) { return q.encrypted; })) {
        if (await buildFontMap(true)) {
          questions = questions.map(function (q) {
            if (!q.encrypted) return q;
            return Object.assign({}, q, { stem: decodeText(q.rawStem) });
          });
          CXH.log('已用反查表刷新 ' + questions.filter(function (q) { return q.encrypted; }).length + ' 道加密题的题干');
        }
      }

      // 真实答题页常常先显示「正在加载中」，题目晚几秒才渲染进来。
      // 抽到 0 道就收工 = 页面上什么都不发生（这是「识别不到题目」的主因）。
      if (!questions.length) {
        for (let i = 0; i < 20 && !questions.length; i++) {
          CXH.log('还没识别到题目，1.5 秒后重试（' + (i + 1) + '/20）');
          await CXH.sleep(1500);
          questions = extractAll();
        }
      }
      if (!questions.length) {
        CXH.log('等了约 30 秒仍然没识别到题目。点面板「诊断」把结果发我。');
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

        // 顺手把 AI 的答案写回题库（越用越准）。
        // ⚠ 视觉答案不写：它对应的题干是加密乱码，写进去的 key 下次永远查不到，
        //   只会把一条垃圾数据留在库里。
        if (e && e.source === 'ai' && r.ok) {
          await CXH.engine.learnBack(q, e.answer, { source: 'ai' });
        }

        if (i < todo.length - 1) await CXH.sleepRange(cfg().perQuestionDelayMs);
      }

      CXH.preview(preview);

      // 写完再回读一遍 DOM：点击"看起来成功"但页面没接住的模板很常见，
      // 不回读的话日志会报「成功 N 题」而卷子其实是空的。
      const check = countAnsweredOnPage(todo);
      if (check.missing.length) {
        // 区分两种"空"：
        //   ① 本来就没答案（题库/文本/视觉都没给）→ 说"没答案"，不要说"点击没生效"
        //   ② 有答案但没填进去 → 这才是"点击没有生效"
        const noAns = check.missing.filter(function (n) {
          // check.missing 存的是「第几题」= q.index + 1，按 index 反查更稳
          const k = todo.findIndex(function (x) { return x.index + 1 === n; });
          if (k < 0) return false;
          const e2 = entries[k];
          return !e2 || e2.answer == null || e2.answer === '';
        });
        const clickFail = check.missing.filter(function (n) { return noAns.indexOf(n) < 0; });
        if (noAns.length) {
          CXH.log('⚠ 第 ' + noAns.join('、') + ' 题没拿到答案（题库没命中、AI 也没给），所以是空的');
        }
        if (clickFail.length) {
          CXH.log('⚠ 回读发现第 ' + clickFail.join('、') + ' 题有答案但没填进去（点击没有生效），请手动补一下');
        }
      }
      CXH.log('作答完成：成功 ' + filled + ' 题，失败 ' + failed +
        ' 题，页面回读确认已填 ' + check.done + '/' + todo.length + ' 题');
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

  /**
   * 提交前用**页面真实状态**复核一遍，而不是只看 entries。
   * 以前只信 entries：填不进去的题也算「有答案」，于是被当成全部答出直接提交，
   * 结果是交了一份有空的卷子。现在以 DOM 为准。
   */
  function countAnsweredOnPage(questions) {
    let done = 0;
    const missing = [];
    for (const q of questions) {
      let ok = false;
      try {
        if (q.type === 'fill' || q.type === 'short') {
          const blanks = collectBlanks(q.root);
          ok = blanks.some((b) => String(b.value || b.innerText || '').trim().length > 0);
        } else {
          const opts = collectOptions(q.root);
          ok = opts.some((o) => elSelected(o.el, o.input));
        }
      } catch (_) {}
      if (ok) done++; else missing.push((q.index != null ? q.index + 1 : '?'));
    }
    return { done, missing };
  }

  async function doSubmit(questions, entries) {
    const allAnswered = entries.length > 0 && entries.every((e) => e && e.answer != null && e.answer !== '');
    const page = countAnsweredOnPage(questions);
    if (page.missing.length) {
      CXH.log('页面上还有 ' + page.missing.length + ' 道题是空的（第 ' + page.missing.join('、') + ' 题）');
    }
    if (cfg().submitOnlyWhenAllAnswered && (!allAnswered || page.missing.length)) {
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

    await buildFontMap();

    CXH.log('已批阅页面，开始回收官方答案…');
    CXH.status('回收答案中', 'busy');

    let saved = 0, skipped = 0;
    const preview = [];

    for (let i = 0; i < list.length; i++) {
      const root = list[i];
      const qid = extractQid(root);
      let stem = CXH.firstText(root, SEL.stem).replace(/\s+/g, ' ').trim();
      if (!stem) { skipped++; continue; }
      // 加密题干必须先还原，否则入库的是一条谁也查不到的乱码
      if (root.querySelector(SEL.fontSecret)) stem = decodeText(stem);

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
  let quizPollObserver = null;

  function stopQuizPoll() {
    if (quizPollTimer) { clearInterval(quizPollTimer); quizPollTimer = null; }
    if (quizPollObserver) { try { quizPollObserver.disconnect(); } catch (_) {} quizPollObserver = null; }
  }

  /** 页面上还没有题目时持续轮询 —— 题目往往是异步渲染进来的 */
  function pollForQuizPage() {
    if (quizPollTimer || quizPollObserver) return;
    let tries = 0;
    const startedAt = Date.now();
    const check = () => {
      if (isQuizPage()) {
        stopQuizPoll();
        // 告诉顶层"这帧有题"，这样顶层就不会再报"没找到可答的题目"
        try { window.top.postMessage({ __cxhframe: true, role: 'quiz' }, '*'); } catch (_) {}
        CXH.log('题目已加载出来（第 ' + Math.max(1, tries) + ' 次探测），开始作答');
        setTimeout(() => run(), 1200);
        return true;
      }
      return false;
    };
    quizPollTimer = setInterval(() => {
      tries++;
      if (check()) return;
      if (tries === 20) {
        CXH.log('已经等了约 30 秒，题目还没加载出来，继续等（最多 5 分钟）…');
      }
      if (Date.now() - startedAt >= 300000) {
        stopQuizPoll();
        // 顶层才提示。子帧（播放器壳、任务点壳）本来就不该有题，
        // 以前每条都刷一句，报告里全是噪音，反而掩盖了真正有题的那一帧。
        if (!IS_QUIZ_CHILD) {
          CXH.log('等了约 5 分钟，这个页面上仍然没有题目。点面板「诊断」把结果发我。');
        }
      }
    }, 1500);
    // DOM 一变化就立刻检查，不必干等下一次 1.5 秒心跳；MutationObserver 在
    // 题目 iframe/题目列表插入那一刻就能接上，降低「加载慢就错过」的概率。
    try {
      quizPollObserver = new MutationObserver(() => { if (quizPollTimer || quizPollObserver) check(); });
      quizPollObserver.observe(document.documentElement || document.body, { childList: true, subtree: true });
    } catch (_) { quizPollObserver = null; }
  }

  /**
   * 手动「截图看题」：不查题库、不问文本 AI，直接截当前页的题交给视觉模型。
   * 用在两种场合：
   *   ① 题干被字体加密，自动流程没跑通
   *   ② 页面上明明有题，但插件识别不到（套壳 iframe / canvas 渲染）
   */
  async function runVision(opts) {
    if (!isQuizPage()) return { ok: false, message: '本页没识别到题目' };
    if (!CXH.engine.visionReady()) {
      return { ok: false, message: '看图答题没启用：设置里打开「AI 答题」+「看图答题」并填 API Key' };
    }
    let questions = extractAll();
    if (!questions.length) {
      await CXH.sleep(1500);
      questions = extractAll();
    }
    if (!questions.length) return { ok: false, message: '本页没识别到题目（先用诊断看看 .TiMu/.questionLi 有几个）' };

    CXH.status('截图看题中', 'busy');
    const entries = await CXH.engine.acquireByVision(questions, { context: { chapter: currentChapterName() } });
    let filled = 0, failed = 0;
    const preview = [];
    for (let i = 0; i < questions.length; i++) {
      const q2 = questions[i];
      const e2 = entries[i];
      let r = { ok: false, reason: '没有答案' };
      if (e2) r = await fillOne(q2, e2);
      if (r.ok) filled++; else failed++;
      preview.push({
        index: q2.index,
        stem: String(q2.stem || '').slice(0, 60),
        answer: e2 ? String(e2.answer) : '',
        source: e2 ? e2.source : null,
      });
    }
    CXH.preview(preview);
    CXH.status('截图看题：' + filled + ' 题已填', failed ? 'warn' : 'run');
    return { ok: filled > 0, message: '截图看题完成：成功 ' + filled + ' 题，失败 ' + failed + ' 题' };
  }

  CXH.quiz = {
    run,
    runVision,
    harvest,
    /** 手动触发一次字体反查（面板「诊断」旁边的按钮会用到） */
    decodeFonts: function () { fontState.tried = false; return buildFontMap(true); },
    fontState: function () { return { ok: fontState.ok, detail: fontState.detail, mapped: fontState.map ? Object.keys(fontState.map).length : 0 }; },
    /** 给诊断用：本帧的答题状态一句话说清 */
    quizState: function () {
      try {
        const { sel, list } = pickRoots();
        if (!list.length) return '本帧无题（容器 ' + (sel || '-') + ' 为 0）';
        const qs = list.map(function (root, i) { return extractOne(root, i); });
        const enc = qs.filter(function (x) { return x.encrypted; }).length;
        const done = qs.filter(function (x) { return x.answered; }).length;
        return '本帧 ' + qs.length + ' 题（' + sel + '），已答 ' + done +
          (enc ? '，加密题干 ' + enc : '') +
          (fontState.ok ? '，字体已还原 ' + (fontState.map ? Object.keys(fontState.map).length : 0) + ' 字' : '');
      } catch (e) {
        return '状态读取失败：' + ((e && e.message) || e);
      }
    },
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
    if (isReviewPage()) { harvest(); return; }
    if (isQuizPage()) { run({ force: true }); return; }
    // 本帧没题不代表页面上没题：题通常在卡片 iframe 里。
    // 这里只提示「本帧没题」，把"是不是别的帧有题"交给跨帧总线（video.js 的广播）。
    if (IS_QUIZ_CHILD) return;   // 子帧没题就安静点，别刷屏
    CXH.log('本帧没有题目，已通知子页面去找（题通常在内嵌的作业 iframe 里）');
  });
})();
