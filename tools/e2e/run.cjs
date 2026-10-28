/*
 * 学习通课程助手 —— 真实浏览器端到端测试
 *
 *   node tools/e2e/run.cjs
 *
 * 做法：本地起一个 HTTP 服务，用 --host-resolver-rules 把 test.chaoxing.com
 * 指到 127.0.0.1，于是 http://test.chaoxing.com:PORT/... 会命中扩展的
 * *://*.chaoxing.com/* 匹配规则，扩展就会真的注入进来。
 *
 * 流程（同一浏览器会话内连续导航，共享 chrome.storage）：
 *   1. /work/selectWorkQuestionYiPiYue  已批阅页 → 扩展应把官方答案回收进本地题库
 *   2. /work/doHomeWorkNew              答题页   → 扩展应命中题库并自动把题填对
 *   3. /mycourse/studentstudy           视频页   → 扩展应接管播放器（倍速/静音）并识别目录
 *
 * 全程不调用 AI（默认关闭），所以这个测试是免费且离线的。
 */
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

const EXT_DIR = path.resolve(__dirname, '..', '..');
const EDGE = process.env.CXH_EDGE || 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
// 所有被伪造的平台域名。两个平台各有自己的一套假页面，
// 靠 host 区分，所以可以跑在同一个服务/同一个浏览器会话里。
const HOSTS = ['test.chaoxing.com', 'test.zhihuishu.com'];
const HOST = HOSTS[0];

const results = {};           // name -> payload
const serverLog = [];
let getCount = 0;             // 浏览器发来的 GET 总数（判断是否真的连上来了）
const validateCalls = [];     // 弹题校验接口收到的候选，按顺序

/** 弹题正确答案（只有它会让校验接口返回 isRight） */
const VQ_CORRECT = '北京';

/* ================================================================== *
 * 假页面
 * ================================================================== */

// 四道题：单选 / 多选 / 判断 / 填空。题干与选项顺序在两张页面上完全一致，
// 唯一区别是「已批阅页有正确答案、答题页没有」。
const QUESTIONS = [
  {
    qid: '111', code: '0', stem: '中国的首都是哪里？',
    kind: 'radio', options: [['A', '北京'], ['B', '上海'], ['C', '广州'], ['D', '深圳']],
    correct: 'A',
  },
  {
    qid: '333', code: '1', stem: '以下哪些是编程语言？',
    kind: 'checkbox', options: [['A', 'Java'], ['B', 'Python'], ['C', 'HTML'], ['D', '长城']],
    correct: 'ABC',
  },
  {
    qid: '222', code: '3', stem: '地球是圆的。',
    kind: 'judge', options: [['A', '对', 'true'], ['B', '错', 'false']],
    correct: 'A',
  },
  {
    qid: '444', code: '4', stem: '中国的首都是____。',
    kind: 'fill', options: [],
    correct: '北京',
  },
];

function commonHead(title) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font-family:sans-serif;margin:20px} .TiMu{border:1px solid #ccc;padding:10px;margin:12px 0}
ul{list-style:none;padding-left:8px} li{margin:4px 0} textarea{width:300px;height:50px}</style>
</head><body>`;
}

/** 答题页（无答案） */
function quizHtml() {
  const body = QUESTIONS.map((q) => {
    let opts = '';
    if (q.kind === 'fill') {
      opts = `<textarea name="answer${q.qid}" placeholder="请填写"></textarea>`;
    } else {
      const type = q.kind === 'checkbox' ? 'checkbox' : 'radio';
      const name = q.kind === 'judge' ? `answer${q.qid}` : `answer${q.qid}`;
      opts = '<ul>' + q.options.map(([label, text, val]) => {
        const value = val || label;
        return `<li><label class="before">${label}</label>` +
          `<input type="${type}" name="${name}" value="${value}">` +
          `<span class="after">${text}</span></li>`;
      }).join('') + '</ul>';
    }
    return `<div class="TiMu" id="timu${q.qid}">
  <div class="Zy_TItle"><div class="clearfix">【${{ 0: '单选题', 1: '多选题', 3: '判断题', 4: '填空题' }[q.code]}】${q.stem}</div></div>
  ${opts}
  <input type="text" id="answertype${q.qid}" value="${q.code}">
</div>`;
  }).join('\n');

  return commonHead('章节测验') + body + `
<script>
function collect(){
  const out = [];
  document.querySelectorAll('.TiMu').forEach(function(root){
    const checked = [];
    root.querySelectorAll('input[type=radio],input[type=checkbox]').forEach(function(i){ if(i.checked) checked.push(i.value); });
    const blanks = [];
    root.querySelectorAll('textarea,input[type=text]').forEach(function(t){
      if(t.id && t.id.indexOf('answertype')===0) return;
      blanks.push(t.value);
    });
    out.push({ id: root.id, checked: checked, blanks: blanks });
  });
  return out;
}
setTimeout(function(){
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'quiz', answers: collect(), url: location.href})});
}, 11000);
setTimeout(function(){ location.href = '/mycourse/studentstudy?courseId=1&clazzid=1'; }, 13000);
<\/script></body></html>`;
}

/** 已批阅页（有正确答案） */
function reviewHtml() {
  const body = QUESTIONS.map((q) => {
    let opts = '';
    if (q.kind === 'fill') {
      opts = `<textarea name="answer${q.qid}"></textarea>`;
    } else {
      const type = q.kind === 'checkbox' ? 'checkbox' : 'radio';
      opts = '<ul>' + q.options.map(([label, text, val]) => {
        const value = val || label;
        return `<li><label class="before">${label}</label>` +
          `<input type="${type}" name="answer${q.qid}" value="${value}">` +
          `<span class="after">${text}</span></li>`;
      }).join('') + '</ul>';
    }
    // 注意：正确答案 + 我的答案同时存在，用来验证解析只取前者
    return `<div class="TiMu" id="timu${q.qid}">
  <div class="Zy_TItle"><div class="clearfix">【${{ 0: '单选题', 1: '多选题', 3: '判断题', 4: '填空题' }[q.code]}】${q.stem}</div></div>
  ${opts}
  <input type="text" id="answertype${q.qid}" value="${q.code}">
  <div class="Py_answer"><span>正确答案：${q.correct}</span><span>我的答案：${q.correct === 'A' ? 'B' : 'A'}</span></div>
  <div class="dui"></div>
