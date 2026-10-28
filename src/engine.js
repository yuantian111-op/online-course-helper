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

    if (!need.length) return results;

    /* ---------- 2. AI ---------- */
    if (order.indexOf('ai') < 0) {
      log('答案来源没勾 AI，剩余 ' + need.length + ' 题未作答');
      return results;
    }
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

  /**
   * 把一个答案写回本地题库。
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
    try {
      await CXH.bankPut(q.stem, store, {
        type,
        options: opts,
        source: (meta && meta.source) || 'ai',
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
    learnBack,
    previewRows,
    toAiQuestion,
    defaultContext,
    aiReady,
  };
})();
