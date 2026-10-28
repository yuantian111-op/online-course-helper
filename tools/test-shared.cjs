/*
 * 纯逻辑层回归测试（Node 直接跑，不需要浏览器）
 *   node tools/test-shared.cjs
 *
 * 覆盖三块最容易出事、又最难在浏览器里调试的逻辑：
 *   1. 文本规范化 / 题库匹配（匹配不上 = 白填；误匹配 = 填错答案）
 *   2. AI 输出解析（模型不听话的各种姿势）
 *   3. 答案 → 选项的对应（判断题、多选、原文答案）
 */
'use strict';

const S = require('../src/shared.js');

let pass = 0, fail = 0;
const failures = [];

function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fail++;
  failures.push(name + (extra ? '  → ' + extra : ''));
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  ok(name, a === e, '实际=' + a + ' 期望=' + e);
}

/* ================================================================== *
 * 1. 规范化与哈希
 * ================================================================== */
console.log('\n--- 1. 文本规范化 / 哈希 ---');

eq('去掉题号与标点', S.norm('1. 下列说法正确的是（ ）'), S.norm('下列说法正确的是'));
eq('全半角与空白归一', S.norm('下列　说法 正确  的是'), S.norm('下列说法正确的是'));
eq('去掉分值标注', S.norm('（2分）下列说法正确的是'), S.norm('下列说法正确的是'));
eq('去掉题型前缀', S.norm('【单选题】下列 说法正确'), S.norm('下列说法正确'));
eq('大小写统一', S.norm('TCP Protocol'), S.norm('tcp protocol'));
eq('图片占位符剥离', S.norm('如图[图片]所示'), S.norm('如图所示'));

// norm 会把开头 1~3 位数字当题号剥掉，所以纯数字输入会被压成空串（属预期行为）
ok('空值不炸', S.norm(null) === '' && S.norm(undefined) === '' && S.norm(0) === '');
ok('纯数字题干被当题号剥掉', S.norm('12') === '');
ok('数字后接正文只剥数字', S.norm('12 中国的首都') === S.norm('中国的首都'));

const sameKey1 = S.questionKey('1、下列说法正确的是（ ）');
const sameKey2 = S.questionKey('下列说法正确的是');
eq('同一题的两种写法哈希一致', sameKey1, sameKey2);

ok('不同题哈希不同',
  S.questionKey('计算机的存储单位是') !== S.questionKey('计算机的运算单位是'));

eq('相似度：完全相同=1', S.similarity('abcdef', 'abcdef'), 1);
ok('相似度：部分相似在 0~1 之间', (() => {
  const s = S.similarity('计算机的存储单位是什么', '计算机的存储单位有哪些');
  return s > 0.5 && s < 1;
})());
eq('相似度：完全不同=0', S.similarity('abc', 'xyz'), 0);

/* ================================================================== *
 * 2. 题库
 * ================================================================== */
console.log('\n--- 2. 题库 ---');

let items = {};
items = S.bankPut(items, '1. 中国的首都是（ ）', 'A', { type: 'single', source: 'ai' });
ok('写入后有 1 条', Object.keys(items).length === 1);

// 换一种写法也应该精确命中（因为 norm 后一致）
let r = S.bankLookup(items, '中国的首都是()', 0.82);
eq('精确命中（写法不同）', r.how, 'exact');
eq('精确命中答案', r.hit.a, 'A');

// 轻微不同的题干 → 模糊命中
r = S.bankLookup(items, '1. 中国的首都是哪里（ ）', 0.7);
eq('模糊命中', r.how, 'fuzzy');
ok('模糊命中带分数', r.score > 0.7 && r.score < 1, 'score=' + r.score);

// 阈值卡死时不应该命中
r = S.bankLookup(items, '完全无关的一道题目内容', 0.82);
eq('无关题目不命中', r.hit, null);

// 太短的题干不做模糊匹配，防止误伤
items = S.bankPut(items, 'A', 'B', {});
r = S.bankLookup(items, 'B', 0.5);
ok('短题干不走模糊匹配', r.how === null || r.how === 'exact');