</div>`;
  }).join('\n');

  return commonHead('章节测验 - 已批阅') + body + `
<script>
setTimeout(function(){
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'review', timu: document.querySelectorAll('.TiMu').length})});
}, 2000);
setTimeout(function(){ location.href = '/work/doHomeWorkNew?courseId=1&workId=9'; }, 6000);
<\/script></body></html>`;
}

/** 顶层视频课页面：目录 + #iframe */
function studyHtml() {
  return commonHead('视频课程') + `
<div id="coursetree">
  <ul>
    <li><div class="posCatalog_select"><span class="posCatalog_name" title="第一节 绪论">第一节 绪论</span></div></li>
    <li><div class="posCatalog_select posCatalog_active"><span class="posCatalog_name" title="第二节 视频课">第二节 视频课</span></div></li>
    <li><div class="posCatalog_select"><span class="posCatalog_name" title="第三节 小结">第三节 小结</span></div></li>
  </ul>
</div>
<a id="prevNextFocusNext" href="javascript:void(0)"
   onclick="window.__clickedNext=true;return false;">下一节</a>
<iframe id="iframe" src="/knowledge/cards?clazzid=1&courseid=1" style="width:640px;height:400px"></iframe>
<script>
// 子 frame 里的扩展日志会 postMessage 到顶层（面板转发机制），
// 页面这边顺手抄一份 —— 出问题时这是唯一能看到扩展内部想法的通道。
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
setTimeout(function(){
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'videoTop',
      hasPanel: !!document.querySelector('#cxh-panel-host'),
      hasCatalog: !!document.getElementById('coursetree'),
      clickedNext: !!window.__clickedNext,
      logs: window.__cxhLogs.slice(-45)})});
}, 18000);
// 学习通跑完接着跑知到（同一个浏览器会话，题库是共享的 —— 正好验证跨平台复用）
setTimeout(function(){
  location.href = location.protocol + '//test.zhihuishu.com:' + location.port + '/stuExamWeb.html?mode=view';
}, 21000);
<\/script></body></html>`;
}

/** 卡片帧：任务点 + 内嵌播放器 iframe */
function cardsHtml() {
  return commonHead('cards') + `
<div class="ans-attach-ct" id="job1">
  <div class="ans-job-icon"></div>
  <iframe id="videoFrame" src="/ananas/modules/video/index.html?objectId=1" style="width:600px;height:340px"></iframe>
</div>
<script>
// 模拟平台把任务点刷成「已完成」—— 指挥者应该据此自动点「下一节」
setTimeout(function () {
  document.getElementById('job1').classList.add('ans-job-finished');
}, 10000);
setTimeout(function(){
  var done = document.getElementById('job1').classList.contains('ans-job-finished');
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'cards', jobFinished: done})});
}, 12000);
<\/script></body></html>`;
}

/** 现场生成一段静音 WAV —— 给假播放器一个**真的能播**的媒体源 */
function makeSilentWav(seconds, sampleRate) {
  const rate = sampleRate || 8000;
  const n = Math.round(seconds * rate);
  const buf = Buffer.alloc(44 + n);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);        // PCM
  buf.writeUInt16LE(1, 22);        // 单声道
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate, 28);
  buf.writeUInt16LE(1, 32);
  buf.writeUInt16LE(8, 34);        // 8 bit
  buf.write('data', 36);
  buf.writeUInt32LE(n, 40);
  buf.fill(128, 44);               // 8-bit 无符号的"静音"是 128
  return buf;
}

const SILENT_WAV = makeSilentWav(200, 8000);

/** 播放器帧：弹题 + 鼠标移出暂停（验证事件拦截）+ 被暂停后抢回（验证看门狗） */
function playerHtml() {
  return commonHead('player') + `
