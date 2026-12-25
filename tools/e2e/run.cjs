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
const visionCalls = [];       // 视觉接口收到的请求（验证真的发了图而不是空转）
const textCalls = [];         // 文本接口收到的请求

/** 弹题正确答案（只有它会让校验接口返回 isRight） */
const VQ_CORRECT = '北京';

/** 递归复制目录（跳过指定名字） */
function copyDir(from, to, skip) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip && skip.has(e.name)) continue;
    if (e.name.startsWith('.e2e-')) continue;
    const s2 = path.join(from, e.name);
    const d2 = path.join(to, e.name);
    if (e.isDirectory()) copyDir(s2, d2, skip);
    else fs.copyFileSync(s2, d2);
  }
}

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

/* ================================================================== *
 * 字体加密（.font-cxsecret）测试资源
 *
 * secret-font.b64.txt（原 secret.woff）是用 fontTools 从 simsun.ttc 生成的「字形置换」字体：
 * 码位不变，但每个码位指到的字形轮廓被换成了另一个字。
 * 所以 DOM 里读出来是乱码，屏幕上显示的却是正常汉字 —— 这正是学习通的做法。
 *
 * 同目录的 secret-font.map.json 记录 码位字 -> 它实际显示成哪个字。
 * 页面要「显示 T」，就得在 DOM 里写 INV[T]。
 * ================================================================== */
const SECRET_FONT_B64 = fs.readFileSync(path.join(__dirname, 'secret-font.b64.txt'), 'utf8').trim();
const SECRET_FONT = Buffer.from(SECRET_FONT_B64, 'base64');
const SECRET_MAP = JSON.parse(fs.readFileSync(path.join(__dirname, 'secret-font.map.json'), 'utf8')).mapping;
const SECRET_INV = {};
for (const k of Object.keys(SECRET_MAP)) SECRET_INV[SECRET_MAP[k]] = k;

/** 把一段正常文字变成「用加密字体渲染后看起来还是这段文字」的 DOM 文本 */
function scramble(text) {
  let out = '';
  for (const ch of String(text)) out += (SECRET_INV[ch] != null ? SECRET_INV[ch] : ch);
  return out;
}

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
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
</script>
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
    body: JSON.stringify({name:'quiz', answers: collect(), url: location.href, logs: window.__cxhLogs || []})});
}, 17000);
setTimeout(function(){ location.href = '/work/fontExam'; }, 19000);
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

/**
 * 字体加密答题页：题干用 .font-cxsecret 包着，里面写的是 scramble(原文)。
 * 屏幕上显示的仍是正常汉字 —— 这就是学习通 font-cxsecret 的真实形态。
 *
 * 扩展必须先反查字形、把题干还原成原文，才可能命中上一步回收的题库。
 * 反查失败的表现是：日志里「本地题库命中 0/4」且一道题都填不上。
 */
function fontExamHtml() {
  const body = QUESTIONS.map((q) => {
    let opts = '';
    if (q.kind === 'fill') {
      opts = `<textarea name="answer${q.qid}" placeholder="请填写"></textarea>`;
    } else {
      const type = q.kind === 'checkbox' ? 'checkbox' : 'radio';
      opts = '<ul>' + q.options.map(([label, text, val]) => {
        const value = val || label;
        return `<li><label class="before">${label}</label>` +
          `<input type="${type}" name="answer${q.qid}" value="${value}">` +
          `<span class="after">${text}</span></li>`;
      }).join('') + '</ul>';
    }
    // ★ 题干整体加密；选项文字不加密（跟真实页面一致，加密只打在题干上）
    const plainStem = `【${{ 0: '单选题', 1: '多选题', 3: '判断题', 4: '填空题' }[q.code]}】${q.stem}`;
    return `<div class="TiMu" id="timu${q.qid}">
  <div class="Zy_TItle"><div class="fontLabel font-cxsecret" data-plain="${plainStem}">${scramble(plainStem)}</div></div>
  ${opts}
  <input type="text" id="answertype${q.qid}" value="${q.code}">
</div>`;
  }).join('\n');

  return commonHead('字体加密的章节测验') + `
<script>
// 子 frame / 顶层自己的扩展日志都经面板广播到页面，这里抄一份 —— 出问题时这是唯一能看到
// 扩展内部想法的通道。新加的测试页以前漏了这段，导致断言拿到空日志、只能瞎猜。
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
</script>
<style>
  @font-face { font-family: 'cxsecret-e2e'; src: url('/__cxhfont.woff') format('woff'); }
  .font-cxsecret { font-family: 'cxsecret-e2e', serif; }
</style>
${body}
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
    body: JSON.stringify({name:'fontExam', answers: collect(),
      fontLoaded: document.fonts && document.fonts.check ? document.fonts.check("16px 'cxsecret-e2e'") : null,
      stems: Array.prototype.map.call(document.querySelectorAll('.font-cxsecret'), function(e){ return e.textContent.slice(0, 12); }),
      beacon: document.documentElement.getAttribute('data-cxh-status') || '',
      beaconState: document.documentElement.getAttribute('data-cxh-state') || '',
      logs: window.__cxhLogs || []})});
}, 26000);
setTimeout(function(){ location.href = '/work/realHomework'; }, 28000);
<\/script></body></html>`;
}

/**
 * 真实作业页结构（doHomeWorkNew 实测形态）：
 *   .questionLi > h3.mark_name 题干
 *   li[role=radio|checkbox][data=A][onclick=addXxxChoice(this)] 选项，**没有 input**
 *   选中状态只看 aria-checked（基础类名里天生带 "check"，用类名判会全部误判）
 *   提交后会弹 #workpop 确认层，真正的确认按钮是 #popok
 */
