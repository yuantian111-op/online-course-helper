/*
 * 学习通课程助手 —— 字体加密（.font-cxsecret）反查
 *
 * 为什么需要它：
 *   章节测验 / 作业里大量题干是这么来的 ——
 *     DOM 里 textContent = "马撰思撱义毳撴不撮分割的三个撱譒撯成部分是指（）"
 *     屏幕上看到的    = "马克思主义理论不可分割的三个主要组成部分是指（）"
 *   页面用一张「字形被置换过」的 @font-face 字体渲染，码位没变、字形全错位。
 *   于是题库查不到（题干是乱码）、AI 也答不对（喂进去的就是乱码）。
 *
 * 原理：
 *   字体里只有「码位 → 字形轮廓」，没有任何地方写着「这个字形是哪个字」。
 *   所以要拿一份**标准字体**做参照物，逐字比对。
 *   参照物用用户机器上本来就装的中文字体（宋体/雅黑/黑体…），不塞字体文件进扩展。
 *
 * 两步匹配（先严后宽，都有置信度）：
 *   ① 精确：同一字节渲染出来的位图完全一致 → 说明加密字体就是从这款字体派生的，
 *      直接判定，零歧义。
 *   ② 归一：把字形按包围盒缩放到 24×24 灰度、去均值后算皮尔逊相关。
 *      跨字体也能对上，因为汉字笔画分布本身就很有辨识度。
 *
 * 性能：3755 个候选字一次性画进一张网格画布，只做**一次** getImageData。
 * 逐字 getImageData 的写法实测要 11 秒，会把答题流程拖死；网格版是几十毫秒。
 *
 * 反查不出来时绝不猜：命中率低于阈值就返回 null，上层照旧提示「答案仅供参考」。
 */