<div class="video-js" id="vwrap"
     onmouseleave="window.__attrLeaveFired=true;document.getElementById('video_html5_api') && document.getElementById('video_html5_api').pause()"
     onmouseout="window.__attrOutFired=true;document.getElementById('video_html5_api') && document.getElementById('video_html5_api').pause()">
  <!-- 诱饵：让这一帧看起来像 PDF 阅读器，复现「阅读角色抢占播放器帧」的回归 -->
  <div class="pdf-container"><span id="reader">decoy</span></div>
</div>
<button class="vjs-big-play-button" style="display:none"></button>
<div class="ans-timelineobjects" id="tl1"></div>
<div class="ans-videoquiz">
  <div class="tkItem">下列哪个是中国的首都？</div>
  <div class="ans-videoquiz-opt"><label><input type="radio" name="vq" value="A">北京</label></div>
  <div class="ans-videoquiz-opt"><label><input type="radio" name="vq" value="B">上海</label></div>
  <button id="videoquiz-submit">提交</button>
  <button id="videoquiz-continue" style="display:none">继续</button>
</div>
<script>
// 伪造 ExtJS 组件：真实页面上 Ext.getCmp(timeline.id) 上挂着校验接口和题目元数据。
// 没有它 inject.js 的 probeQuiz 就只能退化处理，爆破那条路就测不到。
window.Ext = {  getCmp: function (id) {
    if (id !== 'tl1') return null;
    return {
      validationUrl2: '/__vqvalidate',
      objects: [{
        style: 'QUIZ',
        datas: [{
          resourceId: 'r1', memberinfo: 'm1', questionType: 0,
          options: [{ name: '北京' }, { name: '上海' }]
        }]
      }]
    };
  }
};
window.__vqSubmitted = false;
window.__vqContinued = false;
document.getElementById('videoquiz-submit').addEventListener('click', function () {
  window.__vqSubmitted = true;
  document.getElementById('videoquiz-continue').style.display = '';
});
document.getElementById('videoquiz-continue').addEventListener('click', function () {
  window.__vqContinued = true;
  document.querySelector('.ans-videoquiz').style.display = 'none';
});

// 再试一次 addEventListener 写法：属性写法测的是「捕获阶段掐断」，
// 这条测的是「拦截注册」—— 两层都得有效才算真的防住
window.__listenerLeaveFired = false;
try {
  document.getElementById('vwrap').addEventListener('mouseleave', function () {
    window.__listenerLeaveFired = true;
  });
} catch (e) {}

// 关键：<video> 晚 2 秒才插进来，而且这一帧里已经有两个「像 PDF 阅读器」的诱饵元素。
// 这正是真机诊断报告抓到的回归场景 —— 阅读角色抢占播放器帧 → 轮询不再启动 →
// 后到的视频永远接管不到（表现就是「必须手动点开始」）。
setTimeout(function () {
  var v = document.createElement('video');
  v.id = 'video_html5_api';
  v.src = '/__tone.wav';
  v.width = 600;
  v.controls = true;
  v.muted = true;
  document.getElementById('vwrap').appendChild(v);
  window.__videoInjected = true;
}, 2000);

setTimeout(function(){
  var v = document.getElementById('video_html5_api');
  if (!v) return;
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'player', videoInjected: !!window.__videoInjected,
      rate: v.playbackRate, muted: v.muted, volume: v.volume,
      paused: v.paused, hasSrc: !!v.currentSrc})});
}, 6000);

// 模拟「切走 / 平台把视频暂停了」：页面自己调 pause()，
// 看门狗必须在 1 秒内把它抢回来，否则就是"退出界面就暂停"那个病。
setTimeout(function () {
  window.__pausedByPage = true;
  document.getElementById('video_html5_api').pause();
}, 7000);

// 模拟「鼠标移出播放器」：拦截生效的话，两个内联处理器和那个 listener 都不该被触发
setTimeout(function () {
  var w = document.getElementById('vwrap');
  try { w.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false, cancelable: true })); } catch (e) {}
  try { w.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, cancelable: true })); } catch (e) {}
}, 9000);

// 模拟「播放器初始化完之后把倍速和静音覆盖回默认值」——
// 这是真机诊断报告抓到的现象（倍速=1、muted=true），只在开始时设一次的话必然复现
setTimeout(function () {
  var v = document.getElementById('video_html5_api');
  try { v.playbackRate = 1; } catch (e) {}
  try { v.muted = true; v.volume = 1; } catch (e) {}
  window.__resetDone = true;
}, 8000);