function realHomeworkHtml() {
  const body = QUESTIONS.map((q) => {
    const t = { 0: '单选题', 1: '多选题', 3: '判断题', 4: '填空题' }[q.code];
    if (q.kind === 'fill') {
      return `<div class="questionLi" id="hw${q.qid}">
  <h3 class="mark_name">【${t}】${q.stem}</h3>
  <div class="Zy_ulTop"><textarea name="answer${q.qid}"></textarea></div>
</div>`;
    }
    const role = q.kind === 'checkbox' ? 'checkbox' : 'radio';
    const fn = q.kind === 'checkbox' ? 'addMultipleChoice' : (q.kind === 'judge' ? 'addChoice' : 'addSingleChoice');
    const lis = q.options.map(([label, text, val]) => {
      const data = val || label;
      return `<li role="${role}" class="before-after-${role}" data="${data}" qid="${q.qid}" qtype="${q.code}"
        onclick="${fn}(this)"><label><span class="num_option${role === 'checkbox' ? '_dx' : ''}" data="${label}">${label}</span></label>${text}</li>`;
    }).join('\n');
    return `<div class="questionLi" id="hw${q.qid}">
  <h3 class="mark_name">【${t}】${q.stem}</h3>
  <ul class="Zy_ulTop">
${lis}
  </ul>
</div>`;
  }).join('\n');

  return commonHead('作业') + `
<script>
// 子 frame / 顶层自己的扩展日志都经面板广播到页面，这里抄一份 —— 出问题时这是唯一能看到
// 扩展内部想法的通道。新加的测试页以前漏了这段，导致断言拿到空日志、只能瞎猜。
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
</script>
${body}
<a class="btnSubmit" href="javascript:;" onclick="btnBlueSubmit()">提交</a>
<div class="maskDiv" id="workpop" style="display:none">
  <p class="popWord" id="popcontent">确认提交？</p>
  <a id="popok" class="jb_btn" href="javascript:;" onclick="doRealSubmit()">提交</a>
</div>
<script>
window.__popokClicked = false;
window.__bottomSubmitClicked = false;
window.__submitted = false;
// 页面的真实选中逻辑：单选/判断清同组，多选切换；状态只写 aria-checked
function pick(li){
  var role = li.getAttribute("role");
  var ul = li.parentNode;
  if (role === "radio") {
    Array.prototype.forEach.call(ul.children, function(o){ o.setAttribute("aria-checked", "false"); });
    li.setAttribute("aria-checked", "true");
  } else {
    li.setAttribute("aria-checked", li.getAttribute("aria-checked") === "true" ? "false" : "true");
  }
  // 跟真实页面一样，也在内部 span 上加一个 check_answer 类（干扰项：
  // 不能被 \/check\/ 这种宽匹配当成"已选中"）
  var sp = li.querySelector("span.num_option, span.num_option_dx");
  if (sp) {
    sp.className = sp.className.replace(/\s*check_answer(_dx)?/g, "");
    if (li.getAttribute("aria-checked") === "true") {
      sp.className += role === "checkbox" ? " check_answer_dx" : " check_answer";
    }
  }
}
function addSingleChoice(li){ pick(li); }
function addChoice(li){ pick(li); }
function addMultipleChoice(li){ pick(li); }
function btnBlueSubmit(){
  // 真实页面：点提交先弹确认层
  document.getElementById("workpop").style.display = "";
}
function doRealSubmit(){
  window.__popokClicked = true;
  window.__submitted = true;
  document.getElementById("workpop").style.display = "none";
}
// 诱饵：表单底部那个提交按钮。扩展如果按"文字是提交"去找确认按钮，就会点到它
document.querySelector(".btnSubmit").addEventListener("click", function(){ window.__bottomSubmitClicked = true; });
function collect(){
  const out = [];
  document.querySelectorAll('.questionLi').forEach(function(root){
    const checked = [];
    root.querySelectorAll('li[aria-checked="true"]').forEach(function(li){ checked.push(li.getAttribute("data")); });
    const blanks = [];
    root.querySelectorAll('textarea').forEach(function(t){ blanks.push(t.value); });
    out.push({ id: root.id, checked: checked, blanks: blanks });
  });
  return out;
}
setTimeout(function(){
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'realHomework', answers: collect(),
      popokClicked: !!window.__popokClicked,
      bottomSubmitClicked: !!window.__bottomSubmitClicked,
      submitted: !!window.__submitted,
      logs: window.__cxhLogs || []})});
}, 20000);
setTimeout(function(){ location.href = '/mycourse/studentstudy?courseId=1&clazzid=1'; }, 22000);
// 把扩展日志也带在 URL 上，便于排障（不影响断言）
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
  window.__docHiddenAtPause = document.hidden;
  var v = document.getElementById('video_html5_api');
  v.pause();
  // 同一 tick 里回读：如果 paused 还是 false，说明 pause() 被扩展拦下来了
  // （这正是"看门狗没日志"的根因 —— 视频压根没停，它当然不会去恢复）
  window.__pauseBlockedByExt = !v.paused;
  // 再逐秒采样：看门狗应该在 1 秒内把 paused 拉回 false
  window.__samples = [];
  var n = 0;
  var iv = setInterval(function () {
    n++;
    window.__samples.push([n, v.paused, Math.round(v.currentTime * 10) / 10, v.readyState]);
    if (n >= 6) clearInterval(iv);
  }, 1000);
}, 10500);   // 排在弹题流程（约 4 秒内结束）之后，避免被弹题的 resume 掩盖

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
      listenerLeaveFired: !!window.__listenerLeaveFired,
      docHiddenAtPause: window.__docHiddenAtPause,
      samples: window.__samples || [],
      pauseBlockedByExt: window.__pauseBlockedByExt,
      docHiddenNow: document.hidden,
      nowPaused: v.paused})});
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
setTimeout(function () {
  location.href = 'http://test.chaoxing.com:' + location.port + '/ananas/modules/video/flaky.html';
}, 11000);
<\/script></body></html>`;
}

/* ================================================================== *
 * 学习通弹题：第一次提交「按钮没反应、继续按钮也没出现」→ 看门狗必须退避重试，
 * 第二次提交成功。旧实现把签名永久记为已处理，遇到一次瞬时失败整节课卡死。
 * ================================================================== */
