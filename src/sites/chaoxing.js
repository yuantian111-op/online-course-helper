/*
 * 站点适配器：超星学习通 / 泛雅
 *
 * 本平台的 DOM 逻辑目前分放在 src/quiz.js 与 src/video.js 里
 * （这两份已经过真实浏览器 E2E 验证：13 项断言全过）。
 * 这里先只做「域名归属」声明，供 main.js 分发。
 *
 * 等第三个平台接入、或者两个平台的公共流程再多一些时，再把
 * quiz/video 里剩下的 DOM 代码也搬进各自站点文件、统一成适配器接口。
 * 现在不搬是因为收益不足而回归风险实在（有 13 项 E2E 在盯着）。
 */
(function () {
  'use strict';
  if (!window.CXH || !window.CXH.registerSite) return;

  window.CXH.registerSite({
    id: 'chaoxing',
    label: '超星学习通',
    // 学习通的全部域名都是 *.chaoxing.com；顺带兼容 apex
    match(host) {
      return /(^|\.)chaoxing\.com$/i.test(host);
    },
    // 命中这些 URL 就认为本页有活可干。
    // ⚠ `ananas/modules` 是播放器所在的 iframe（/ananas/modules/video/index.html）。
    // 它的 <video> 是异步插进来的，光靠 probeSelectors 会在 document_idle 时判成"没活"，
    // 于是播放器帧直接退出、再也不重试 —— 这是「视频播放没反应」的关键一环。
    urlRe: /studentstudy|knowledge\/cards|\/mycourse\/|ananas\/modules|screen\/file|\/(work|exam)\/|selectWorkQuestionYiPiYue/i,
    // 兜底：页面上真出现了这些元素也算
    probeSelectors: ['video', '#coursetree', '.TiMu', '.questionLi', '.ans-attach-ct'],
    // 说明本平台的实现位置（诊断用）
    impl: { quiz: 'src/quiz.js', video: 'src/video.js', mainWorld: 'src/inject.js' },
  });
})();
