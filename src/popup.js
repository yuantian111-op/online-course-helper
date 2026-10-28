/*
 * 学习通课程助手 —— 工具栏弹窗
 * 只做「看状态 + 快捷开关 + 派发命令」，真正的活都在页面的 content script 里。
 */
(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);

  function send(type, payload) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ type, payload }, (res) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message || '后台无响应'));
        if (!res) return reject(new Error('后台无响应'));
        if (!res.ok) return reject(new Error(res.error || '未知错误'));
        resolve(res.data);
      });
    });
  }

  let cfg = null;
  let tabId = null;

  /** 向当前标签页所有 frame 广播一个自定义动作。 */
  function tellTab(action) {
    if (tabId == null) return Promise.resolve();
    return chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: (a) => { window.dispatchEvent(new CustomEvent('cxh:' + a)); },
      args: [action],
    }).catch(() => {});
  }

  const TOGGLES = [
    ['v-autoPlay', 'video.autoPlay'],
    ['v-keepPlaying', 'video.keepPlaying'],
    ['v-autoNext', 'video.autoNext'],
    ['q-autoFill', 'quiz.autoFill'],
  ];

  function getPath(obj, path) {
    return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
  }

  function toForm() {
    for (const [id, path] of TOGGLES) {
      const el = $(id);
      if (el) el.checked = !!getPath(cfg, path);
    }
  }

  async function saveToggle(path, checked) {
    const [a, b] = path.split('.');
    cfg = await send('CXH_SET_CONFIG', { [a]: { [b]: checked } });
    return cfg;
  }

  async function refreshStats() {
    try {
      const st = await send('CXH_BANK_STATS');
      $('s-total').textContent = st.total;
      $('s-ai').textContent = st.ai;
      $('s-conflict').textContent = st.conflict;
    } catch (_) {}
  }

  function setStatus(text, on) {
    $('sub').textContent = text;
    $('dot').className = 'dot' + (on ? ' on' : '');
  }

  /* 支持的平台。新增平台时这里加一条即可。 */
  const SITES = [
    {
      id: 'chaoxing',
      label: '超星学习通',
      host: /(^|\.)chaoxing\.com$/i,
      video: /studentstudy|knowledge\/cards|\/mycourse\//i,
      quiz: /\/(work|exam)\//i,
    },
    {
      id: 'zhihuishu',
      label: '智慧树·知到',
      host: /(^|\.)zhihuishu\.com$/i,
      video: /onlinestudy|videoStudy|studyh5/i,
      quiz: /onlineExam|onlineexam|\/exam\/|\/test\//i,
    },
  ];

  async function inspectTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab) { setStatus('没有活动标签页', false); return; }
    tabId = tab.id;
    const url = tab.url || '';

    let host = '';
    try { host = new URL(url).hostname; } catch (_) { host = ''; }
    const site = SITES.find((s) => s.host.test(host));

    if (!site) {
      setStatus('当前不是支持的网课页面', false);
      $('note').innerHTML = '打开课程的视频页或答题页，插件才会工作。<br>支持：' +
        SITES.map((s) => '<code>' + s.label + '</code>').join('、');
      return;
    }

    if (site.video.test(url)) setStatus('检测到视频课程页 · ' + site.label, true);
    else if (site.quiz.test(url)) setStatus('检测到答题页 · ' + site.label, true);
    else setStatus(site.label + ' 页面（未识别到具体任务）', true);

    const tips = [];
    if (!cfg || !cfg.ai || !cfg.ai.enabled || !cfg.ai.apiKey) {
      tips.push('<b>AI 答题还没配置</b>，题库里没有的题答不出来。<br>到「设置」里填 API Key。');
    } else {
      tips.push('题库命中优先，没命中才问 AI。');
    }
    if (site.id === 'zhihuishu') {
      tips.push('知到倍速上限 <b>1.5x</b>（再高有封号风险），插件会硬夹住，学习通那边设的 2x 不会带过来。');
      tips.push('知到弹题的正确答案平台不给，现有工具都是随机选；本插件用题库 / AI 先答，实在没有才盲选。');
    }
    $('note').innerHTML = tips.join('<br>');
  }

  function bind() {
    for (const [id, path] of TOGGLES) {
      const el = $(id);
      if (!el) continue;
      el.addEventListener('change', async () => {
        try {
          await saveToggle(path, el.checked);
          tellTab('config');
        } catch (e) {
          setStatus('保存失败：' + e.message, false);
          el.checked = !el.checked;
        }
      });
    }

    $('btn-run').addEventListener('click', () => { tellTab('run'); window.close(); });
    $('btn-quiz').addEventListener('click', () => { tellTab('quiz-now'); window.close(); });
    $('btn-options').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });
    $('btn-reload').addEventListener('click', async () => {
      if (tabId == null) return;
      await chrome.tabs.reload(tabId);
      window.close();
    });
  }

  (async function init() {
    bind();
    try {
      cfg = await send('CXH_GET_CONFIG');
      toForm();
    } catch (e) {
      setStatus('读取配置失败：' + e.message, false);
    }
    await inspectTab();
    await refreshStats();
  })();
})();