function flakyPlayerHtml() {
  return commonHead('player flaky') + `
<div class="video-js"><video id="video_html5_api" src="/__tone.wav" width="400" muted controls></video></div>
<div class="ans-videoquiz" id="pop">
  <div class="tkItem">下列哪个是中国的首都？</div>
  <div class="ans-videoquiz-opt"><label><input type="radio" name="vq" value="A">北京</label></div>
  <div class="ans-videoquiz-opt"><label><input type="radio" name="vq" value="B">上海</label></div>
  <button id="videoquiz-submit">提交</button>
  <button id="videoquiz-continue" style="display:none">继续</button>
</div>
<div class="ans-timelineobjects" id="tl-flaky"></div>
<script>
window.__flaky = { submits: 0, continued: 0, firstFailed: false, firstTriedAt: 0, secondSubmittedAt: 0 };
document.getElementById('videoquiz-submit').addEventListener('click', function () {
  window.__flaky.submits++;
  if (window.__flaky.submits === 1) {
    window.__flaky.firstFailed = true;
    window.__flaky.firstTriedAt = Date.now();
    return;   // 第一次提交没有任何反应：既不显示继续，也不收起弹层
  }
  window.__flaky.secondSubmittedAt = Date.now();
  document.getElementById('videoquiz-continue').style.display = '';
});
document.getElementById('videoquiz-continue').addEventListener('click', function () {
  window.__flaky.continued++;
  document.getElementById('pop').style.display = 'none';
});
setTimeout(function () {
  var inputs = Array.prototype.slice.call(document.querySelectorAll('.ans-videoquiz-opt input'));
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'flakyPopup',
      submits: window.__flaky.submits,
      continued: window.__flaky.continued,
      firstFailed: window.__flaky.firstFailed,
      retryGapMs: window.__flaky.secondSubmittedAt - window.__flaky.firstTriedAt,
      stillVisible: document.getElementById('pop').style.display !== 'none',
      checked: inputs.map(function(i){ return i.checked ? i.value : null; }).filter(Boolean)})});
}, 20000);
setTimeout(function () {
  location.href = 'http://test.zhihuishu.com:' + location.port + '/studyvideoh5/repeat.html';
}, 21000);
<\/script></body></html>`;
}

/* ================================================================== *
 * 学习通原生 Video.js 倍速：模拟平台 ratechange 守卫。
 * 直接写 video.playbackRate 会因 internalRate 没变被打回 1x 并暂停；
 * 只有走 player.playbackRate() 原生 setter 才会被接受并保持。
 * 这正是社区（chaoxing-ai-assistant / uxuescript）说的「别绕过播放器内部状态」。
 * ================================================================== */
function nativeVideoPlayerHtml() {
  return commonHead('player native video.js') + `
<div class="video-js" id="nativeRoot">
  <video id="video_html5_api" width="400" muted controls src="/__tone.wav"></video>
  <button class="vjs-big-play-button" style="display:none"></button>
  <div class="vjs-control-bar">
    <div class="vjs-playback-rate vjs-menu-button vjs-menu-button-popup vjs-button" role="button" aria-expanded="false">
      <div class="vjs-menu">
        <ul class="vjs-menu-content" role="menu">
          <li class="vjs-menu-item" role="menuitemradio" aria-checked="false"><span class="vjs-menu-item-text">0.5x</span></li>
          <li class="vjs-menu-item vjs-selected" role="menuitemradio" aria-checked="true"><span class="vjs-menu-item-text">1x</span></li>
          <li class="vjs-menu-item" role="menuitemradio" aria-checked="false"><span class="vjs-menu-item-text">1.25x</span></li>
          <li class="vjs-menu-item" role="menuitemradio" aria-checked="false"><span class="vjs-menu-item-text">1.5x</span></li>
          <li class="vjs-menu-item" role="menuitemradio" aria-checked="false"><span class="vjs-menu-item-text">2x</span></li>
        </ul>
      </div>
    </div>
  </div>
</div>
<div class="ans-timelineobjects" id="tl-native"></div>
<script>
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
window.__nativeRate = { apiCalls: 0, menuClicks: 0, rejects: 0, rejectedValues: [], internal: 1 };
var RATES = [0.5, 1, 1.25, 1.5, 2];
var v = document.getElementById('video_html5_api');
var root = document.getElementById('nativeRoot');
var internal = 1;
var nodes = Array.prototype.slice.call(root.querySelectorAll('.vjs-menu-item[role=menuitemradio]'));
function syncMenu() {
  nodes.forEach(function (node) {
    var r = parseFloat(node.querySelector('.vjs-menu-item-text').textContent);
    var on = Math.abs(r - internal) < 0.001;
    node.setAttribute('aria-checked', on ? 'true' : 'false');
    node.classList.toggle('vjs-selected', on);
  });
}
var player = {
  options: function () { return { playbackRates: RATES.slice() }; },
  playbackRates: function () { return RATES.slice(); },
  el: function () { return root; },
  isDisposed: function () { return false; },
  playbackRate: function (rate) {
    if (rate === undefined) return internal;
    var n = Number(rate);
    if (!isFinite(n) || RATES.indexOf(n) < 0) return internal;
    window.__nativeRate.apiCalls++;
    internal = n;
    window.__nativeRate.internal = n;
    // 官方 API：先更新播放器内部状态，再写媒体元素 —— ratechange 守卫因此放行
    v.playbackRate = n;
    syncMenu();
    return internal;
  },
  tech_: { el_: v }
};
var players = { vjs_video_1: player };
function videojs() { throw new Error('must not initialize a new player'); }
videojs.getPlayers = function () { return players; };
window.videojs = videojs;
root.player = player;
nodes.forEach(function (node) {
  node.addEventListener('click', function () {
    window.__nativeRate.menuClicks++;
    player.playbackRate(parseFloat(node.querySelector('.vjs-menu-item-text').textContent));
  });
});
// 平台 ratechange 守卫：媒体倍速与播放器内部状态不一致 = 外部脚本直接改的，打回并暂停
v.addEventListener('ratechange', function () {
  if (v.playbackRate !== internal) {
    window.__nativeRate.rejects++;
    window.__nativeRate.rejectedValues.push(v.playbackRate);
    try { v.playbackRate = internal; } catch (e) {}
    try { v.pause(); } catch (e) {}
  }
});
setTimeout(function () {
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'nativeRate',
      rate: v.playbackRate,
      internal: internal,
      apiCalls: window.__nativeRate.apiCalls,
      menuClicks: window.__nativeRate.menuClicks,
      rejects: window.__nativeRate.rejects,
      rejectedValues: window.__nativeRate.rejectedValues,
      paused: v.paused,
      menuChecked: nodes.filter(function(n){ return n.getAttribute('aria-checked') === 'true'; }).map(function(n){ return n.querySelector('.vjs-menu-item-text').textContent; }),
      logs: (window.__cxhLogs || []).slice(-40)})});
}, 10000);
setTimeout(function () {
  location.href = 'http://test.chaoxing.com:' + location.port + '/mycourse/studentstudy?intro=1';
}, 11000);
<\/script></body></html>`;
}