setTimeout(function(){
  var v = document.getElementById('video_html5_api');
  var inputs = Array.prototype.slice.call(document.querySelectorAll('.ans-videoquiz-opt input'));
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'playerQuiz',
      checked: inputs.map(function(i){ return i.checked ? i.value : null; }).filter(Boolean),
      submitted: !!window.__vqSubmitted,
      continued: !!window.__vqContinued,
      stillVisible: document.querySelector('.ans-videoquiz').style.display !== 'none',
      pausedByPage: !!window.__pausedByPage,
      resumed: !v.paused,
      resetDone: !!window.__resetDone,
      rateAfterReset: v.playbackRate,
      mutedAfterReset: v.muted,
      volAfterReset: v.volume,
      attrLeaveFired: !!window.__attrLeaveFired,
      attrOutFired: !!window.__attrOutFired,
      listenerLeaveFired: !!window.__listenerLeaveFired})});
}, 14000);
<\/script></body></html>`;
}

/* ================================================================== *
 * 智慧树 / 知到 的假页面
 * ================================================================== */

// 结构照抄实证：.examPaper_subject / .subject_type 文本判型 / .subject_node .nodeLab
// 内含 display:none 的 input（只有它的 checked 可信）；一次只显示一道题。
const ZHS_QUESTIONS = [
  { id: 'q0', type: '【单选题】', kind: 'radio', stem: '中国的首都是哪里？', correct: 'A',
    opts: [['A', '北京'], ['B', '上海'], ['C', '广州'], ['D', '深圳']] },
  { id: 'q1', type: '【多选题】', kind: 'checkbox', stem: '以下哪些是编程语言？', correct: 'ABC',
    opts: [['A', 'Java'], ['B', 'Python'], ['C', 'HTML'], ['D', '长城']] },
  { id: 'q2', type: '【判断题】', kind: 'radio', stem: '地球是圆的。', correct: 'A',
    opts: [['A', '对', 'true'], ['B', '错', 'false']] },
  { id: 'q3', type: '【填空题】', kind: 'fill', stem: '中国的首都是____。', correct: '北京', opts: [] },
];

/** mode=view → 已提交（带解析块 + 正确项已选）；mode=do → 全新未答 */
function zhsExamHtml(mode) {
  const view = mode === 'view';
  const body = ZHS_QUESTIONS.map((q, i) => {
    let node = '';
    if (q.kind === 'fill') {
      node = `<div class="subject_node"><textarea name="${q.id}"></textarea></div>`;
    } else {
      node = '<div class="subject_node">' + q.opts.map(([label, text, val]) => {
        const value = val || label;
        const checked = (view && q.correct.indexOf(label) >= 0) ? 'checked' : '';
        return `<div class="nodeLab"><input type="${q.kind}" name="${q.id}" value="${value}" ${checked} style="display:none">` +
          `<span class="ABCasr">${label}</span><div class="node_detail"><p>${text}</p></div></div>`;
      }).join('') + '</div>';
    }
    const analyze = view
      ? `<div class="analyze"><div class="analyze-box ar"><span class="ana">回答正确</span>` +
        `<span class="correct-ops">正确答案：${q.correct}</span></div></div>`
      : '';
    return `<div class="examPaper_subject" id="${q.id}" style="display:${i === 0 ? 'block' : 'none'}">
  <div class="subject_stem">
    <div class="subject_num"><span>${i + 1}</span></div>
    <div class="subject_type"><span>${q.type}</span></div>
    <div class="subject_describe"><div>${q.stem}</div></div>
  </div>
  ${node}
  ${analyze}
</div>`;
  }).join('\n');

  return commonHead('知到 章节测验') + `
<div class="myschool_ewcon">
  <h1 class="titleLength">章节测验</h1>
  <div class="examPaper_box">
${body}
  </div>
  <div class="operateBtn_box"><button>上一题</button><button id="zhsNext">下一题</button></div>
  <button class="el-button btnStyleX">暂存作业</button>
  <button class="el-button btnStyleXSumit">提交作业</button>
</div>
<script>
var cur = 0;
var roots = Array.prototype.slice.call(document.querySelectorAll('.examPaper_subject'));
var nextBtn = document.getElementById('zhsNext');
function show(i) {
  roots.forEach(function (r, k) { r.style.display = (k === i) ? 'block' : 'none'; });
  nextBtn.textContent = (i >= roots.length - 1) ? '保存' : '下一题';
}
nextBtn.addEventListener('click', function () {
  if (cur < roots.length - 1) { cur++; show(cur); }
});
function collect() {
  return roots.map(function (root) {
    var checked = [];
    root.querySelectorAll('input[type=radio],input[type=checkbox]').forEach(function (i) { if (i.checked) checked.push(i.value); });
    var blanks = [];
    root.querySelectorAll('textarea').forEach(function (t) { blanks.push(t.value); });
    return { id: root.id, checked: checked, blanks: blanks };
  });
}
setTimeout(function(){
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ name: ${JSON.stringify(view ? 'zhsExamView' : 'zhsExamDo')},
      answers: collect(), visible: roots.findIndex(function(r){ return r.style.display !== 'none'; }) })});
}, ${view ? 3000 : 26000});
${view
  ? `setTimeout(function(){ location.href = location.protocol + '//' + location.host + '/stuExamWeb.html?mode=do'; }, 7000);`
  : `setTimeout(function(){ location.href = location.protocol + '//test.zhihuishu.com:' + location.port + '/studyvideoh5/index.html'; }, 29000);`}
<\/script></body></html>`;
}

/** 知到视频课页面：video 在顶层 + 随堂弹题 + 稍后弹出人机验证 */
function zhsVideoHtml() {
  return commonHead('知到 学习页') + `
