/*
 * 站点适配器：智慧树 / 知到
 *
 * 与学习通的关系：除了「都是网课平台」以外没有任何共用结构 ——
 * 不同域名、不同播放器、不同题目 DOM、不同提交流程。所以实现放在
 * src/zhs/ 下独立一份，只共用 engine.js（取答案）与 common.js（配置/日志/面板）。
 *
 * 域名与路径清单来自 OCS.js zhs.ts 的 matches 原文 + Autovisor 实测，
 * 不是猜的。注意 onlineweb.zhihuishu.com/onlinestuh5 只是「学习首页」提示页，
 * 不是视频页。
 */
(function () {
  'use strict';
  if (!window.CXH || !window.CXH.registerSite) return;

  window.CXH.registerSite({
    id: 'zhihuishu',
    label: '智慧树·知到',
    match(host) {
      return /(^|\.)zhihuishu\.com$/i.test(host);
    },
    // 视频学习页（共享课 / 新共享课 / 融合课 / 新智慧 / AI 课）
    urlRe: new RegExp([
      'studyvideoh5', 'studyplush5', 'fusioncourseh5', 'studywisdomh5',
      'wisdom-mooc', 'smartcoursestudent', 'ai-smart-course-student',
      'aidedteaching/sourceLearning',
      // 作业 / 考试
      'stuExamWeb\\.html', 'atHomeworkExam',
    ].join('|'), 'i'),
    probeSelectors: ['video', '.examPaper_subject', '.subject_node', '#playTopic-dialog'],
    impl: { quiz: 'src/zhs/quiz.js', video: 'src/zhs/video.js' },
  });
})();