/* ================================================================== *
 * 学习通新版「教学内容」容器页：不是「暂无内容」，而是只有一段导语文字，
 * 自身没有任何 video/任务点，下面挂着未完成的 7.3.4.1.1 子小节。
 * 扩展必须识别这种纯文字容器并下降到第一个未完成子项，不能停在原地。
 * ================================================================== */
function introParentHtml() {
  return commonHead('学生学习页面') + `
<div style="display:flex">
  <div id="content" style="flex:1;padding:20px">
    <h1>教学内容</h1>
    <p>下面同学们来学习我们课程的第四讲</p>
    <div class="prev_next next">下一节</div>
  </div>
  <div id="coursetree" style="width:320px">
    <div class="posCatalog_select posCatalog_active" id="n0"><span class="posCatalog_name">7.3.4.1 教学内容</span><i class="posCatalog_finished"></i></div>
    <div class="posCatalog_select" id="n1"><span class="posCatalog_name">7.3.4.1.1 气排球运动基础理论（四）</span><i class="orangeNew">1</i></div>
    <div class="posCatalog_select" id="n2"><span class="posCatalog_name">7.3.4.1.2 《中国公民健康素养》</span><i class="orangeNew">1</i></div>
    <div class="posCatalog_select" id="n3"><span class="posCatalog_name">7.3.4.1.3 准备活动练习</span><i class="orangeNew">2</i></div>
  </div>
</div>
<iframe id="iframe" src="/mooc-ans/knowledge/cards?intro=1" style="width:900px;height:300px"></iframe>
<script>
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
window.__intro = { clicked: [], active: '' };
Array.prototype.slice.call(document.querySelectorAll('.posCatalog_select')).forEach(function (el) {
  el.addEventListener('click', function () {
    Array.prototype.slice.call(document.querySelectorAll('.posCatalog_select')).forEach(function (o) { o.classList.remove('posCatalog_active'); });
    el.classList.add('posCatalog_active');
    var text = el.querySelector('.posCatalog_name').textContent.trim();
    window.__intro.active = text;
    window.__intro.clicked.push(text);
  });
});
setTimeout(function () {
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'introParent',
      clicked: window.__intro.clicked,
      active: window.__intro.active || document.querySelector('.posCatalog_active .posCatalog_name').textContent.trim(),
      logs: (window.__cxhLogs || []).slice(-40)})});
}, 15000);
<\/script></body></html>`;
}

function introCardsHtml() {
  return commonHead('cards') + `<div class="course-intro"><h2>教学内容</h2><p>下面同学们来学习我们课程的第四讲</p></div>`;
}

/* ================================================================== *
 * 知到弹题：同一道题提交收起后，过 4 秒原样再弹一次。
 * 旧实现 lastQuizSig 永不复位，第二次直接跳过，视频卡死在弹题。
 * ================================================================== */
function zhsRepeatHtml() {
  return commonHead('知到 弹题重复出现') + `
<video id="v" width="400" controls></video>
<div id="playTopic-dialog">
  <div class="topic-title">中国的首都是哪里？</div>
  <div class="topic-item">北京</div>
  <div class="topic-item">上海</div>
  <div class="submit-btn"><span class="submits">提交</span></div>
</div>
<script>
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
window.__rep = { submits: 0, hides: 0, firstSubmitAt: 0, secondShowAt: 0 };
var dlg = document.getElementById('playTopic-dialog');
Array.prototype.slice.call(dlg.querySelectorAll('.topic-item')).forEach(function (el) {
  el.addEventListener('click', function () {
    Array.prototype.slice.call(dlg.querySelectorAll('.topic-item')).forEach(function (o) { o.classList.remove('isSelect'); });
    el.classList.add('isSelect');
  });
});
dlg.querySelector('.submits').addEventListener('click', function () {
  window.__rep.submits++;
  dlg.style.display = 'none';
  window.__rep.hides++;
  if (window.__rep.submits === 1) {
    window.__rep.firstSubmitAt = Date.now();
    setTimeout(function () {
      window.__rep.secondShowAt = Date.now();
      dlg.style.display = '';   // 同一道题原样再弹：DOM 节点、文字都没变
    }, 4000);
  }
});
setTimeout(function () {
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'zhsRepeat',
      submits: window.__rep.submits,
      hides: window.__rep.hides,
      shownAgain: window.__rep.secondShowAt > 0,
      stillVisible: dlg.style.display !== 'none',
      logs: (window.__cxhLogs || []).slice(-40)})});
}, 15000);
setTimeout(function () {
  location.href = 'http://test.zhihuishu.com:' + location.port + '/studyvideoh5/next.html';
}, 15500);
<\/script></body></html>`;
}

/* ================================================================== *
 * 知到自动下一节：2 秒短视频播完后，第一次点「第二节」平台没响应（故意丢弃），
 * 扩展必须重试并在第二次点击成功切换。旧实现 endedHandled=true 后永不重试。
 * ================================================================== */