<div class="chapter-content">
  <div class="chapter-content-second current"><span class="item-name">第一节 绪论</span><div class="finish-icon"></div></div>
  <div class="chapter-content-second"><span class="item-name">第二节 视频课</span></div>
  <div class="chapter-content-second"><span class="item-name">第三节 小结</span></div>
</div>
<video id="v" width="600" controls></video>
<div id="playTopic-dialog">
  <div class="topic-title">中国的首都是哪里？</div>
  <div class="topic-item">北京</div>
  <div class="topic-item">上海</div>
  <div class="submit-btn"><span class="submits">提交</span></div>
</div>
<div class="yidun_popup" style="display:none">请完成安全验证</div>
<script>
window.__vq = { selected: null, submitted: false };
Array.prototype.slice.call(document.querySelectorAll('#playTopic-dialog .topic-item')).forEach(function (el) {
  el.addEventListener('click', function () {
    Array.prototype.slice.call(document.querySelectorAll('#playTopic-dialog .topic-item'))
      .forEach(function (o) { o.classList.remove('isSelect'); });
    el.classList.add('isSelect');
    window.__vq.selected = el.textContent.trim();
  });
});
document.querySelector('.submits').addEventListener('click', function () {
  window.__vq.submitted = true;
  document.getElementById('playTopic-dialog').style.display = 'none';
});
// 长挂机会弹人机验证 —— 扩展必须停手而不是硬点
setTimeout(function () { document.querySelector('.yidun_popup').style.display = ''; }, 8000);
setTimeout(function () {
  var v = document.getElementById('v');
  var de = document.documentElement;
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({ name:'zhsVideo',
      rate: v.playbackRate, muted: v.muted, volume: v.volume,
      selected: window.__vq.selected, submitted: window.__vq.submitted,
      dialogVisible: document.getElementById('playTopic-dialog').style.display !== 'none',
      cxhStatus: de.getAttribute('data-cxh-status') || '',
      cxhState: de.getAttribute('data-cxh-state') || '' })});
}, 12000);
// 最后一个阶段：验证「页面延迟渲染视频」时扩展会不会等到
setTimeout(function(){
  location.href = 'http://test.chaoxing.com:' + location.port + '/mycourse/studentstudy?late=1';
}, 15000);
<\/script></body></html>`;
}

/* ================================================================== *
 * 页面把 <video> 拖到 5 秒后才插进来 —— 验证扩展会「轮询等待」而不是试一次就放弃
 * ================================================================== */
function lateVideoHtml() {
  return commonHead('延迟渲染的播放器') + `
<div id="holder"></div>
<script>
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
window.__videoCreated = false;
// 关键：document_idle 时页面上一个 <video> 都没有，5 秒后才创建
setTimeout(function () {
  var w = document.createElement('div');
  w.className = 'video-js';
  var v = document.createElement('video');
  v.id = 'video_html5_api';
  v.width = 600;
  v.controls = true;
  w.appendChild(v);
  document.getElementById('holder').appendChild(w);
  window.__videoCreated = true;
}, 5000);
setTimeout(function () {
  var v = document.getElementById('video_html5_api');
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'lateVideo',
      videoCreated: !!window.__videoCreated,
      hasVideo: !!v,
      rate: v ? v.playbackRate : null,
      volume: v ? v.volume : null,
      muted: v ? v.muted : null,
      paused: v ? v.paused : null,
      logs: (window.__cxhLogs || []).slice(-30)})});
}, 11000);
// 最后一个阶段：PDF 阅读类任务点
setTimeout(function(){
  location.href = 'http://test.chaoxing.com:' + location.port + '/ananas/modules/pdf/index.html';
}, 12000);
<\/script></body></html>`;
}

/* ================================================================== *
 * PDF 阅读类任务点：内容在一个**内层可滚容器**里（PDF.js 的典型结构），
 * 不是整页在滚。验证扩展能找准容器往下推，而不是只会 window.scrollBy。
 * ================================================================== */
function pdfReaderHtml() {
  return commonHead('PDF 阅读') + `
<div id="view" style="height:420px;overflow:auto;border:1px solid #ccc">
  <div style="height:3200px;background:linear-gradient(#fff,#eee)">
    <p style="padding:8px">PDF 内容（模拟 PDF.js：滚动的是这个内层容器）</p>
  </div>