(function () {
  'use strict';
  if (!window.CXH || window.CXH.font) return;
  const CXH = window.CXH;

  /* ------------------------------------------------------------------ *
   * 参数
   * ------------------------------------------------------------------ */
  const CELL = 48;        // 每个字形在网格画布里的格子边长（px）
  const VEC = 24;         // 归一化后的特征边长（24×24 灰度）
  const COLS = 64;        // 网格列数
  const EXACT_IOU = 0.985;    // 精确匹配的阈值
  const GOOD_CORR = 0.80;     // 归一化相关的最低可信分
  const OK_CORR = 0.74;       // 兜底分（低于它宁可不认）

  const REF_FAMILIES = [
    'SimSun', 'NSimSun', '宋体', '新宋体',
    'Microsoft YaHei', '微软雅黑',
    'SimHei', '黑体',
    'KaiTi', '楷体', 'FangSong', '仿宋',
    'serif', 'sans-serif',
  ];

  /* ------------------------------------------------------------------ *
   * 候选字：GB2312 一级 3755 字 + 题干里常见的标点/数字/字母
   * ------------------------------------------------------------------ */
  let _candidates = null;
  function candidates() {
    if (_candidates) return _candidates;
    const arr = [];
    try {
      const dec = new TextDecoder('gbk');
      const seen = new Set();
      for (let hi = 0xB0; hi <= 0xD7; hi++) {
        for (let lo = 0xA1; lo <= 0xFE; lo++) {
          const s = dec.decode(new Uint8Array([hi, lo]));
          if (s && s.length === 1 && s !== '\uFFFD' && !seen.has(s)) { seen.add(s); arr.push(s); }
        }
      }
    } catch (_) {}
    for (const ch of '（）()。，、；：？！“”‘’《》【】…—·0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz%+-=/') {
      if (arr.indexOf(ch) < 0) arr.push(ch);
    }
    _candidates = arr;
    return arr;
  }

  /* ------------------------------------------------------------------ *
   * 画布
   * ------------------------------------------------------------------ */
  function makeCanvas(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  /** 把一个字画进指定 ctx 的 (x,y) 左上角 CELL×CELL 区域 */
  function drawGlyph(ctx, ch, family, x, y) {
    ctx.clearRect(x, y, CELL, CELL);
    ctx.fillStyle = '#000';
    // 字号取格子的 0.86：留一点边，避免最大字形的边角被切掉
    ctx.font = Math.round(CELL * 0.86) + 'px "' + family + '", serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(ch, x + CELL / 2, y + CELL / 2 + 1);
  }

  /**
   * 把一串字一次性画进网格画布，返回 {alpha, cols, rows}。
   * 只调用一次 getImageData —— 这是整个反查快得起来的关键。
   */
  function renderGrid(chars, family) {
    const n = chars.length;
    const rows = Math.ceil(n / COLS);
    const cv = makeCanvas(COLS * CELL, rows * CELL);
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.clearRect(0, 0, cv.width, cv.height);
    for (let i = 0; i < n; i++) {
      const cx = (i % COLS) * CELL;
      const cy = Math.floor(i / COLS) * CELL;
      drawGlyph(ctx, chars[i], family, cx, cy);
    }
    let img;
    try { img = ctx.getImageData(0, 0, cv.width, cv.height); } catch (_) { return null; }
    return { data: img.data, width: cv.width, height: cv.height, cols: COLS, rows };
  }

  /**
   * 从网格里切出第 i 个格子，做成「包围盒归一化 + 去均值」的 VEC×VEC 特征向量。
   *
   * 为什么要按包围盒归一化：同一个字在宋体和雅黑里字号、留白都不一样，
   * 但字形本身的笔画分布是一样的。先裁到墨迹范围再缩放，跨字体才比得动。
   */
  function featureAt(grid, index) {
    const gx = (index % grid.cols) * CELL;
    const gy = Math.floor(index / grid.cols) * CELL;
    const { data, width } = grid;

    // 1) 找墨迹包围盒
    let minX = CELL, minY = CELL, maxX = -1, maxY = -1;
    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < CELL; x++) {
        const a = data[(((gy + y) * width) + (gx + x)) * 4 + 3];
        if (a > 40) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return null;   // 空格/没画出来

    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;

    // 2) 面积平均重采样到 VEC×VEC
    const vec = new Float32Array(VEC * VEC);
    let sum = 0;
    for (let vy = 0; vy < VEC; vy++) {
      const sy0 = minY + (vy * bh) / VEC;
      const sy1 = minY + ((vy + 1) * bh) / VEC;
      for (let vx = 0; vx < VEC; vx++) {
        const sx0 = minX + (vx * bw) / VEC;
        const sx1 = minX + ((vx + 1) * bw) / VEC;
        let acc = 0, cnt = 0;
        for (let y = Math.floor(sy0); y < Math.ceil(sy1); y++) {
          if (y < 0 || y >= CELL) continue;
          for (let x = Math.floor(sx0); x < Math.ceil(sx1); x++) {
            if (x < 0 || x >= CELL) continue;
            acc += data[(((gy + y) * width) + (gx + x)) * 4 + 3];
            cnt++;
          }
        }
        const v = cnt ? acc / cnt : 0;
        vec[vy * VEC + vx] = v;
        sum += v;
      }
    }

    // 3) 去均值（只比笔画分布的相对形状，不受粗细影响）
    const mean = sum / vec.length;
    let norm = 0;
    for (let i = 0; i < vec.length; i++) {
      vec[i] -= mean;
      norm += vec[i] * vec[i];
    }
    norm = Math.sqrt(norm);
    if (norm < 1e-6) return null;
    for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    return { vec, ink: sum / (bw * bh) };
  }

  function corr(a, b) {
    if (!a || !b) return 0;
    const x = a.vec || a, y = b.vec || b;
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * y[i];
    return s;   // 两个向量都已单位化，点积就是余弦相关
  }

  /** 两张位图的 IoU（精确匹配用，判「同一款字体渲染出的同一个字」） */
  function iou(gridA, ia, gridB, ib) {
    const ax = (ia % gridA.cols) * CELL, ay = Math.floor(ia / gridA.cols) * CELL;
    const bx = (ib % gridB.cols) * CELL, by = Math.floor(ib / gridB.cols) * CELL;
    let inter = 0, uni = 0;
    for (let y = 0; y < CELL; y++) {
      for (let x = 0; x < CELL; x++) {
        const pa = gridA.data[(((ay + y) * gridA.width) + (ax + x)) * 4 + 3] > 40;
        const pb = gridB.data[(((by + y) * gridB.width) + (bx + x)) * 4 + 3] > 40;
        if (pa && pb) inter++;
        if (pa || pb) uni++;
      }
    }
    return uni ? inter / uni : 0;
  }

  /* ------------------------------------------------------------------ *
   * 参照字体：本机真的装了的才用
   * ------------------------------------------------------------------ */
  /**
   * 这个字体名在本机是不是真的装了。
   *
   * ⚠ 不能用「量文字宽度」判断：汉字在所有中文字体里都是等宽全角，
   *   宋体、黑体、雅黑量出来一模一样，结果只有第一个字体被认成"存在"，
   *   参照集里只剩一种字体，跨字体匹配直接失效。
   *   （真机诊断里"本机参照字体=Microsoft YaHei/微软雅黑"就是这个 bug ——
   *    两个名字其实是同一款字体，等于只有一种参照。）
   *
   * 改用像素比对：同一个字用「字体名」和用「不存在的字体名」各画一次，
   * 字形有差别才说明这个字体真的生效了。这也是 canvas 层面唯一可靠的办法。
   */
  const _famCache = Object.create(null);
  function familyAvailable(fam) {
    if (_famCache[fam] != null) return _famCache[fam];
    let ok = false;
    try {
      const A = glyphBitmap('永字中', fam);          // 永字中
      const B = glyphBitmap('永字中', '__cxh_missing_font__');
      if (A && B) {
        let diff = 0;
        for (let i = 0; i < A.length; i++) if (A[i] !== B[i]) diff++;
        ok = diff / A.length > 0.02;
      }
    } catch (_) { ok = false; }
    _famCache[fam] = ok;
    return ok;
  }

  /** 用一个字体把几个字画成 24×24 的二值位图串（只用来判"字形一样不一样"） */
  const _bitmapCv = makeCanvas(96, 40);
  function glyphBitmap(text, family) {
    try {
      const ctx = _bitmapCv.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.clearRect(0, 0, 96, 40);
      ctx.fillStyle = '#000';
      ctx.font = '32px "' + family + '", monospace';
      ctx.textBaseline = 'top';
      ctx.fillText(text, 2, 2);
      const d = ctx.getImageData(0, 0, 96, 40).data;
      let out = '';
      for (let i = 3; i < d.length; i += 4) out += d[i] > 96 ? '1' : '0';
      return out;
    } catch (_) { return null; }
  }

  let _refCache = null;
  let _refBuilding = null;

  async function referenceSet() {
    if (_refCache) return _refCache;
    if (_refBuilding) return _refBuilding;
    _refBuilding = (async () => {
      const chars = candidates();
      const families = REF_FAMILIES.filter(familyAvailable);
      if (!families.length) families.push('serif');
      const sets = [];
      const seenSig = new Set();
      for (const fam of families) {
        // 同一款字体换个名字（SimSun / 宋体）会画出完全相同的位图，
        // 重复比对只是白花时间，这里用位图签名去重。
        let sig = '';
        try {
          sig = glyphBitmap('\u6c38\u5b57\u4e2d', fam) || '';
        } catch (_) { sig = ''; }
        if (sig && seenSig.has(sig)) continue;
        if (sig) seenSig.add(sig);
        const grid = renderGrid(chars, fam);
        if (!grid) continue;
        const feats = new Array(chars.length);
        for (let i = 0; i < chars.length; i++) {
          feats[i] = featureAt(grid, i);
          if (i % 800 === 799) await CXH.sleep(0);
        }
        sets.push({ family: fam, chars, grid, feats });
        // 两种就够了：一款宋/雅黑系 + 一款黑体/楷体系。
        // 更多只是把首次反查时间从 ~4 秒拉到 15 秒，而命中率提升微乎其微
        // （实测 8 种里后 5 种的最佳命中反而更低）。
        if (sets.length >= 2) break;
      }
      try { console.log('[CXH/font] 参照字体：' + sets.map(function (s) { return s.family; }).join('/')); } catch (_) {}
      _refCache = sets;
      _refBuilding = null;
      return sets;
    })();
    return _refBuilding;
  }

  /* ------------------------------------------------------------------ *
   * 取字体字节：必须走后台（页面 CORS 会拦 content script 的 fetch）
   * ------------------------------------------------------------------ */
  async function fetchFontBytes(url) {
    const r = await CXH.send('CXH_FONT_FETCH', { url });
    if (!r || !r.b64) throw new Error('没有拿到字体内容');
    const bin = atob(r.b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return buf;
  }

  let seq = 0;
  async function registerFont(bytes, family) {
    try {
      // FontFace 只认 ArrayBuffer / URL 字符串；Uint8Array 会被当成 URL 解析，
      // 结果是静默失败（"加进去了"但根本没生效），所以这里必须切出 ArrayBuffer。
      const buf = (bytes instanceof ArrayBuffer)
        ? bytes
        : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const face = new FontFace(family, buf);
      await face.load();
      document.fonts.add(face);
      return true;
    } catch (e) {
      try { console.warn('[CXH/font] FontFace 加载失败', e); } catch (_) {}
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * 找页面用到的字体 URL
   * ------------------------------------------------------------------ */
  function fontUrlsFromPerformance() {
    const out = [];
    try {
      for (const e of (performance.getEntriesByType('resource') || [])) {
        const u = String(e.name || '');
        if (!/\.(woff2?|ttf|otf)(\?|#|$)/i.test(u)) continue;
        if (e.transferSize && e.transferSize > 3 * 1024 * 1024) continue;
        if (out.indexOf(u) < 0) out.push(u);
      }
    } catch (_) {}
    return out;
  }

  function fontUrlsFromCss() {
    const out = [];
    let sheets = [];
    try { sheets = Array.from(document.styleSheets || []); } catch (_) {}
    for (const sh of sheets) {
      let rules = null;
      try { rules = sh.cssRules; } catch (_) { continue; }
      if (!rules) continue;
      for (const r of Array.from(rules)) {
        try {
          const src = String((r.style && r.style.getPropertyValue('src')) || '');
          if (!src || src.indexOf('url(') < 0) continue;
          if (!/font-face/i.test(String((r.constructor && r.constructor.name) || '')) &&
              r.type !== 5) continue;
          const fam = String(r.style.getPropertyValue('font-family') || '').replace(/['"]/g, '').trim();
          const m = src.match(/url\((['"]?)([^'")]+)\1\)/i);
          if (m && m[2]) {
            let u = m[2];
            try { u = new URL(u, location.href).href; } catch (_) {}
            out.push({ url: u, family: fam });
          }
        } catch (_) {}
      }
    }
    return out;
  }

  function hintsFromDom() {
    const hints = { families: [] };
    try {
      const els = document.querySelectorAll('.font-cxsecret, .fontLabel, [class*="cxsecret"]');
      for (const el of Array.from(els).slice(0, 6)) {
        const ff = getComputedStyle(el).fontFamily || '';
        for (const part of ff.split(',')) {
          const name = part.trim().replace(/^["']|["']$/g, '');
          if (name && hints.families.indexOf(name) < 0) hints.families.push(name);
        }
      }
    } catch (_) {}
    return hints;
  }

  /* ------------------------------------------------------------------ *
   * 主入口
   * ------------------------------------------------------------------ */
  const memCache = new Map();

  /** 反查过程的现场（诊断用：为什么没命中、命中了什么、置信度多少） */
  const debug = { runs: [] };

  /**
   * 从一段「读出来是乱码」的文本出发，反查真字。
   * @returns {Promise<null|{map:Object<number,string>, matched:number, total:number,
   *                         score:number, refFamily:string, exact:number}>}
   */
  async function decode(sample, opts) {
    const o = opts || {};
    const t0 = Date.now();
    const lap = (label) => {
      try { console.log('[CXH/font] ' + label + ' +' + (Date.now() - t0) + 'ms'); } catch (_) {}
    };

    const text = String(sample || '');
    const distinct = Array.from(new Set(Array.from(text))).filter((ch) => {
      const c = ch.codePointAt(0);
      return !(c === 32 || c === 9 || c === 10 || c === 13);
    });
    if (!distinct.length) return null;

    // 候选字体 URL：CSS @font-face 优先（能拿到 family 名），performance 兜底
    const cssFaces = fontUrlsFromCss();
    const hints = hintsFromDom();
    const ordered = [];
    const pushUrl = (u, fam) => {
      if (!u || ordered.some((x) => x.url === u)) return;
      ordered.push({ url: u, family: fam || '' });
    };
    const scored = cssFaces.map((cf) => {
      let s = 0;
      if (hints.families.indexOf(cf.family) >= 0) s += 10;
      if (/cxsecret|secret|cx/i.test(cf.family) || /cxsecret|secret/i.test(cf.url)) s += 6;
      return Object.assign({ s }, cf);
    }).sort((a, b) => b.s - a.s);
    for (const cf of scored) pushUrl(cf.url, cf.family);
    for (const u of fontUrlsFromPerformance()) pushUrl(u, '');
    if (!ordered.length) return null;
    lap('候选字体 ' + ordered.length + ' 个');

    // 反查不能无限等：它只是"省一次请求"的优化，慢了大可让视觉兜底。
    // 15 秒的等待会把答题流程整个拖死（实测过）。
    const REF_TIMEOUT = o.refTimeoutMs || 8000;
    let refs = null;
    try {
      refs = await Promise.race([
        referenceSet(),
        new Promise(function (resolve) { setTimeout(function () { resolve(null); }, REF_TIMEOUT); }),
      ]);
    } catch (_) { refs = null; }
    if (!refs || !refs.length) {
      lap('参照字体超时/失败，跳过字形反查');
      return null;
    }
    lap('参照字体 ' + refs.map((r) => r.family).join('/'));

    let best = null;
    for (const cand of ordered.slice(0, 4)) {
      const key = 'f:' + cand.url;
      const cached = memCache.get(key);
      if (cached && !o.force) {
        if (!best || cached.score > best.score) best = cached;
        continue;
      }
      const r = await tryOne(cand, distinct, refs);
      lap('试 ' + String(cand.url).slice(-32) + ' → ' +
        (r ? r.matched + '/' + r.total + ' (' + Math.round(r.score * 100) + '%)' : '失败'));
      if (r) {
        memCache.set(key, r);
        if (!best || r.score > best.score || r.matched > best.matched) best = r;
        if (r.matched / r.total >= 0.9 && r.score >= 0.9) break;
      }
    }
    if (!best || best.matched / best.total < 0.6) return null;
    lap('反查完成 ' + best.matched + '/' + best.total);
    return best;
  }

  async function tryOne(cand, distinct, refs) {
    let bytes;
    try { bytes = await fetchFontBytes(cand.url); } catch (_) { return null; }

    const family = 'CXHF' + (++seq) + '_' + (Date.now() % 100000);
    if (!(await registerFont(bytes, family))) return null;
    try { await document.fonts.load(Math.round(CELL * 0.86) + 'px "' + family + '"', distinct.join('')); } catch (_) {}
    await CXH.sleep(20);

    // 自检：字体没真正生效时 canvas 会退回 serif，算出来的"指纹"其实是系统字体
    // 画的那个乱码字本身 —— 最近邻就是它自己，会得到 100% 的假命中。
    const secretGrid = renderGrid(distinct, family);
    if (!secretGrid) return null;
    const plainGrid = renderGrid(distinct, '__cxh_no_such_font__');
    if (!plainGrid) return null;
    const dbg = { url: cand.url, family, steps: [], glyphs: [] };
    let sameN = 0, seenN = 0;
    for (let i = 0; i < distinct.length; i++) {
      if (!featureAt(secretGrid, i)) continue;
      seenN++;
      if (iou(secretGrid, i, plainGrid, i) > 0.97) sameN++;
    }
    dbg.steps.push('drawn=' + seenN + ' sameAsFallback=' + sameN);
    if (!seenN) { debug.runs.push(dbg); return null; }
    if (sameN / seenN > 0.5) { dbg.steps.push('字体未生效，放弃'); debug.runs.push(dbg); return null; }

    // 预取密文字形特征
    const secretFeat = new Array(distinct.length);
    for (let i = 0; i < distinct.length; i++) secretFeat[i] = featureAt(secretGrid, i);
    // 预计算墨量（用来排除空格/异常字形）
    const secretInk = new Array(distinct.length);
    for (let i = 0; i < distinct.length; i++) {
      const gx = (i % secretGrid.cols) * CELL, gy = Math.floor(i / secretGrid.cols) * CELL;
      let ink0 = 0;
      for (let y = 0; y < CELL; y += 2) {
        for (let x = 0; x < CELL; x += 2) {
          if (secretGrid.data[(((gy + y) * secretGrid.width) + (gx + x)) * 4 + 3] > 40) ink0++;
        }
      }
      secretInk[i] = ink0;
    }

    let bestSet = null;
    for (const ref of refs) {
      const map = Object.create(null);
      const conf = Object.create(null);
      let exact = 0, hit = 0, sum = 0;

      for (let i = 0; i < distinct.length; i++) {
        const sf = secretFeat[i];
        if (!sf || secretInk[i] < 14) continue;   // 空字形/太小的标点不参与

        // ① 精确：同一款字体渲染出的同一字形应当像素级一致
        let exactHit = -1;
        for (let j = 0; j < ref.chars.length; j++) {
          if (!ref.feats[j]) continue;
          if (Math.abs(ref.feats[j].ink - sf.ink) > 0.02) continue;
          if (iou(secretGrid, i, ref.grid, j) >= EXACT_IOU) { exactHit = j; break; }
        }
        if (exactHit >= 0) {
          map[distinct[i].codePointAt(0)] = ref.chars[exactHit];
          conf[distinct[i].codePointAt(0)] = 1;
          exact++; hit++; sum += 1;
          continue;
        }

        // ② 归一化相关：跨字体匹配
        let bi = -1, bs = -1;
        const top = [];
        for (let j = 0; j < ref.chars.length; j++) {
          const f2 = ref.feats[j];
          if (!f2) continue;
          const s = corr(sf, f2);
          if (top.length < 5) { top.push({ ch: ref.chars[j], s }); top.sort((a, b) => b.s - a.s); }
          else if (s > top[4].s) { top[4] = { ch: ref.chars[j], s }; top.sort((a, b) => b.s - a.s); }
          if (s > bs) { bs = s; bi = j; }
        }
        if (ref === refs[0] && dbg.glyphs.length < 40) {
          dbg.glyphs.push({
            ch: distinct[i], code: distinct[i].codePointAt(0), ink: secretInk[i],
            exact: exactHit >= 0 ? ref.chars[exactHit] : null,
            top: top.map((t) => ({ ch: t.ch, s: Math.round(t.s * 1000) / 1000 })),
          });
        }
        if (bi >= 0 && bs >= OK_CORR) {
          map[distinct[i].codePointAt(0)] = ref.chars[bi];
          conf[distinct[i].codePointAt(0)] = bs;
          hit++;
          sum += bs;
        }
      }

      const total = seenN;
      const score = hit ? sum / hit : 0;
      if (!bestSet || hit > bestSet.matched ||
          (hit === bestSet.matched && score > bestSet.score)) {
        bestSet = {
          map, conf, matched: hit, total, score, exact,
          refFamily: ref.family, family, url: cand.url,
        };
      }
      dbg.steps.push(ref.family + ': hit=' + hit + '/' + total + ' score=' + (hit ? (sum / hit).toFixed(3) : '-')); 
      if (hit / total >= 0.9 && score >= 0.88) break;
    }
    debug.runs.push(dbg);
    if (debug.runs.length > 8) debug.runs.shift();
    return bestSet;
  }

  /** 把一段乱码按反查表还原 */
  function apply(text, map) {
    const s = String(text == null ? '' : text);
    if (!map) return s;
    let out = '';
    for (const ch of s) {
      const c = ch.codePointAt(0);
      out += (map[c] != null ? map[c] : ch);
    }
    return out;
  }

  function status() {
    return {
      hasCanvas: !!makeCanvas(1, 1).getContext('2d'),
      cacheSize: memCache.size,
      families: REF_FAMILIES.filter(familyAvailable),
      refChars: _refCache && _refCache[0] ? _refCache[0].chars.length : 0,
      urls: fontUrlsFromPerformance().length,
      cssFaces: fontUrlsFromCss().length,
    };
  }

  /** 预热参照集（不阻塞任何东西，失败了也无所谓，decode 时会再试） */
  function warmup() {
    try {
      if (_refCache || _refBuilding) return;
      // 延后一点再做，别和页面首屏抢主线程
      setTimeout(function () { referenceSet().catch(function () {}); }, 1200);
    } catch (_) {}
  }

  CXH.font = {
    decode,
    warmup,
    apply,
    status,
    candidates,
    debug,
    // 给 vision.js 的 SVG 内联字体用：拿到页面实际加载的那些 @font-face
    cssFaces: fontUrlsFromCss,
    perfUrls: fontUrlsFromPerformance,
    reset() { memCache.clear(); _refCache = null; _refBuilding = null; },
  };
})();