// 冲突记录
let items2 = S.bankPut({}, '测试题目内容一二三', 'A', { source: 'ai' });
items2 = S.bankPut(items2, '测试题目内容一二三', 'B', { source: 'manual' });
const only = items2[Object.keys(items2)[0]];
eq('答案冲突被记录', only.conflict.prev, 'A');
eq('冲突后答案被覆盖', only.a, 'B');
ok('冲突不重复叠加', only.conflict.prevSource === 'ai');

// 统计
const st = S.bankStats(items2);
eq('统计 total', st.total, 1);
eq('统计 conflict', st.conflict, 1);

// 空输入不炸
eq('空题库查答案', S.bankLookup({}, '随便一个问题').hit, null);
eq('空题干查答案', S.bankLookup(items, '').hit, null);
eq('空答案不入库', Object.keys(S.bankPut({}, '题目', '')).length, 0);

/* ================================================================== *
 * 3. AI 输出解析
 * ================================================================== */
console.log('\n--- 3. AI 输出解析 ---');

const qs = [
  { id: '1', type: 'single' },
  { id: '2', type: 'multi' },
  { id: '3', type: 'judge' },
  { id: '4', type: 'fill' },
];

let ans = S.parseAiAnswers('{"answers":[{"id":"1","answer":"B"},{"id":"2","answer":"ACD"},{"id":"3","answer":"对"},{"id":"4","answer":"北京|||上海"}]}', qs);
eq('标准 JSON', ans['1'], 'B');
eq('多选字母', ans['2'], 'ACD');
eq('判断题答案', ans['3'], '对');
eq('填空多空', ans['4'], '北京|||上海');

ans = S.parseAiAnswers('```json\n{"answers":[{"id":"1","answer":"C"}]}\n```', qs);
eq('markdown 代码块包裹', ans['1'], 'C');

ans = S.parseAiAnswers('好的，答案如下：{"answers":[{"id":"1","answer":"D"}]} 希望有帮助', qs);
eq('前后有废话', ans['1'], 'D');

ans = S.parseAiAnswers('{"1":"A","2":"BC"}', qs);
eq('扁平对象形式', ans['1'], 'A');
eq('扁平对象多选', ans['2'], 'BC');

ans = S.parseAiAnswers('{"answers":{"1":"A","2":"BC"}}', qs);
eq('answers 是对象映射（不是数组）', ans['1'], 'A');
eq('answers 对象映射多选', ans['2'], 'BC');

ans = S.parseAiAnswers('[{"id":"1","answer":"A"}]', qs);
eq('裸数组带 id', ans['1'], 'A');

ans = S.parseAiAnswers('1.A 2.B 3.对', qs);
eq('纯文本兜底解析', ans['1'], 'A');
eq('纯文本兜底解析-判断', ans['3'], '对');

ans = S.parseAiAnswers('{"answers":[{"id":"1","answer":"（A）"}]}', qs);
eq('答案带全角括号', ans['1'], 'A');

ans = S.parseAiAnswers('{"answers":[{"id":"2","answer":["A","C"]}]}', qs);
eq('答案给成数组', ans['2'], 'AC');

ans = S.parseAiAnswers('{坏掉的 json', qs);
eq('坏 JSON 不抛异常', Object.keys(ans).length, 0);

ans = S.parseAiAnswers('', qs);
eq('空输出不抛异常', Object.keys(ans).length, 0);

/* ================================================================== *
 * 4. 答案 → 选项
 * ================================================================== */
console.log('\n--- 4. 答案 → 选项 ---');

const opts4 = [
  { label: 'A', text: '北京' },
  { label: 'B', text: '上海' },
  { label: 'C', text: '广州' },
  { label: 'D', text: '深圳' },
];

