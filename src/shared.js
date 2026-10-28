/*
 * 学习通课程助手 —— 纯逻辑层（零依赖、不碰 DOM、不碰 chrome.*）
 *
 * 三处共用：
 *   - content script（普通 <script> 加载，挂到 window.CXHShared）
 *   - background service worker（importScripts 加载，挂到 self.CXHShared）
 *   - Node 测试（require 本文件）
 *
 * 这样题库匹配与 AI 输出解析这类「最容易出错、又最难在浏览器里调」的逻辑，
 * 可以脱离浏览器单独跑回归测试。
 */
(function (root) {
  'use strict';

  /* ================================================================== *
   * 1. 默认配置
   * ================================================================== */
  const DEFAULTS = {
    enabled: true,

    video: {
      autoPlay: true,
      playbackRate: 2,
      // 'volume'（推荐：volume=0 但 muted=false，兼容性最好）| 'muted' | 'none'
      silenceMode: 'volume',
      keepPlaying: true,
      antiBlur: true,
      autoNext: true,
      // 任务点没做完也强制跳下一节。默认关 —— 打开可能跳过没交的测验，会丢分
      autoNextForce: false,
      nextDelayMs: 2500,
      // 'ask'（题库/AI，推荐）| 'first'（直接选第一个）| 'manual'（只提示）
      popupQuiz: 'ask',
      resumeOnSeek: true,
      warnRateAbove: 2,
      // 视频卡在 99% 不动时，回退几秒重播，最多几次
      stallGuard: true,
      stallMaxRetry: 3,
      // 知到：平台会独立记录学习进度，播放器跑太超前会被对账拉回。
      // 打开这个，发现本地进度比平台记录超前 15 秒以上就主动回拉。
      progressGuard: true,
    },

    quiz: {
      autoFill: true,
      autoSubmit: false,
      submitOnlyWhenAllAnswered: true,
      beforeSubmitDelayMs: 1500,
      answerSourceOrder: ['bank', 'ai'],
      fuzzyThreshold: 0.82,
      perQuestionDelayMs: [420, 900],
      learnFromAi: true,
      // 页面上已经答过的题不动它（尊重你自己的作答）
      skipAnswered: true,
      maxAiBatch: 40,
    },

    ai: {
      enabled: false,
      baseUrl: 'https://api.deepseek.com',
      apiKey: '',
      model: 'deepseek-chat',
      temperature: 0,
      maxTokens: 4096,
      timeoutMs: 90000,
    },

    ui: {
      panel: true,
      collapsed: false,
      panelPos: null,
      logLines: 120,
    },
  };

  /* ================================================================== *
   * 2. 对象深合并（配置升级时补齐缺失字段）
   * ================================================================== */
  function mergeDeep(base, over) {
    const out = Array.isArray(base) ? base.slice() : Object.assign({}, base);
    if (!over || typeof over !== 'object') return out;
    for (const k of Object.keys(over)) {
      const bv = out[k];
      const ov = over[k];
      if (ov && typeof ov === 'object' && !Array.isArray(ov) &&
          bv && typeof bv === 'object' && !Array.isArray(bv)) {
        out[k] = mergeDeep(bv, ov);
      } else if (ov !== undefined) {
        out[k] = ov;
      }
    }
    return out;
  }

  /* ================================================================== *
   * 3. 文本规范化 / 哈希 / 相似度
   *    这是题库能不能命中的命根子：同一道题不管题号、标点、空白怎么变，
   *    规范化之后必须完全一致。
   * ================================================================== */

  const RE_SPACE = /[\s\u3000\u00a0\u200b-\u200f\u2028\u2029\ufeff]/g;
  const RE_PUNCT = /[，。、；：？！“”‘’（）【】《》〈〉「」『』…—～·,.;:?!"'()[\]{}<>/\\|`~@#$%^&*_+=－–-]/g;
  const RE_TYPE_PREFIX = /^(单选题|多选题|判断题|填空题|简答题|论述题|计算题|名词解释|其他)/;
  const RE_SCORE = /[（(]\s*\d+(\.\d+)?\s*分\s*[)）]/g;
  const RE_IMG_PLACEHOLDER = /\[\s*(图片|公式|image|formula)\s*\]/gi;

  /** 题干/选项 → 可比较的规范串。 */
  function norm(input) {
    let s = String(input == null ? '' : input);
    s = s.replace(RE_IMG_PLACEHOLDER, '');
    s = s.replace(RE_SCORE, '');
    s = s.replace(RE_SPACE, '');
    s = s.replace(RE_PUNCT, '');
    s = s.replace(RE_TYPE_PREFIX, '');
    s = s.replace(/^\d{1,3}/, ''); // 去掉题号
    s = s.replace(/^\d{1,3}/, '');
    return s.toLowerCase();
  }

  /** FNV-1a 32 位 + 长度后缀，降低碰撞。返回 16 进制串。 */
  function hash(str) {
    let h = 0x811c9dc5;
    const s = String(str);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return (h >>> 0).toString(16).padStart(8, '0') + '-' + s.length.toString(36);
  }

  /** 题库主键。 */
  function questionKey(stem) {
    return hash(norm(stem));
  }

  function bigrams(s) {
    const set = new Set();
    if (s.length <= 1) { if (s) set.add(s); return set; }
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  }

  /** Dice 系数 0~1（入参需已 norm）。 */
  function similarity(a, b) {
    if (!a || !b) return 0;
    if (a === b) return 1;
    const A = bigrams(a), B = bigrams(b);
    if (!A.size || !B.size) return 0;
    let inter = 0;
    for (const g of A) if (B.has(g)) inter++;
    return (2 * inter) / (A.size + B.size);
  }

  /** 选项标签标准化：'A' / 'A.' / '（A）' / 'A、' → 'A'。 */
  function normLabel(input) {
    const m = String(input == null ? '' : input).match(/[A-Za-z]/);
    return m ? m[0].toUpperCase() : '';
  }

  /* ================================================================== *
   * 4. 题库核心（纯函数：入参 items，出参新 items / 命中项）
   * ================================================================== */

  /**
   * 查答案。先精确（哈希+逐字校验），再模糊（Dice）。
   * @returns {{hit:object|null, how:'exact'|'fuzzy'|null, score:number}}
   */
  function bankLookup(items, stem, threshold) {
    const empty = { hit: null, how: null, score: 0 };
    if (!items || !stem) return empty;
    const n = norm(stem);
    if (!n) return empty;

    const key = hash(n);
    const exact = items[key];
    if (exact && exact.a && (!exact.n || exact.n === n)) {
      return { hit: exact, how: 'exact', score: 1 };
    }

    // 太短的题干模糊匹配误伤率高，直接放弃
    if (n.length < 6) return empty;

    const thr = threshold == null ? 0.82 : threshold;
    let best = null, bestScore = 0;
    for (const k of Object.keys(items)) {
      const it = items[k];
      if (!it || !it.a || !it.n) continue;
      const lenDiff = Math.abs(it.n.length - n.length);
      if (lenDiff > Math.max(12, n.length * 0.5)) continue;
      const score = similarity(n, it.n);
      if (score > bestScore) { bestScore = score; best = it; }
    }
    if (best && bestScore >= thr) {
      return { hit: best, how: 'fuzzy', score: bestScore };
    }
    return empty;
  }

  /**
   * 写入/更新一条。返回新 items（不修改入参）。
   * 冲突答案会被记录在 conflict 字段里，供人工核对。
   */
  function bankPut(items, stem, answer, meta) {
    const out = Object.assign({}, items || {});
    const n = norm(stem);
    if (!n || answer == null || answer === '') return out;
    const key = hash(n);
    const prev = out[key];
    const m = meta || {};
    out[key] = {
      q: String(stem),
      n,
      a: String(answer),
      type: m.type || 'unknown',
      options: m.options || null,
      source: m.source || 'manual',
      ts: (prev && prev.ts) || Date.now(),
      updatedAt: Date.now(),
      hits: prev ? (prev.hits || 0) : 0,
      conflict: (prev && prev.a !== String(answer))
        ? { prev: prev.a, prevSource: prev.source, ts: Date.now() }
        : ((prev && prev.conflict) || null),
    };
    return out;
  }

  function bankStats(items) {
    const keys = Object.keys(items || {});
    let ai = 0, manual = 0, imported = 0, conflict = 0;
    for (const k of keys) {
      const it = items[k];
      if (it.source === 'ai') ai++;
      else if (it.source === 'import') imported++;
      else manual++;
      if (it.conflict) conflict++;
    }
    return { total: keys.length, ai, manual, imported, conflict };
  }

  /* ================================================================== *
   * 5. AI 提示词与输出解析
   * ================================================================== */

  const TYPE_LABEL = {
    single: '单选题',
    multi: '多选题',
    judge: '判断题',
    fill: '填空题',
    short: '简答题',
    unknown: '未知题型',
  };

  function buildAiMessages(questions, context) {
    const blocks = questions.map((q) => {
      const opts = (q.options || []).map((o) => `   ${o.label}. ${o.text}`).join('\n');
      let block = `【题 ${q.id}】题型：${TYPE_LABEL[q.type] || q.type}\n题干：${q.stem}`;
      if (opts) block += '\n选项：\n' + opts;
      return block;
    });

    const ctx = [];
    const c = context || {};
    if (c.course) ctx.push('课程：' + c.course);
    if (c.chapter) ctx.push('章节：' + c.chapter);
    if (c.chapterTitle) ctx.push('小节：' + c.chapterTitle);
    if (c.snippets && c.snippets.length) {
      ctx.push('课件正文片段（可能含答案依据）：\n' + c.snippets.join('\n---\n').slice(0, 6000));
    }

    const system = [
      '你是一名严谨的学科老师，正在替学生完成一份课程测验。',
      '请逐题给出你判断的正确答案。',
      '',
      '规则：',
      '1. 单选题：只返回一个选项字母，如 "B"。',
      '2. 多选题：返回全部正确选项字母，按字母升序直接拼接，如 "ACD"，不要分隔符。',
      '3. 判断题：若选项里出现「对/错」「正确/错误」「√/×」，就返回这两个词中的一个；若选项是 A/B 陈述句，则返回选项字母。',
      '4. 填空题：返回填空内容，多个空用 "|||" 分隔，不要写题号、不要带括号。',
      '5. 简答题/论述题：不超过 150 字，分点作答。',
      '6. 拿不准也必须给出最可能的答案，不要留空，不要输出任何解释。',
      // 有些考试会把选项顺序打乱，这时候按字母回答会答错 —— 必须按原文回答
      ...(c.answerAsText ? [
        '7. 【重要】本次测验的选项顺序被打乱过，字母不可靠。单选题和多选题都必须返回你选中的选项的**完整原文**（照抄选项文字，不要改写、不要只写字母）。多选题把多个选项原文用 "|||" 连接。',
      ] : []),
      '',
      '只输出如下 JSON，不要 markdown 代码块：',
      '{"answers":[{"id":"题号","answer":"答案"}]}',
    ].join('\n');

    const user = (ctx.length ? ctx.join('\n') + '\n\n' : '') + '题目列表：\n\n' + blocks.join('\n\n');

    return [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ];
  }

  function normalizeAnswer(v) {
    if (Array.isArray(v)) v = v.join('');
    let s = String(v == null ? '' : v).trim();
    // "（A）" / "A." / "A、" → "A"；"ACD" 保持原样
    const m = s.match(/^[（(\[]?\s*([A-Za-z]{1,6})\s*[）)\].、,:：]?$/);
    if (m) return m[1].toUpperCase();
    return s;
  }

  /** 从模型输出里稳健地抠出 {id: answer}。 */
  function parseAiAnswers(content, questions) {
    const out = {};
    const cleaned = String(content == null ? '' : content)
      .replace(/^\s*```(?:json)?\s*/i, '')
      .replace(/\s*```\s*$/, '')
      .trim();

    let obj = null;
    try {
      obj = JSON.parse(cleaned);
    } catch (_) {
      const m = cleaned.match(/\{[\s\S]*\}/);
      if (m) { try { obj = JSON.parse(m[0]); } catch (_) {} }
    }
    if (obj == null) {
      // 退化情况：模型直接输出 "1.A 2.B 3.C" 这类
      const re = /(\d{1,3})\s*[.、:：)）]\s*([A-Za-z]{1,6}|对|错|正确|错误)/g;
      let mm;
      while ((mm = re.exec(cleaned))) out[mm[1]] = normalizeAnswer(mm[2]);
      return out;
    }

    const list = obj.answers || obj.data || obj.result || obj.list ||
      // 裸数组：若元素是对象就当作答案列表，交给下面的循环按 id 取
      ((Array.isArray(obj) && obj.some((x) => x && typeof x === 'object')) ? obj : null);

    if (list && typeof list === 'object' && !Array.isArray(list)) {
      // 有些模型会返回 {"answers":{"123":"A","456":"BCD"}} 而不是数组
      for (const k of Object.keys(list)) {
        const v = list[k];
        if (v != null && typeof v !== 'object') out[String(k)] = normalizeAnswer(v);
        else if (v && typeof v === 'object' && v.answer != null) out[String(k)] = normalizeAnswer(v.answer);
      }
      return out;
    }

    if (Array.isArray(list)) {
      for (const a of list) {
        if (!a || typeof a !== 'object') continue;
        const id = a.id != null ? a.id : (a.questionId != null ? a.questionId : (a.no != null ? a.no : null));
        const ans = a.answer != null ? a.answer : (a.value != null ? a.value : (a.result != null ? a.result : a.ans));
        if (id != null && ans != null) out[String(id)] = normalizeAnswer(ans);
      }
    } else if (Array.isArray(obj)) {
      // 纯字符串数组 → 按题目顺序对应
      obj.forEach((v, i) => {
        if (questions && questions[i] && (typeof v === 'string' || typeof v === 'number')) {
          out[String(questions[i].id)] = normalizeAnswer(v);
        }
      });
    } else {
      for (const k of Object.keys(obj)) {
        const v = obj[k];
        if ((typeof v === 'string' || typeof v === 'number') && /^\d+$/.test(k)) {
          out[k] = normalizeAnswer(v);
        }
      }
    }
    return out;
  }

  /* ================================================================== *
   * 6. 答案 → 选项的匹配（把 AI/题库给的答案对到具体 DOM 选项上）
   * ================================================================== */

  /**
   * 给定答案串和选项数组 [{label,text}]，判断该选哪些 label。
   * 处理三种表达：字母（ACD）、选项原文（判断题的对/错）、多选混合。
   * @returns {string[]} 选中的 label 数组
   */
  function resolveChoice(answer, options, type) {
    const picked = [];
    const opts = options || [];
    if (!opts.length) return picked;
    let a = String(answer == null ? '' : answer).trim();
    if (!a) return picked;

    // 判断题：先按「对/错」这类语义找
    const truthy = /^(对|正确|是|true|T|√|✓|Y|yes)$/i;
    const falsy = /^(错|错误|否|false|F|×|✗|X|N|no)$/i;
    if (type === 'judge' || opts.length === 2) {
      if (truthy.test(a) || falsy.test(a)) {
        const want = truthy.test(a);
        const idx = opts.findIndex((o) => {
          const t = String(o.text || '').trim();
          return want ? truthy.test(t) : falsy.test(t);
        });
        if (idx >= 0) return [opts[idx].label];
        // 选项文字不是对/错时，退化为 A=第一个 / B=第二个
        return [want ? opts[0].label : opts[opts.length - 1].label];
      }
    }

    // 纯字母串，如 "ACD"
    const letters = a.replace(/[^A-Za-z]/g, '').toUpperCase();
    const labels = opts.map((o) => String(o.label).toUpperCase());
    if (letters && letters.length <= labels.length + 2) {
      const hit = letters.split('').filter((ch) => labels.includes(ch));
      // 至少命中一个，且没剩多少无效字符时才认
      if (hit.length && hit.length >= letters.length - 1) {
        for (const h of hit) if (!picked.includes(h)) picked.push(h);
        return dedupePreserveOrder(picked);
      }
    }

    // 答案写的是选项原文 → 精确/包含匹配
    const na = norm(a);
    if (na) {
      for (const o of opts) {
        const no = norm(o.text);
        if (no && (no === na || no.includes(na) || na.includes(no))) {
          if (!picked.includes(o.label)) picked.push(o.label);
        }
      }
      if (picked.length) return dedupePreserveOrder(picked);
      // 最后用相似度兜底
      let best = null, bestScore = 0;
      for (const o of opts) {
        const s = similarity(norm(o.text), na);
        if (s > bestScore) { bestScore = s; best = o; }
      }
      if (best && bestScore >= 0.7) return [best.label];
    }

    // 数字答案（"1" / "2"）→ 第 n 个选项
    if (/^\d+$/.test(a)) {
      const i = parseInt(a, 10) - 1;
      if (i >= 0 && i < opts.length) return [opts[i].label];
    }

    return picked;
  }

  function dedupePreserveOrder(arr) {
    const seen = new Set();
    const out = [];
    for (const x of arr) { if (!seen.has(x)) { seen.add(x); out.push(x); } }
    return out;
  }

  /* ================================================================== *
   * 导出
   * ================================================================== */
  const API = {
    DEFAULTS,
    mergeDeep,
    // 文本
    norm, hash, questionKey, similarity, normLabel,
    // 题库
    bankLookup, bankPut, bankStats,
    // AI
    buildAiMessages, parseAiAnswers, normalizeAnswer, TYPE_LABEL,
    // 答案 → 选项
    resolveChoice,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.CXHShared = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
