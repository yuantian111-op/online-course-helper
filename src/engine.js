/*
 * 学习通 / 知到 课程助手 —— 平台无关引擎
 *
 * 这里只放「跟平台 DOM 完全无关」的东西：
 *   - 取答案：本地题库 → AI 合批请求
 *   - 答案回写题库（越用越准）
 *   - 答案预览行组装
 *
 * 各平台的站点模块（src/sites/*.js）只负责 DOM 抽取与交互。
 * 取答案这一步两个平台共用，避免各写一份、改一处漏一处。
 */
(function () {
  'use strict';
  if (!window.CXH || window.CXH.engine) return;
  const CXH = window.CXH;

  function cfg() { return (CXH.config && CXH.config.quiz) || CXH.S.DEFAULTS.quiz; }
  function aiCfg() { return (CXH.config && CXH.config.ai) || CXH.S.DEFAULTS.ai; }
  function aiReady() { const a = aiCfg(); return !!(a.enabled && a.apiKey); }

  /** 题目 → 发给模型的精简结构 */
  function toAiQuestion(q) {
    return {
      id: q.id,
      type: q.type === 'unknown' ? 'single' : q.type,
      stem: q.stem,
      // 填空题/简答题不发选项（发了反而干扰模型）
      options: (q.type === 'fill' || q.type === 'short')
        ? []
        : (q.options || []).map((o) => ({ label: o.label, text: o.text })),
    };
  }

  /** 没传上下文时的兜底：用页面标题当课程名 */
  function defaultContext(answerAsText) {
    return {
      course: (document.title || '').replace(/[-_|].*$/, '').trim().slice(0, 80),
      chapter: '',
      answerAsText: !!answerAsText,
    };
  }

  /**
   * 取答案。返回与 questions 等长的数组，元素为
   *   { answer, source:'bank'|'ai', how?, score? } | null
   *
   * @param {Array} questions  已抽取的题目，每项需有 { id, type, stem, options, unsupported }
   * @param {Object} [opts]
   *   - answerAsText {boolean} 选项顺序被打乱时置 true
   *   - context {object|function} 传给模型的上下文；函数入参是 answerAsText
   *   - log / status {function} 输出回调（默认用全局 CXH.log / CXH.status）
   */
  async function acquireAnswers(questions, opts) {
    const o = opts || {};
    const log = o.log || CXH.log;
    const status = o.status || CXH.status || function () {};
    const results = questions.map(() => null);
    const qcfg = cfg();
    const order = qcfg.answerSourceOrder || ['bank', 'ai'];
    const asText = !!o.answerAsText;

    if (asText) log('⚠ 本卷选项顺序被打乱，改为按选项原文匹配（不按字母）');

    /* ---------- 1. 本地题库 ---------- */
    const need = [];
    if (order.indexOf('bank') >= 0) {
      let hit = 0;
      for (let i = 0; i < questions.length; i++) {
        const q = questions[i];
        if (!q.stem || q.unsupported) continue;
        try {
          const r = await CXH.bankLookup(q.stem);
          if (r && r.answer) {
            // 区分「从平台官方答案回收来的」（可信）和「普通题库/AI 猜的」
            const fromOfficial = !!(r.item && r.item.source === 'official');
            results[i] = {
              answer: r.answer,
              source: fromOfficial ? 'official' : 'bank',
              how: r.how,
              score: r.score,
            };
            hit++;
            continue;
          }
        } catch (_) { /* 单题查库失败不影响其它题 */ }
        need.push(i);
      }
      log('本地题库命中 ' + hit + '/' + questions.length + ' 题');
    } else {
      for (let i = 0; i < questions.length; i++) if (!questions[i].unsupported) need.push(i);
    }

    // 把「为什么剩下的题没答案」说清楚。原来只有一句「AI 未启用，剩余 N 题需要你手动作答」，
    // 用户看到的是「插件没干活」，实际上很可能是题干加密、题库根本对不上。
    if (need.length) {
      const enc = questions.filter((q) => q && q.encrypted).length;
      if (enc) {
        const st = (CXH.quiz && CXH.quiz.fontState) ? CXH.quiz.fontState() : null;
        log('⚠ 本页有 ' + enc + ' 道题的题干是字体加密的' +
          (st && st.ok ? '（已还原 ' + st.mapped + ' 个字）' : '（没能还原：' + ((st && st.detail) || '未知') + '）'));
      }
    }

    if (!need.length) return results;

    /* ---------- 2. AI ---------- */
    if (order.indexOf('ai') < 0) {
      log('答案来源没勾 AI，剩余 ' + need.length + ' 题未作答');
      return results;
    }

    /* ---------- 2.0 加密题先走视觉 ----------
     * 题干被字体加密时，喂给文本模型的是一串乱码 —— 问了也只会得到瞎猜的答案，
     * 而且还会被写进题库污染数据。这类题直接截图交给视觉模型看。 */
    if (aiReady() && visionReady()) {
      const enc = need.filter(function (i) {
        const q = questions[i];
        return q && (q.encrypted || (q.rawStem && q.rawStem !== q.stem));
      });
      if (enc.length) {
        log('有 ' + enc.length + ' 道题的题干读不干净，改用截图让模型直接看');
        try {
          const sub = enc.map(function (i) { return questions[i]; });
          const got = await acquireByVision(sub, Object.assign({}, o, { log, status }));
          let hit = 0;
          enc.forEach(function (qi, k) {
            if (got[k]) { results[qi] = got[k]; hit++; }
          });
          if (hit) {
            log('视觉作答拿到 ' + hit + '/' + enc.length + ' 题答案');
            for (let i = need.length - 1; i >= 0; i--) {
              if (results[need[i]]) need.splice(i, 1);
            }
          }
        } catch (e) {
          log('视觉作答出错：' + e.message);
        }
      }
    }

    if (!need.length) return results;

    if (!aiReady()) {
      log('AI 未启用，剩余 ' + need.length + ' 题需要你手动作答');
      return results;
    }

    const max = qcfg.maxAiBatch || 40;
    const batches = [];
    for (let i = 0; i < need.length; i += max) batches.push(need.slice(i, i + max));

    let usageTotal = null;
    for (let b = 0; b < batches.length; b++) {
      const idxs = batches[b];
      const payload = idxs.map((i) => toAiQuestion(questions[i]));
      status('AI 作答中 ' + (b + 1) + '/' + batches.length, 'busy');
      log('提交 ' + payload.length + ' 题给 AI…');
      try {
        let context;
        if (typeof o.context === 'function') context = o.context(asText) || defaultContext(asText);
        else context = Object.assign(defaultContext(asText), o.context || {});
        context.answerAsText = asText;

        const res = await CXH.send('CXH_AI_ANSWER', { questions: payload, context });
        const answers = res.answers || {};
        let got = 0;
        for (const i of idxs) {
          const a = answers[String(questions[i].id)];
          if (a != null && a !== '') {
            results[i] = { answer: a, source: 'ai' };
            got++;
          }
        }
        log('AI 返回 ' + got + '/' + payload.length + ' 题答案（模型 ' + res.model + '）');
        if (res.usage) {
          usageTotal = usageTotal || { prompt: 0, completion: 0 };
          usageTotal.prompt += res.usage.prompt_tokens || 0;
          usageTotal.completion += res.usage.completion_tokens || 0;
        }
      } catch (e) {
        log('AI 请求失败：' + e.message);
        status('AI 请求失败', 'err');
      }
    }
    if (usageTotal) {
      log('本次共消耗 ' + usageTotal.prompt + ' 输入 / ' + usageTotal.completion + ' 输出 token');
    }
    return results;
  }

  /* ------------------------------------------------------------------ *
   * 视觉取答案：截图 → 让模型直接看
   *
   * 什么时候用：
   *   - 题干被字体加密（DOM 里是乱码，纯文本 AI 拿到的也是乱码，问了也是瞎猜）
   *   - 或者答题页整体读不出文字（框架渲染、canvas 渲染、iframe 套壳）
   *
   * 为什么它比文本 AI 更可信：模型看到的是**屏幕上真实的像素**，
   * 和考生看到的是同一个画面。字体怎么加密都影响不到它。
   * ------------------------------------------------------------------ */
  function visionCfg() {
    const a = (CXH.config && CXH.config.ai) || CXH.S.DEFAULTS.ai;
    return a;
  }

  function visionReady() {
    const a = visionCfg();
    return !!(a.enabled && a.apiKey && a.vision !== false && CXH.vision);
  }

  /**
   * @param {Array} questions  带 root 元素的题目
   * @param {Object} [opts]    { log, status, context, batch, onProgress }
   * @returns {Promise<Array>} 与 questions 等长的 [{answer, source:'vision'}|null]
   */
  async function acquireByVision(questions, opts) {
    const o = opts || {};
    const log = o.log || CXH.log;
    const status = o.status || CXH.status || function () {};
    const results = questions.map(function () { return null; });
    if (!questions.length) return results;
    if (!visionReady()) {
      log('视觉作答没启用（设置里「AI 答题」和「看图答题」都要打开，并且填了 Key）');
      return results;
    }

    const maxEdge = (visionCfg().visionMaxEdge) || 1280;
    const batchSize = Math.max(1, Math.min(12, (o.batch || visionCfg().visionBatch || 6)));

    status('正在生成题目图', 'busy');
    // 走带降级的入口：截图 → SVG 渲染 → 文字重绘。
    // 文字重绘那一层不需要任何权限，所以"加密题干"这类场景必然能出图。
    const shots = CXH.vision.shootQuestionsWithFallback
      ? await CXH.vision.shootQuestionsWithFallback(questions, { maxEdge })
      : await CXH.vision.shootQuestions(questions, { maxEdge });
    const pairs = [];
    let missed = 0;
    const errs = [];
    for (const s of shots) {
      if (s.img && s.img.dataUrl) pairs.push({ q: questions[s.index], shot: s.img });
      else { missed++; if (s.error) errs.push(s.error); }
    }
    const hows = {};
    for (const p of pairs) { const h = (p.shot && p.shot.how) || '?'; hows[h] = (hows[h] || 0) + 1; }
    const howTxt = Object.keys(hows).map(function (k) {
      return ({ crop: '截屏裁剪', fullscreen: '整屏', svg: 'DOM 渲染', text: '按字体重绘' }[k] || k) + ' ' + hows[k];
    }).join('、');
    log('题目图生成完成：' + pairs.length + '/' + questions.length + ' 道' +
      (howTxt ? '（' + howTxt + '）' : '') +
      (missed ? '，' + missed + ' 道没出图，这些题仍按纯文本处理' : ''));
    if (errs.length) {
      // 截图失败的原因必须说出来：权限没给、窗口最小化、chrome:// 页面……
      // 把原因吞掉的话，用户只会看到"视觉没生效"，排查要猜半天。
      log('截图失败原因：' + Array.from(new Set(errs)).slice(0, 3).join(' / '));
    }
    if (!pairs.length) return results;

    const batches = [];
    for (let i = 0; i < pairs.length; i += batchSize) batches.push(pairs.slice(i, i + batchSize));

    let usage = null;
    for (let b = 0; b < batches.length; b++) {
      const chunk = batches[b];
      status('AI 看图作答 ' + (b + 1) + '/' + batches.length, 'busy');
      const payload = chunk.map(function (p) {
        return {
          id: String(p.q.id),
          type: p.q.type === 'unknown' ? 'single' : p.q.type,
          image: p.shot.dataUrl,
          w: p.shot.w,
          h: p.shot.h,
        };
      });
      try {
        const res = await CXH.send('CXH_AI_VISION_ANSWER', {
          questions: payload,
          context: Object.assign(
            { course: String(document.title || '').slice(0, 60) },
            o.context || {}
          ),
        });
        const answers = res.answers || {};
        let got = 0;
        for (const p of chunk) {
          const a = answers[String(p.q.id)];
          if (a != null && a !== '') {
            const idx = questions.indexOf(p.q);
            if (idx >= 0) results[idx] = { answer: a, source: 'vision' };
            got++;
          }
        }
        log('视觉模型返回 ' + got + '/' + chunk.length + ' 题答案（' + res.model + '）');
        if (res.usage) {
          usage = usage || { prompt: 0, completion: 0, image: 0 };
          usage.prompt += res.usage.prompt_tokens || 0;
          usage.completion += res.usage.completion_tokens || 0;
        }
      } catch (e) {
        log('视觉作答失败（第 ' + (b + 1) + ' 批）：' + e.message);
        status('视觉作答失败', 'err');
      }
    }
    if (usage) log('视觉请求消耗 ' + usage.prompt + ' 输入 / ' + usage.completion + ' 输出 token');
    return results;
  }

  /**
   * 把答案写回本地题库。
   * @param {object} q       题目对象（至少要 stem）
   * @param {string} answer  答案
   * @param {object} meta    { type, options, source }
   */
  async function learnBack(q, answer, meta) {
    if (!q || !q.stem || answer == null || answer === '') return;
    if (!cfg().learnFromAi) return;
    const type = (meta && meta.type) || q.type || 'unknown';
    const opts = (meta && meta.options) || (q.options || []).map((o) => ({ label: o.label, text: o.text }));
    // ⚠ 选项顺序可能被平台打乱（#randomOptions / 知到的随堂题）。
    // 存字母的话，下次同一道题换个顺序就选错了 —— 所以选择题一律把答案
    // 还原成「选项原文」，用 ||| 连接后再入库。resolveChoice 两种都认。
    let store = String(answer);
    try {
      if (opts.length && (type === 'single' || type === 'multi' || type === 'judge')) {
        const letters = CXH.resolveChoice(answer, opts, type);
        const texts = [];
        for (const L of letters) {
          const o = opts.find((x) => String(x.label).toUpperCase() === String(L).toUpperCase());
          if (o && o.text) texts.push(o.text);
        }
        if (texts.length) store = texts.join('|||');
      }
    } catch (_) {}
    // 视觉答案的题干是**加密乱码**，写进题库的 key 是乱码、下次照样查不到，
    // 反而把一条垃圾数据留在库里。所以视觉来源不入库，只留日志。
    const srcTag = (meta && meta.source) || 'ai';
    if (srcTag === 'vision') return;
    try {
      await CXH.bankPut(q.stem, store, {
        type,
        options: opts,
        source: srcTag,
      });
    } catch (_) { /* 写库失败不影响主流程 */ }
  }

  /** 组装面板上的答案预览行 */
  function previewRows(questions, entries) {
    const rows = [];
    for (let i = 0; i < questions.length; i++) {
      const q = questions[i];
      const e = entries[i];
      rows.push({
        index: q.index != null ? q.index : i,
        stem: String(q.stem || '').slice(0, 60),
        answer: e ? String(e.answer == null ? '' : e.answer) : '',
        source: e ? e.source : null,
      });
    }
    return rows;
  }

  CXH.engine = {
    acquireAnswers,
    acquireByVision,
    visionReady,
    visionCfg,
    learnBack,
    previewRows,
    toAiQuestion,
    defaultContext,
    aiReady,
  };
})();