eq('单选字母', S.resolveChoice('A', opts4, 'single'), ['A']);
eq('小写字母', S.resolveChoice('b', opts4, 'single'), ['B']);
eq('多选', S.resolveChoice('ACD', opts4, 'multi'), ['A', 'C', 'D']);
eq('多选带分隔符', S.resolveChoice('A,C', opts4, 'multi'), ['A', 'C']);
eq('多选带顿号', S.resolveChoice('A、C', opts4, 'multi'), ['A', 'C']);
eq('答案是选项原文', S.resolveChoice('上海', opts4, 'single'), ['B']);
eq('答案是数字', S.resolveChoice('3', opts4, 'single'), ['C']);

const optsJudge = [
  { label: 'A', text: '对' },
  { label: 'B', text: '错' },
];
eq('判断题 对', S.resolveChoice('对', optsJudge, 'judge'), ['A']);
eq('判断题 错', S.resolveChoice('错', optsJudge, 'judge'), ['B']);
eq('判断题 true', S.resolveChoice('true', optsJudge, 'judge'), ['A']);
eq('判断题 false', S.resolveChoice('false', optsJudge, 'judge'), ['B']);
eq('判断题字母', S.resolveChoice('B', optsJudge, 'judge'), ['B']);

const optsJudge2 = [
  { label: 'A', text: '正确' },
  { label: 'B', text: '错误' },
];
eq('判断题 正确/错误 措辞', S.resolveChoice('错误', optsJudge2, 'judge'), ['B']);

// 选项是 A/B 陈述句时，「对」应该落到第一个
const optsStmt = [
  { label: 'A', text: 'CPU 是中央处理器' },
  { label: 'B', text: 'CPU 是内存' },
];
eq('陈述式判断题选「对」→ 第一个', S.resolveChoice('对', optsStmt, 'judge'), ['A']);
eq('陈述式判断题选「错」→ 第二个', S.resolveChoice('错', optsStmt, 'judge'), ['B']);

// 垃圾输入不应乱选
eq('空答案不选', S.resolveChoice('', opts4, 'single'), []);
eq('无选项不选', S.resolveChoice('A', [], 'single'), []);
eq('乱码答案不乱选', S.resolveChoice('???', opts4, 'single'), []);

/* ================================================================== *
 * 5. 提示词组装
 * ================================================================== */
console.log('\n--- 5. 提示词组装 ---');

const msgs = S.buildAiMessages([
  { id: '1', type: 'single', stem: '中国的首都是', options: opts4 },
], { course: '计算机网络', chapter: '第一章' });
eq('两条消息', msgs.length, 2);
eq('角色顺序', msgs.map((m) => m.role), ['system', 'user']);
ok('system 含 JSON 格式要求', msgs[0].content.includes('{"answers"'));
ok('user 含题干', msgs[1].content.includes('中国的首都是'));
ok('user 含选项', msgs[1].content.includes('A. 北京'));
ok('user 含课程上下文', msgs[1].content.includes('计算机网络'));
ok('选项为空时不报错', S.buildAiMessages([{ id: '1', type: 'short', stem: '简述' }], {}).length === 2);

/* ================================================================== *
 * 6. 配置合并
 * ================================================================== */
console.log('\n--- 6. 配置合并 ---');

const merged = S.mergeDeep(S.DEFAULTS, { video: { playbackRate: 3 } });
eq('覆盖指定字段', merged.video.playbackRate, 3);
eq('保留未指定字段', merged.video.autoNext, true);
eq('深层字段仍在', merged.ai.baseUrl, 'https://api.deepseek.com');
eq('不污染默认值', S.DEFAULTS.video.playbackRate, 2);
ok('空覆盖不炸', S.mergeDeep(S.DEFAULTS, null).video.autoPlay === true);

/* ================================================================== *
 * 汇总
 * ================================================================== */
console.log('\n========================================');
console.log('通过 ' + pass + ' 项，失败 ' + fail + ' 项');
if (fail) {
  console.log('\n失败明细：');
  failures.forEach((f) => console.log('  ✗ ' + f));
}
console.log('========================================\n');

process.exitCode = fail ? 1 : 0;
