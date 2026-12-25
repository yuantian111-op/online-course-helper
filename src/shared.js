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
      // 题干字体加密（.font-cxsecret）时，用页面里那张自定义字体反查回真字。
      // 关掉的话遇到加密题只能看到乱码，答案没法保证。
      fontDecode: true,
      // 反查出来的字可信度低于这个值就当没解出来（0~1）
      fontMinConfidence: 0.62,
    },

    ai: {
      enabled: false,
      baseUrl: 'https://api.deepseek.com',
      apiKey: '',
      model: 'deepseek-chat',
      // ── 视觉答题 ────────────────────────────────────────────────
      // 题干被 .font-cxsecret 加密、或读出来的文字明显是乱码时，
      // 直接把题目截图交给有视觉能力的模型看，绕开字体问题。
      vision: true,
      // 视觉模型可以和文本模型不同（中转站常见）。留空 = 跟 model 一样。
      visionModel: '',
      visionTimeoutMs: 120000,
      // 一张图长边最大像素。1280 是"题面还看得清"和"请求别太贵"的平衡点。
      visionMaxEdge: 1280,
      // 一次请求最多带几张图。图越多越慢越贵，超过就分批。
      visionBatch: 6,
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
    const incoming = String(answer);
    const incomingSource = m.source || 'manual';
    // 来源优先级：官方回收 = 手动导入 > AI/普通题库。
    // 低优先级来源不能把高优先级答案覆盖掉 —— 以前一条 AI 猜测会把刚回收的
    // 官方答案冲掉，题库越用越不准。冲突仍然记录下来，但答案保留更可信的那条。
    const rank = (src) => ({ official: 3, manual: 3, import: 3, bank: 1, ai: 1 }[src] || 1);
    const accept = !prev || incoming === prev.a || rank(incomingSource) >= rank(prev.source);
    const nextAnswer = accept ? incoming : prev.a;
    const nextSource = accept ? incomingSource : (prev.source || 'manual');
    out[key] = {
      q: String(stem),
      n,
      a: nextAnswer,
      type: (accept ? m.type : prev.type) || m.type || 'unknown',
      options: (accept ? (m.options || null) : (prev.options || null)) || m.options || null,
      source: nextSource,
      ts: (prev && prev.ts) || Date.now(),
      updatedAt: Date.now(),
      hits: prev ? (prev.hits || 0) : 0,
      conflict: (prev && prev.a !== incoming)
        ? { prev: prev.a, prevSource: prev.source, incoming: incoming, incomingSource: incomingSource, ts: Date.now() }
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
   * 6. 字体加密（font-cxsecret）反查
   *
   * 学习通的章节测验/作业有大量题干被替换成私用区字形：DOM 里读出来是
   *   「马撰思撱义毳撴不撮分割的三个撱譒撯成部分是指（）」
   * 屏幕上看到的却是
   *   「马克思主义理论不可分割的三个主要组成部分是指（）」
   *
   * 原理：页面用 @font-face 引入一张字形被置换过的字体，code point 没变、
   * 每个码位指到的**字形轮廓**被换成了别的字。所以光读 textContent 永远是乱的，
   * 但「这张字体里码位 X 画的是哪个字」是可以算出来的 —— 拿标准字体逐个比对
   * 字形轮廓的指纹即可。反查表建一次就缓存，之后按字查表，成本接近 0。
   *
   * 必须注意的两件事：
   *   1) @font-face 的 src 大概率是跨域的（study.chaoxing.com），
   *      fetch 需要走后台（content script 会被 CORS 拦），所以这里只做纯计算，
   *      真正的取字体字节放到 bg.js。
   *   2) 字体一旦反查失败（轮廓不匹配/子集化了私有字形），
   *      绝不能瞎猜 —— 返回 confidence 让上层决定要不要提示用户。
   * ================================================================== */

  /** 一个字形轮廓的指纹：只取「有没有墨」的粗网格，抗缩放、抗 hinting。 */
  function glyphFingerprint(d, gridSize) {
    const n = gridSize || 8;
    const bits = new Uint8Array(n * n);
    if (!d) return null;
    try {
      const contours = d.contours || [];
      for (const c of contours) {
        const pts = c.points || [];
        for (const p of pts) {
          // 坐标是字体单位（通常 upem=1000 或 2048），先归一化
          const nx = Math.min(0.9999, Math.max(0, (p.x - d.xMin) / Math.max(1, d.xMax - d.xMin)));
          const ny = Math.min(0.9999, Math.max(0, (p.y - d.yMin) / Math.max(1, d.yMax - d.yMin)));
          // 字体坐标 y 向上，网格 y 向下
          const gx = Math.floor(nx * n);
          const gy = Math.floor((1 - ny) * n);
          if (gx >= 0 && gx < n && gy >= 0 && gy < n) bits[gy * n + gx] = 1;
        }
      }
    } catch (_) {
      return null;
    }
    let s = '';
    for (let i = 0; i < bits.length; i++) s += bits[i] ? '1' : '0';
    return s;
  }

  /** 两个指纹的汉明距离换算成 0~1 的相似度 */
  function fpScore(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let same = 0;
    for (let i = 0; i < a.length; i++) if (a[i] === b[i]) same++;
    return same / a.length;
  }

  /**
   * 用「标准字体」给出一批候选字的轮廓指纹。
   * @param {Array<{ch:string, d:object}>} glyphs  标准字体里每个字的轮廓（由调用方解码字体得到）
   * @returns {Object<string,string>} ch -> fingerprint
   */
  function buildFingerprints(glyphs, gridSize) {
    const out = {};
    for (const g of glyphs || []) {
      if (!g || !g.ch) continue;
      const fp = glyphFingerprint(g.d, gridSize);
      if (fp) out[g.ch] = fp;
    }
    return out;
  }

  /**
   * 核心反查：给「加密字体的码位→轮廓」和「标准字的轮廓指纹」，
   * 算出「码位→真字」。
   *
   * @param {Array<{code:number, d:object}>} secretGlyphs
   * @param {Object<string,string>} stdFp  ch -> fingerprint
   * @param {number} minScore
   * @returns {{map:Object<number,string>, confidence:Object<number,number>, matched:number, total:number}}
   */
  function decodeFontMap(secretGlyphs, stdFp, minScore) {
    const thr = minScore == null ? 0.62 : minScore;
    const map = {};
    const confidence = {};
    let matched = 0;
    const chars = Object.keys(stdFp || {});
    const secretFps = [];
    for (const g of secretGlyphs || []) {
      if (!g || g.code == null) continue;
      const fp = glyphFingerprint(g.d, 8);
      if (!fp) continue;
      secretFps.push({ code: g.code, fp });
    }
    for (const item of secretFps) {
      let best = null;
      let bestScore = 0;
      for (const ch of chars) {
        const s = fpScore(item.fp, stdFp[ch]);
        if (s > bestScore) { bestScore = s; best = ch; }
      }
      if (best && bestScore >= thr) {
        map[item.code] = best;
        confidence[item.code] = bestScore;
        matched++;
      }
    }
    return { map, confidence, matched, total: secretFps.length };
  }

  /**
   * 用反查表把一段乱码文本还原。
   * 表里没有的字符原样保留 —— 宁可留一个乱码，也不要猜错一个字。
   */
  function applyFontMap(text, map) {
    const s = String(text == null ? '' : text);
    if (!map) return s;
    let out = '';
    for (const ch of s) {
      const code = ch.codePointAt(0);
      const real = map[code];
      out += real || ch;
    }
    return out;
  }

  /**
   * 这段文字像不像被字体加密过？
   * 主判据是「私用区字符占比」—— 学习通的 font-cxsecret 常常直接把码位搬到私用区；
   * 辅助判据是「常用字缺失率」：加密后码位还在 CJK 区，但换成了一堆生僻字。
   * 两条都不满足就当没加密，绝不乱改用户看到的文字。
   */
  function looksEncrypted(text) {
    const s = String(text == null ? '' : text);
    if (!s) return false;
    let pua = 0, cjk = 0, rare = 0;
    const common = commonHanzi();
    for (const ch of s) {
      const c = ch.codePointAt(0);
      if (c >= 0xE000 && c <= 0xF8FF) pua++;
      if (c >= 0x4E00 && c <= 0x9FFF) {
        cjk++;
        if (common.size && !common.has(ch)) rare++;
      }
    }
    if (pua > 0 && pua >= Math.max(1, Math.floor(s.length * 0.2))) return true;
    if (cjk >= 8 && common.size && rare / cjk > 0.55) return true;
    return false;
  }

  /**
   * 常用汉字表：直接用浏览器内置的 GBK 解码器现场生成 GB2312 一级+二级字（6768 字），
   * 不往扩展里塞任何字表资源。TextDecoder('gbk') 是 Encoding Standard 强制要求的，
   * Chrome 一定有；万一没有就返回空集合，让 looksEncrypted 只用私用区判据。
   */
  let _commonHanzi = null;
  function commonHanzi() {
    if (_commonHanzi) return _commonHanzi;
    const set = new Set();
    try {
      const dec = new TextDecoder('gbk');
      for (let hi = 0xB0; hi <= 0xF7; hi++) {
        for (let lo = 0xA1; lo <= 0xFE; lo++) {
          const s = dec.decode(new Uint8Array([hi, lo]));
          if (s && s.length === 1 && s !== '\uFFFD') set.add(s);
        }
      }
    } catch (_) {}
    _commonHanzi = set;
    return set;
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

    // 题库/回写会把多选答案存成「选项原文|||选项原文」。必须按分隔符拆开逐项精确匹配，
    // 不能先 norm 再拿整串做包含判断：那样 「是」会同时命中「不是」和「是」，
    // 一个包含另一个的选项会被一起选中。
    if (type !== 'fill' && type !== 'short' && /\|\|\||\x01/.test(a)) {
      const parts = a.split(/\|\|\||\x01/).map((x) => x.trim()).filter(Boolean);
      if (parts.length > 1) {
        const subType = type === 'judge' ? 'single' : type;
        let ok = true;
        for (const part of parts) {
          const got = resolveChoice(part, opts, subType);
          if (!got.length) { ok = false; break; }
          for (const L of got) if (!picked.includes(L)) picked.push(L);
        }
        if (ok && picked.length) return dedupePreserveOrder(picked);
        picked.length = 0;
      }
    }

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

    // 纯字母串，如 "ACD"。只接受「全是合法选项字母」的串：
    // 以前 "DNA" 这种文本答案会被拆成 D/N/A，再凭容错丢掉 N 选中 D、A。
    const compact = a.replace(/[\s,，、;；/|]/g, '');
    const letters = /^[A-Za-z]+$/.test(compact) ? compact.toUpperCase() : '';
    const labels = opts.map((o) => String(o.label).toUpperCase());
    if (letters && letters.length <= labels.length) {
      const chars = letters.split('');
      if (chars.every((ch) => labels.includes(ch))) {
        for (const h of chars) if (!picked.includes(h)) picked.push(h);
        return dedupePreserveOrder(picked);
      }
    }

    // 答案写的是选项原文 → 精确/包含匹配
    const na = norm(a);
    if (na) {
      // 先找规范化后完全相等的选项。原文答案优先精确命中，
      // 防止「北京」把「北京上海」也一起选中。
      for (const o of opts) {
        const no = norm(o.text);
        if (no && no === na) {
          if (!picked.includes(o.label)) picked.push(o.label);
        }
      }
      if (picked.length) {
        if (type === 'single' || type === 'judge') return [picked[0]];
        return dedupePreserveOrder(picked);
      }
      // 没有完全相等的再退到包含匹配（适合截短/带前后缀的答案）
      for (const o of opts) {
        const no = norm(o.text);
        if (no && no.length >= 2 && (no.includes(na) || na.includes(no))) {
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
    // 字体加密反查
    glyphFingerprint,
    buildFingerprints,
    decodeFontMap,
    applyFontMap,
    looksEncrypted,
    commonHanzi,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = API;
  root.CXHShared = API;
})(typeof globalThis !== 'undefined' ? globalThis : this);