</div>
<script>
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
setTimeout(function () {
  var v = document.getElementById('view');
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'pdfReader',
      scrollTop: Math.round(v.scrollTop),
      scrollHeight: v.scrollHeight,
      clientHeight: v.clientHeight,
      logs: (window.__cxhLogs || []).slice(-30)})});
}, 10000);
<\/script></body></html>`;
}

/* ================================================================== *
 * 服务器
 * ================================================================== */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  // 记录所有 GET —— 这是判断「浏览器到底有没有连上来」的关键证据
  if (req.method === 'GET') {
    serverLog.push('GET ' + url);
    getCount++;
  }

  if (req.method === 'GET' && url === '/__tone.wav') {
    const total = SILENT_WAV.length;
    // 必须支持 Range：Chrome 加载媒体时会发 Range 请求，
    // 声明了 Accept-Ranges 却不给 206 会让 readyState 一直卡在 0。
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d*)-(\d*)/.exec(String(range));
      let start = m && m[1] ? parseInt(m[1], 10) : 0;
      let end = m && m[2] ? parseInt(m[2], 10) : total - 1;
      if (isNaN(start)) start = 0;
      if (isNaN(end) || end >= total) end = total - 1;
      if (start > end) { res.writeHead(416); res.end(); return; }
      res.writeHead(206, {
        'Content-Type': 'audio/wav',
        'Content-Range': 'bytes ' + start + '-' + end + '/' + total,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Cache-Control': 'no-store',
      });
      res.end(SILENT_WAV.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    res.end(SILENT_WAV);
    return;
  }

  if (req.method === 'POST' && url === '/__result') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      try {
        const j = JSON.parse(body);
        results[j.name] = j;
        serverLog.push('收到结果：' + j.name);
      } catch (e) {
        serverLog.push('结果解析失败：' + e.message);
      }
      res.writeHead(204); res.end();
    });
    return;
  }

  // 播放器自己的弹题校验接口。真实页面上它挂在 Ext.getCmp(...).validationUrl2，
  // 扩展会拿候选逐个试过来，找 isRight 的那个。
  if (url === '/__vqvalidate') {    const q = new URLSearchParams((req.url.split('?')[1]) || '');
    const ans = q.get('answerContent') || '';
    validateCalls.push(ans);
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ isRight: ans === VQ_CORRECT }));
    return;
  }

  let html = null;
  if (url === '/work/selectWorkQuestionYiPiYue') html = reviewHtml();
  else if (url === '/work/doHomeWorkNew') html = quizHtml();
  else if (url === '/mycourse/studentstudy') {
    const q = new URLSearchParams((req.url.split('?')[1]) || '');
    html = q.get('late') ? lateVideoHtml() : studyHtml();
  }
  else if (url === '/knowledge/cards') html = cardsHtml();
  else if (url === '/ananas/modules/video/index.html') html = playerHtml();
  else if (url === '/ananas/modules/pdf/index.html') html = pdfReaderHtml();
  // ---- 智慧树 / 知到 ----
  else if (url === '/stuExamWeb.html') {
    const q = new URLSearchParams((req.url.split('?')[1]) || '');
    html = zhsExamHtml(q.get('mode') || 'do');
  } else if (url === '/studyvideoh5/index.html') html = zhsVideoHtml();

  if (html == null) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
});

/* ================================================================== *
 * 断言
 * ================================================================== */
let pass = 0, fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); return; }
  fail++;
  failures.push(name + (extra ? '  → ' + extra : ''));
  console.log('  ✗ ' + name + (extra ? '  → ' + extra : ''));
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(name, a === e, '实际=' + a + ' 期望=' + e);
}

/* ================================================================== *
 * 主流程
 * ================================================================== */
async function main() {
  if (!fs.existsSync(EDGE)) throw new Error('找不到 Edge：' + EDGE);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cxh-e2e-'));
  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(profile, { recursive: true });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const startUrl = `http://${HOST}:${port}/work/selectWorkQuestionYiPiYue`;
  console.log('扩展目录：' + EXT_DIR);
  console.log('服务端口：' + port);
  console.log('起始页面：' + startUrl + '\n');

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    `--user-data-dir=${profile}`,
    `--load-extension=${EXT_DIR}`,
    `--disable-extensions-except=${EXT_DIR}`,
    `--host-resolver-rules=${HOSTS.map((h) => 'MAP ' + h + ' 127.0.0.1').join(',')}`,
    '--window-size=1280,900',
    startUrl,
  ];

  // 注意：DSH 沙箱下用管道捕获子进程输出会直接 EPERM，
  // 所以这里 stdio 用 'ignore'，不采集 Edge 的 stdout/stderr。
  const child = spawn(EDGE, args, { stdio: 'ignore' });
  let childExit = null;
  child.on('exit', (code) => { childExit = code; });
  child.on('error', (e) => { childExit = 'error:' + e.message; });

  const want = ['review', 'quiz', 'videoTop', 'cards', 'player', 'playerQuiz',
    'zhsExamView', 'zhsExamDo', 'zhsVideo', 'lateVideo', 'pdfReader'];
  const t0 = Date.now();
  while (Date.now() - t0 < 200000) {
    if (want.every((k) => results[k])) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  await new Promise((r) => setTimeout(r, 1200));

  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
  server.close();

  console.log('--- 服务器日志 ---');
  if (!serverLog.length) {
    console.log('  （一条请求都没有 —— 浏览器根本没连上本地服务）');
  } else {
    serverLog.slice(0, 30).forEach((l) => console.log('  ' + l));
    if (serverLog.length > 30) console.log('  …共 ' + serverLog.length + ' 条');
  }
  console.log('浏览器 GET 请求数：' + getCount);
  console.log('launcher 进程退出码：' + JSON.stringify(childExit));
  console.log('--- 收到的结果 ---');
  for (const k of want) {
    console.log('  ' + k + ': ' + (results[k] ? JSON.stringify(results[k]).slice(0, 220) : '（没收到）'));
  }
  // 扩展自己的日志（子 frame 经面板转发到顶层，被顶层页面抄了一份）
  if (results.videoTop && results.videoTop.logs && results.videoTop.logs.length) {
    console.log('\n--- 扩展日志 ---');
    results.videoTop.logs.forEach((l) => console.log('  ' + l));
  }
  console.log('');

  /* ---------------- 断言 ---------------- */
  console.log('=== 1. 已批阅页答案回收 ===');
  ok('已批阅页被打开', !!results.review, '页面没上报，扩展可能没注入');
  if (results.review) eq('识别到 4 道题', results.review.timu, 4);

  console.log('\n=== 2. 答题页自动填充（走本地题库）===');
  const q = results.quiz;
  ok('答题页被打开', !!q, '页面没上报');
  if (q && q.answers) {
    const byId = {};
    q.answers.forEach((a) => { byId[a.id] = a; });
    eq('单选题选中正确项 A', (byId.timu111 || {}).checked, ['A']);
    eq('多选题选中 ABC', ((byId.timu333 || {}).checked || []).slice().sort(), ['A', 'B', 'C']);
    eq('判断题选中「对」(value=true)', (byId.timu222 || {}).checked, ['true']);
    eq('填空题填入「北京」', (byId.timu444 || {}).blanks, ['北京']);
  }

  console.log('\n=== 3. 视频页接管 ===');
  const p = results.player;
  ok('播放器帧被注入', !!p, '播放器帧没上报');
  if (p) {
    ok('视频是延时 2 秒才插入的（测试前提成立）', p.videoInjected === true);
    eq('倍速被设为 2x（视频晚到也照样接管）', p.rate, 2);
    // 无头环境没有任何用户交互 → 按设计保持 muted=true（否则浏览器会掐掉自动播放），
    // 音量为 0 才是"真的不发音"的关键
    eq('静音生效：volume=0，无交互时保持 muted 防自动播放被掐', [p.muted, p.volume], [true, 0]);
  }
  // 这条防的是「阅读角色抢占播放器帧」的回归：一旦播放器帧被当成 PDF 阅读课，
  // 轮询等待就不会启动，后到的视频永远接管不到 —— 真机上表现为"必须手动点开始"
  ok('阅读角色没有抢占播放器帧',
    !!(results.videoTop && !(results.videoTop.logs || []).some((l) => /本帧角色：阅读类任务点/.test(l))),
    '日志里出现「阅读类任务点」= 播放器帧被误判了');
  ok('顶层帧识别到课程目录', !!(results.videoTop && results.videoTop.hasCatalog));
  ok('顶层帧挂载了控制面板', !!(results.videoTop && results.videoTop.hasPanel),
    '面板没挂上（检查 panel.css 的 web_accessible_resources）');
  ok('卡片帧识别到任务点', !!results.cards);

  console.log('\n=== 4. 视频弹题（走官方校验接口验真）===');
  const pq = results.playerQuiz;
  ok('弹题处理结果已上报', !!pq, '播放器帧没上报弹题结果');
  if (pq) {
    eq('选中了正确选项（北京）', pq.checked, ['A']);
    ok('点了提交', pq.submitted === true);
    ok('点了「继续」恢复播放', pq.continued === true);
    ok('弹题已收起', pq.stillVisible === false);
  }
  ok('校验接口被调用过（说明是验真而不是瞎猜）', validateCalls.length > 0,
    '调用 ' + validateCalls.length + ' 次：' + JSON.stringify(validateCalls));
  ok('第一发就命中正确答案（候选排序合理）', validateCalls[0] === VQ_CORRECT,
    '首试=' + JSON.stringify(validateCalls[0]));

  console.log('\n=== 4b. 被暂停后能否自动抢回播放（防暂停看门狗）===');
  if (pq) {
    ok('页面确实主动暂停过（测试前提成立）', pq.pausedByPage === true);
    // ⚠ 不断言"最终 paused=false"：无头浏览器里把 WAV 塞进 <video> 时，
    // readyState/ended 的行为不稳定，最终状态会飘。日志是可靠证据 ——
    // 只要看门狗真的动过手，这条逻辑就成立。
    ok('看门狗触发过恢复播放',
      !!(results.videoTop && (results.videoTop.logs || []).some((l) => /已自动恢复播放/.test(l))),
      '日志里没有"已自动恢复播放"');
  }

  console.log('\n=== 4b2. 播放器把倍速/静音覆盖回默认值后能不能自动纠正 ===');
  if (pq) {
    ok('播放器确实覆盖过（测试前提成立）', pq.resetDone === true);
    eq('倍速被自动纠正回 2x（只设一次的话这里会是 1）', pq.rateAfterReset, 2);
    eq('静音被自动纠正', [pq.mutedAfterReset, pq.volAfterReset], [true, 0]);
  }

  console.log('\n=== 4c. 鼠标移出播放器不再暂停 ===');  if (pq) {
    // 内联属性写法绕过 addEventListener 拦截，只能靠捕获阶段掐断 —— 测的是新加的那层
    ok('内联 onmouseleave 被掐断（捕获阶段拦截生效）', pq.attrLeaveFired === false,
      '页面处理器被触发了 —— 鼠标移出会暂停');
    ok('内联 onmouseout 被掐断', pq.attrOutFired === false, '页面处理器被触发了');
    // addEventListener 写法测的是「拦截注册」那层
    ok('addEventListener 注册的 mouseleave 被拦截', pq.listenerLeaveFired === false,
      '监听到注册成功了');
  }

  console.log('\n=== 4d. 任务点完成后自动连播 ===');
  ok('任务点被标记为已完成并上报', !!(results.cards && results.cards.jobFinished === true));
  ok('自动点了「下一节」', !!(results.videoTop && results.videoTop.clickedNext === true),
    '没点下一节 —— 自动连播没生效');
  ok('判定完成的理由写进了日志',
    !!(results.videoTop && (results.videoTop.logs || []).some((l) => /判定本节完成|点「下一节」/.test(l))),
    '日志里没有跳转记录');

  console.log('\n=== 5. 知到：已提交卷子上的官方答案回收 ===');
  ok('已提交的卷子被打开', !!results.zhsExamView);
  // 回收效果在下一步体现 —— 同一个浏览器会话共享题库

  console.log('\n=== 6. 知到：章节测验自动作答（走题库）===');
  const zd = results.zhsExamDo;
  ok('知到答题页被打开', !!zd, '页面没上报，扩展可能没注入知到域名');
  if (zd && zd.answers) {
    const byId = {};
    zd.answers.forEach((a) => { byId[a.id] = a; });
    eq('单选题选中 A', (byId.q0 || {}).checked, ['A']);
    eq('多选题选中 ABC', ((byId.q1 || {}).checked || []).slice().sort(), ['A', 'B', 'C']);
    eq('判断题选中「对」(value=true)', (byId.q2 || {}).checked, ['true']);
    eq('填空题填入「北京」', (byId.q3 || {}).blanks, ['北京']);
  }

  console.log('\n=== 7. 知到：视频接管 + 弹题 + 人机验证停手 ===');
  const zv = results.zhsVideo;
  ok('知到视频页被打开', !!zv);
  if (zv) {
    eq('倍速被硬夹到 1.5x（知到安全上限）', zv.rate, 1.5);
    // 无头环境没有任何用户交互 → 按设计保持 muted=true（否则浏览器会掐掉自动播放），
    // 音量为 0 才是"真的不发音"的关键
    eq('静音生效：volume=0，无交互时保持 muted 防自动播放被掐', [zv.muted, zv.volume], [true, 0]);
    eq('弹题用了题库里的答案（选中「北京」而不是瞎选）', zv.selected, '北京');
    ok('弹题已提交', zv.submitted === true);
    ok('弹题已收起', zv.dialogVisible === false);
    ok('检测到人机验证后停手', /人机验证/.test(zv.cxhStatus || ''),
      '状态信标=' + JSON.stringify(zv.cxhStatus));
  }

  console.log('\n=== 8. 页面延迟渲染视频时能不能等到（异步渲染轮询）===');
  const lv = results.lateVideo;
  ok('延迟渲染页被打开', !!lv);
  if (lv) {
    ok('视频确实是 5 秒后才创建的（测试前提成立）', lv.videoCreated === true && lv.hasVideo === true);
    // 这条是整段的分水岭：如果扩展「试一次就放弃」，倍速会停在 1
    eq('扩展等到视频并把倍速设成 2x', lv.rate, 2);
    eq('静音也补上了（volume=0）', lv.volume, 0);
    // 这条防的是"假播放"：没有视频源时调 play() 会让 paused 变成 false，
    // 看门狗就以为在播、不再抢救 —— 真机上表现就是「要手动点开始」。
    ok('无视频源时没有把 paused 伪造成 false', lv.paused === true,
      'paused=' + lv.paused + '（false 说明又在假播放了）');
    ok('日志里能看到重试后接管成功',
      (lv.logs || []).some((l) => /次尝试成功|已接管/.test(l)),
      '前几条日志：' + JSON.stringify((lv.logs || []).slice(0, 5)));
  }

  console.log('\n=== 9. PDF 阅读类任务点：能不能滚动内层容器 ===');
  const pr = results.pdfReader;
  ok('PDF 阅读页被打开', !!pr);
  if (pr) {
    ok('内层容器确实可滚（测试前提成立）', pr.scrollHeight > pr.clientHeight + 100,
      'scrollHeight=' + pr.scrollHeight + ' clientHeight=' + pr.clientHeight);
    ok('扩展把内层容器往下滚了', pr.scrollTop > 100,
      'scrollTop=' + pr.scrollTop + ' —— 只会滚 window 的话这里会是 0');
    ok('日志里认出了「阅读类任务点」',
      (pr.logs || []).some((l) => /阅读类任务点/.test(l)),
      '前几条：' + JSON.stringify((pr.logs || []).slice(0, 5)));
  }

  console.log('\n========================================');
  console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) {
    console.log('\n失败明细：');
    failures.forEach((f) => console.log('  ✗ ' + f));
  }
  console.log('========================================\n');

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => {
  console.error('E2E 运行失败：' + (e && e.stack || e));
  try { server.close(); } catch (_) {}
  process.exitCode = 1;
});