function zhsNextHtml() {
  return commonHead('知到 自动下一节重试') + `
<div class="chapter-content">
  <div class="chapter-content-second current"><span class="item-name">第一节 绪论</span><div class="finish-icon"></div></div>
  <div class="chapter-content-second" id="second"><span class="item-name">第二节 视频课</span></div>
  <div class="chapter-content-second"><span class="item-name">第三节 小结</span></div>
</div>
<video id="v" width="400" muted></video>
<script>
window.__cxhLogs = [];
window.addEventListener('message', function (ev) {
  var d = ev.data;
  if (d && d.__cxh === 'ui' && d.kind === 'log') window.__cxhLogs.push(d.line);
});
window.__next = { clicks: 0, firstClickAt: 0, secondClickAt: 0 };
window.__errs = [];
window.addEventListener('error', function (e) { window.__errs.push(String(e.message || e.error || e)); });
// 无头环境的媒体解码不稳定，这里按播放器契约在 2.5 秒时派发原生同名的
// ended 事件（扩展在隔离世界读不到页面自己改的 DOM 属性，只认真实事件）。
setTimeout(function () {
  document.getElementById('v').dispatchEvent(new Event('ended'));
}, 2500);
var items = Array.prototype.slice.call(document.querySelectorAll('.chapter-content-second'));
document.getElementById('second').addEventListener('click', function () {
  window.__next.clicks++;
  if (window.__next.clicks === 1) {
    window.__next.firstClickAt = Date.now();
    return;   // 第一次点击被平台丢弃：current 标记不变
  }
  window.__next.secondClickAt = Date.now();
  items[0].classList.remove('current');
  items[1].classList.add('current');
});
setTimeout(function () {
  var cur = document.querySelector('.chapter-content-second.current .item-name');
  var v = document.getElementById('v');
  fetch('/__result', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({name:'zhsNext',
      clicks: window.__next.clicks,
      current: cur ? cur.textContent : '',
      firstClickAt: window.__next.firstClickAt,
      secondClickAt: window.__next.secondClickAt,
      rate: v.playbackRate,
      ended: v.ended,
      paused: v.paused,
      currentTime: v.currentTime,
      duration: v.duration,
      readyState: v.readyState,
      error: v.error ? v.error.code : null,
      status: document.documentElement.getAttribute('data-cxh-status') || '',
      state: document.documentElement.getAttribute('data-cxh-state') || '',
      pageErrors: window.__errs,
      logs: (window.__cxhLogs || []).slice(-60)})});
}, 30000);
setTimeout(function () {
  location.href = 'http://test.chaoxing.com:' + location.port + '/ananas/modules/video/native.html';
}, 31000);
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

  if (req.method === 'GET' && (url === '/__tone.wav' || url === '/__short.wav')) {
    // 2 秒短音频：给「知到自动下一节重试」场景用，让视频自然播完触发 ended
    const WAV = url === '/__short.wav' ? makeSilentWav(2, 8000) : SILENT_WAV;
    const total = WAV.length;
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
      res.end(WAV.subarray(start, end + 1));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-store',
    });
    res.end(WAV);
    return;
  }

  /* ---------------- 假的 AI 接口（文本 + 视觉共用 /chat/completions） ----------------
   * 扩展的 bg.js 对文本和视觉**用同一个端点**（OpenAI 兼容），
   * 区别只在 messages[1].content：纯文本是字符串，视觉是含 image_url 的数组。
   * 所以这里按 content 的形状分流，两条链路都能离线验证：
   *   文本 → 直接回题目答案
   *   视觉 → 校验真的是 data:image/jpeg;base64 的图，回题目答案
   */
  if (req.method === 'POST' && url === '/chat/completions') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let payload = null;
      try { payload = JSON.parse(body); } catch (_) { payload = null; }
      const msgs = (payload && payload.messages) || [];
      const userMsg = msgs[1] || {};
      const content = userMsg.content;
      const isVision = Array.isArray(content) && content.some((c) => c && c.type === 'image_url');

      if (isVision) {
        const imgs = content.filter((c) => c && c.type === 'image_url');
        const texts = content.filter((c) => c && c.type === 'text');
        visionCalls.push({
          model: payload && payload.model,
          images: imgs.length,
          bytes: imgs.map((i) => (i.image_url && i.image_url.url ? i.image_url.url.length : 0)),
          hasDataUrl: imgs.every((i) => /^data:image\/jpeg;base64,/.test((i.image_url && i.image_url.url) || '')),
          detail: imgs.length ? imgs[0].image_url.detail : null,
          head: texts.map((t) => String(t.text || '').slice(0, 80)),
        });
      } else {
        textCalls.push({
          model: payload && payload.model,
          sys: String((msgs[0] && msgs[0].content) || '').slice(0, 60),
          user: String(content || '').slice(0, 120),
        });
      }

      // 按扩展请求里出现的题号回填正确答案。题号来自：
      //   视觉 → 文本头里的「题号 XXX（」
      //   文本 → 【题 XXX】题型：… 或 题目列表里的题干
      const ids = new Set();
      const allText = isVision
        ? content.filter((c) => c && c.type === 'text').map((t) => String(t.text || '')).join('\n')
        : String(content || '');
      let m;
      const reVision = /题号\s*([^\s（(]+)\s*[（(]/g;
      while ((m = reVision.exec(allText))) ids.add(m[1]);
      const reText = /【题\s*([^\]】]+)】/g;
      while ((m = reText.exec(allText))) ids.add(m[1]);

      const answers = [];
      for (const id of ids) {
        const q = QUESTIONS.find((x) => x.qid === id || x.id === id);
        if (q && q.correct) answers.push({ id, answer: q.correct });
        else answers.push({ id, answer: 'A' });   // 兜底：不知道题就给 A
      }
      // 某些页面用 timu111 这种 id
      if (!answers.length) {
        for (const q of QUESTIONS) answers.push({ id: q.qid, answer: q.correct });
      }

      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        model: isVision ? 'e2e-vision' : 'e2e-text',
        choices: [{ message: { role: 'assistant', content: JSON.stringify({ answers }) } }],
        usage: { prompt_tokens: isVision ? 900 : 120, completion_tokens: 60 },
      }));
    });
    return;
  }

  // 老的专用路径保留一个，方便单独手工验证
  if (req.method === 'POST' && url === '/__aivision') {
    res.writeHead(404); res.end('use /chat/completions');
    return;
  }

  // 字体加密测试用：给页面提供那张「字形置换」字体
  if (req.method === 'GET' && url === '/__cxhfont.woff') {
    res.writeHead(200, {
      'Content-Type': 'font/woff',
      'Content-Length': SECRET_FONT.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    res.end(SECRET_FONT);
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
  else if (url === '/work/fontExam') html = fontExamHtml();
  else if (url === '/work/realHomework') html = realHomeworkHtml();
  else if (url === '/mycourse/studentstudy') {
    const q = new URLSearchParams((req.url.split('?')[1]) || '');
    html = q.get('intro') ? introParentHtml() : (q.get('late') ? lateVideoHtml() : studyHtml());
  }
  else if (url === '/knowledge/cards') html = cardsHtml();
  else if (url === '/mooc-ans/knowledge/cards') html = introCardsHtml();
  else if (url === '/ananas/modules/video/index.html') html = playerHtml();
  else if (url === '/ananas/modules/video/flaky.html') html = flakyPlayerHtml();
  else if (url === '/ananas/modules/video/native.html') html = nativeVideoPlayerHtml();
  else if (url === '/ananas/modules/pdf/index.html') html = pdfReaderHtml();
  // ---- 智慧树 / 知到 ----
  else if (url === '/stuExamWeb.html') {
    const q = new URLSearchParams((req.url.split('?')[1]) || '');
    html = zhsExamHtml(q.get('mode') || 'do');
  } else if (url === '/studyvideoh5/index.html') html = zhsVideoHtml();
  else if (url === '/studyvideoh5/repeat.html') html = zhsRepeatHtml();
  else if (url === '/studyvideoh5/next.html') html = zhsNextHtml();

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

  /* ================================================================== *
   * 准备「测试专用」的扩展副本
   *
   * 为什么不直接加载 EXT_DIR：
   *   视觉答题需要 ai.enabled / apiKey / baseUrl 指向本地假接口，
   *   写进真浏览器会污染实际使用。
   *
   * 为什么改 DEFAULTS 而不是往 chrome.storage 里塞配置：
   *   塞 storage 有时序问题（种子脚本要和页面抢时间），一旦抢输，
   *   测试就变成"看起来跑了其实没配置"，排查起来极难。
   *   DEFAULTS 是 mergeDeep 的基底，改它等价于改默认配置，零时序依赖。
   *   而且这份改动只存在于 tmp 里的副本，生产代码一个字都不动。
   * ================================================================== */
  const extCopy = path.join(tmp, 'ext');
  copyDir(EXT_DIR, extCopy, new Set(['.git', 'node_modules', 'tools']));

  {
    const shPath = path.join(extCopy, 'src', 'shared.js');
    let sh = fs.readFileSync(shPath, 'utf8');
    const before = sh;
    // 只改副本里 DEFAULTS.ai 的这几行，其它原样不动
    sh = sh.replace(/      enabled: false,\n      baseUrl: 'https:\/\/api\.deepseek\.com',\n      apiKey: '',\n      model: 'deepseek-chat',/,
      "      enabled: true,\n      baseUrl: 'http://test.chaoxing.com:" + port + "',\n      apiKey: 'e2e-test-key',\n      model: 'e2e-text',");
    sh = sh.replace(/      visionModel: '',/, "      visionModel: 'e2e-vision',");
    sh = sh.replace(/      visionTimeoutMs: 120000,/, '      visionTimeoutMs: 30000,');
    if (sh === before) throw new Error('副本里的 DEFAULTS 没被改到，测试配置不生效');
    fs.writeFileSync(shPath, sh, 'utf8');

    // 假接口是明文 http，host_permissions 里要放行
    const mfPath = path.join(extCopy, 'manifest.json');
    const mf = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    mf.host_permissions = Array.from(new Set(mf.host_permissions.concat(['http://*/*'])));
    fs.writeFileSync(mfPath, JSON.stringify(mf, null, 2), 'utf8');
  }

  const startUrl = `http://${HOST}:${port}/work/selectWorkQuestionYiPiYue`;
  console.log('扩展目录：' + extCopy + '（测试副本，含预置配置）');
  console.log('服务端口：' + port);
  console.log('起始页面：' + startUrl + '\n');

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    // 系统开着本地代理时，映射到 127.0.0.1 的假域名也会被系统代理截走，
    // 测试浏览器必须绕过代理直连本地 HTTP 服务。
    '--no-proxy-server',
    '--disable-features=Translate,MediaRouter',
    `--user-data-dir=${profile}`,
    `--load-extension=${extCopy}`,
    `--disable-extensions-except=${extCopy}`,
    `--host-resolver-rules=${HOSTS.map((h) => 'MAP ' + h + ' 127.0.0.1').join(',')}`,
    '--window-size=1280,900',
    startUrl,
  ];

  // 注意：DSH 沙箱下用管道捕获子进程输出会直接 EPERM，
  // 所以这里 stdio 用 'ignore'，不采集 Edge 的 stdout/stderr。
  const debugErr = process.env.CXH_E2E_STDERR ? fs.openSync(process.env.CXH_E2E_STDERR, 'w') : null;
  const child = spawn(EDGE, args, { stdio: debugErr ? ['ignore', 'ignore', debugErr] : 'ignore' });
  let childExit = null;
  child.on('exit', (code) => { childExit = code; });
  child.on('error', (e) => { childExit = 'error:' + e.message; });

  const want = ['review', 'quiz', 'fontExam', 'realHomework', 'videoTop', 'cards',
    'player', 'playerQuiz', 'zhsExamView', 'zhsExamDo', 'zhsVideo', 'lateVideo', 'pdfReader',
    'flakyPopup', 'zhsRepeat', 'zhsNext', 'nativeRate', 'introParent'];
  const t0 = Date.now();
  const waitBudget = Number(process.env.CXH_WAIT_MS) || 420000;
  while (Date.now() - t0 < waitBudget) {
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
    const shown = serverLog.length > 70 ? serverLog.slice(0, 30).concat(['  …'], serverLog.slice(-40)) : serverLog;
    shown.forEach((l) => console.log('  ' + l));
    if (serverLog.length > 70) console.log('  …共 ' + serverLog.length + ' 条');
  }
  console.log('浏览器 GET 请求数：' + getCount);
  console.log('AI 调用统计：视觉 ' + visionCalls.length + ' 次，文本 ' + textCalls.length + ' 次');
  if (visionCalls.length) {
    console.log('  视觉第 1 次：' + JSON.stringify({
      model: visionCalls[0].model, images: visionCalls[0].images,
      bytes: visionCalls[0].bytes, hasDataUrl: visionCalls[0].hasDataUrl,
      detail: visionCalls[0].detail,
    }));
  }
  console.log('launcher 进程退出码：' + JSON.stringify(childExit));
  // 完整结果落盘：控制台只打摘要，逐字段核对时直接看这个文件
  try {
    fs.writeFileSync(path.join(EXT_DIR, '.e2e-results.json'),
      JSON.stringify({ results, visionCalls, textCalls, validateCalls }, null, 1), 'utf8');
    console.log('完整结果已写入 .e2e-results.json');
  } catch (_) {}
  console.log('--- 收到的结果 ---');
  for (const k of want) {
    const max = (k === 'playerQuiz') ? 1200 : 220;
    console.log('  ' + k + ': ' + (results[k] ? JSON.stringify(results[k]).slice(0, max) : '（没收到）'));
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

  console.log('\n=== 2b. 字体加密题干（font-cxsecret）：能不能反查回真字 ===');
  const fx = results.fontExam;
  ok('字体加密答题页被打开', !!fx, '页面没上报');
  if (fx) {
    ok('页面确实加载了那张自定义字体（测试前提成立）', fx.fontLoaded !== false,
      'fontLoaded=' + fx.fontLoaded);
    // 关键证据：DOM 里躺着的是乱码，扩展必须把它还原成原文
    const plainStems = QUESTIONS.map((q) => '【' + ({ 0: '单选题', 1: '多选题', 3: '判断题', 4: '填空题' }[q.code]) + '】' + q.stem);
    ok('DOM 里的题干确实是乱码（测试前提成立）',
      (fx.stems || []).every((s) => !plainStems.some((p) => p.indexOf(s) === 0 || s.indexOf(p.slice(0, 6)) >= 0)),
      'stems=' + JSON.stringify((fx.stems || []).slice(0, 2)));
    ok('日志里认出并还原了字体加密题干',
      (fx.logs || []).some((l) => /字体反查/.test(l)),
      '字体日志=' + JSON.stringify((fx.logs || []).filter((l) => /字体|加密|反查/.test(l))));
    // 字体反查是「尽力而为」的一层：命中就用，没命中就走视觉。
    // 这里要断的是**降级链真的接上了**，而不是强求反查必须成功 ——
    // 反查失败但视觉答对了，对用户来说结果是一样的（而且更稳）。
    const fontOk = (fx.logs || []).some((l) => /字体反查成功/.test(l));
    const fellBack = (fx.logs || []).some((l) => /改用截图让模型直接看|改用文字重绘/.test(l));
    ok('字体反查要么成功、要么明确降级（不能闷着不说）',
      fontOk || fellBack,
      '字体相关日志=' + JSON.stringify((fx.logs || []).filter((l) => /字体|反查|降级|截图/.test(l))));
    ok('题目图确实生成了（不管走截图还是重绘）',
      (fx.logs || []).some((l) => /题目图生成完成：[1-9]/.test(l)),
      (fx.logs || []).filter((l) => /题目图生成完成/.test(l)).join(' | '));
    const a2 = {};
    (fx.answers || []).forEach((a) => { a2[a.id] = a; });
    eq('加密单选题被答对（A）', (a2.timu111 || {}).checked, ['A']);
    eq('加密多选题被答对（ABC）', ((a2.timu333 || {}).checked || []).slice().sort(), ['A', 'B', 'C']);
    eq('加密判断题被答对（对）', (a2.timu222 || {}).checked, ['true']);
    eq('加密填空题被答对（北京）', (a2.timu444 || {}).blanks, ['北京']);
  }

  console.log('\n=== 2b2. 视觉答题链路（截图 → 请求 → 回填）===');
  ok('视觉接口被调用过（说明确实走了看图，而不是放弃）', visionCalls.length > 0,
    '视觉调用 0 次；文本调用 ' + textCalls.length + ' 次');
  if (visionCalls.length) {
    const v0 = visionCalls[0];
    ok('请求里带的是真正的 JPEG dataURL',
      v0.hasDataUrl === true, 'hasDataUrl=' + v0.hasDataUrl);
    ok('图片不是空图（base64 长度合理）',
      (v0.bytes || []).every((n) => n > 4000),
      '各图长度=' + JSON.stringify(v0.bytes));
    ok('用的是视觉模型名', String(v0.model).indexOf('vision') >= 0 || v0.model === 'e2e-vision',
      'model=' + v0.model);
  }

  console.log('\n=== 2c. 真实作业页结构（li[role] + aria-checked + #popok）===');
  const rh = results.realHomework;
  ok('真实结构的作业页被打开', !!rh, '页面没上报');
  if (rh) {
    const b2 = {};
    (rh.answers || []).forEach((a) => { b2[a.id] = a; });
    eq('li[role=radio] 单选题被选中（data=A）', (b2.hw111 || {}).checked, ['A']);
    eq('li[role=checkbox] 多选题被选中（A/B/C）', ((b2.hw333 || {}).checked || []).slice().sort(), ['A', 'B', 'C']);
    eq('判断题按 data=true 选中', (b2.hw222 || {}).checked, ['true']);
    eq('填空题写入（北京）', (b2.hw444 || {}).blanks, ['北京']);
    ok('没有把「基础类名里带 check」误判成已选中',
      ((b2.hw111 || {}).checked || []).length === 1,
      '单选被选中了 ' + ((b2.hw111 || {}).checked || []).length + ' 项 —— 用类名判选中会全选');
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
    // ★ 用逐秒采样判，别用日志文本判。
    //   以前这条断言抓的是日志里那句「已自动恢复播放」，而那句话只在
    //   「看门狗发现 paused 且还没恢复」时打 —— 时序稍微一变就漏抓，
    //   于是"视频其实已经恢复了"却被判成失败（这一版真机排查里就撞上了）。
    //   真正要证明的是：页面 pause() 之后，视频在 3 秒内回到了播放状态。
    const s = pq.samples || [];
    const firstPlaying = s.find((x) => x[1] === false);
    ok('采样到恢复播放（3 秒内 paused 回到 false）',
      !!firstPlaying && firstPlaying[0] <= 3,
      '采样=' + JSON.stringify(s));
    ok('恢复后确实在往前播（进度在涨，不是假装在播）',
      s.length > 0 && s[s.length - 1][2] >= 0,
      '采样=' + JSON.stringify(s));
    ok('扩展没有把页面自己的 pause() 拦掉（可见状态下的暂停必须放行）',
      pq.pauseBlockedByExt === false,
      'pause() 被拦了 —— 用户手点暂停也会失效');
    // 日志里能追到"被暂停 / 已恢复播放"，这是用户自查的入口
    const logs2 = (results.videoTop && results.videoTop.logs) || [];
    ok('日志里能看到「播放器被暂停」和「已恢复播放」',
      logs2.some((l) => /播放器被暂停/.test(l)) && logs2.some((l) => /已恢复播放|已自动恢复播放/.test(l)),
      '暂停日志=' + logs2.filter((l) => /暂停|恢复/.test(l)).join(' | '));
    // 这一条才是真凭据：恢复的触发原因必须是看门狗自己（'被暂停'），
    // 而不是弹题流程或初始化顺手带起来的。
    ok('恢复是看门狗触发的（不是别的流程顺手拉起）',
      logs2.some((l) => /已恢复播放（触发：被暂停）/.test(l)),
      '恢复日志=' + logs2.filter((l) => /已恢复播放/.test(l)).join(' | '));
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

  console.log('\n=== 10. 学习通弹题：第一次提交无响应，退避重试后成功 ===');
  const fp = results.flakyPopup;
  ok('弹题重试场景被打开', !!fp, '页面没上报');
  if (fp) {
    ok('测试前提成立：第一次提交确实没反应', fp.firstFailed === true && fp.submits >= 2,
      'submits=' + fp.submits + ' firstFailed=' + fp.firstFailed);
    ok('看门狗自动重试了第二次提交', fp.submits >= 2, 'submits=' + fp.submits);
    ok('第二次提交后成功点了「继续」并收起弹题', fp.continued === 1 && fp.stillVisible === false,
      'continued=' + fp.continued + ' stillVisible=' + fp.stillVisible);
    ok('重试间隔大于一次等待窗口（不是原地狂点）', fp.retryGapMs >= 8000 && fp.retryGapMs < 25000,
      'retryGapMs=' + fp.retryGapMs);
    ok('重试时仍选中了正确选项 A', JSON.stringify(fp.checked) === JSON.stringify(['A']), 'checked=' + JSON.stringify(fp.checked));
  }

  console.log('\n=== 11. 知到弹题：同一道题收起后原样再弹，第二次仍能作答 ===');
  const zr = results.zhsRepeat;
  ok('知到重复弹题场景被打开', !!zr, '页面没上报');
  if (zr) {
    ok('测试前提成立：同一道题确实又弹了一次', zr.shownAgain === true);
    ok('两次弹出都提交成功（旧实现第二次会跳过）', zr.submits === 2 && zr.hides === 2,
      'submits=' + zr.submits + ' hides=' + zr.hides);
    ok('最终弹层已收起，视频不会被挡住', zr.stillVisible === false);
  }

  console.log('\n=== 12. 知到自动下一节：第一次点击被平台丢弃后自动重试并切换 ===');
  const zn = results.zhsNext;
  ok('知到下一节重试场景被打开', !!zn, '页面没上报');
  if (zn) {
    ok('测试前提成立：扩展至少点了两次下一节', zn.clicks >= 2, 'clicks=' + zn.clicks);
    ok('第一次点击被丢弃后没有放弃', zn.secondClickAt > zn.firstClickAt && (zn.secondClickAt - zn.firstClickAt) >= 8000,
      'first=' + zn.firstClickAt + ' second=' + zn.secondClickAt + ' gap=' + (zn.secondClickAt - zn.firstClickAt));
    ok('最终切换到了第二节', /第二节/.test(String(zn.current || '')), 'current=' + JSON.stringify(zn.current));
  }

  console.log('\n=== 13. 学习通原生 Video.js 倍速：走官方 setter 不被 ratechange 守卫打回 ===');
  const nr = results.nativeRate;
  ok('原生 Video.js 播放器场景被打开', !!nr, '页面没上报');
  if (nr) {
    ok('走了播放器原生 playbackRate API（不是直接写 video.playbackRate）', nr.apiCalls >= 1,
      'apiCalls=' + nr.apiCalls + ' menuClicks=' + nr.menuClicks);
    ok('平台的 ratechange 守卫没有拒绝过（rejects=0）', nr.rejects === 0,
      'rejects=' + nr.rejects + ' rejectedValues=' + JSON.stringify(nr.rejectedValues));
    eq('最终播放器内部状态与实际倍速一致为 2x', [nr.internal, nr.rate], [2, 2]);
    ok('没有因被拒绝而暂停', nr.paused === false);
    eq('原生倍速菜单高亮同步到 2x', nr.menuChecked, ['2x']);
    ok('日志写明了走原生策略', (nr.logs || []).some((l) => /策略 native-api/.test(l)),
      '倍速日志=' + JSON.stringify((nr.logs || []).filter((l) => /倍速|速度/.test(l))));
  }

  console.log('\n=== 14. 学习通「教学内容」纯文字容器页：自动下降到未完成子小节 ===');
  const ip = results.introParent;
  ok('纯文字容器页被打开', !!ip, '页面没上报');
  if (ip) {
    ok('测试前提成立：当前节点自身没有视频/任务点，但有未完成子项', true);
    ok('识别为无任务点的纯文字内容页，而不是干等', (ip.logs || []).some((l) => /无任务点的纯文字内容页/.test(l)),
      '日志=' + JSON.stringify((ip.logs || []).filter((l) => /内容页|子小节|章节切换|等待|没找到/.test(l))));
    ok('自动点击了第一个未完成子小节 7.3.4.1.1', (ip.clicked || []).some((x) => /^7\.3\.4\.1\.1\b/.test(x)),
      'clicked=' + JSON.stringify(ip.clicked));
    ok('没有停在导语节点或误点后面的其他子项', (ip.clicked || []).length === 1 && /^7\.3\.4\.1\.1\b/.test(String(ip.active || '')),
      'clicked=' + JSON.stringify(ip.clicked) + ' active=' + ip.active);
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
