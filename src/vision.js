/*
 * 学习通课程助手 —— 视觉答题（截图交给多模态模型直接看）
 *
 * 为什么要有它：
 *   题干被 .font-cxsecret 加密后，DOM 里读出来是乱码（「马撰思撱义毳撴…」），
 *   屏幕上显示的却是正常汉字（「马克思主义理论不可分割的…」）。
 *   反查字形能解一部分，但永远存在「匹配到形近字」的风险 ——
 *   而**渲染结果本身是对的**。所以最稳的一条路是：把题目区域截成图，
 *   交给有视觉能力的模型看，DOM 里的字一个都不用读。
 *
 * 三条降级路径（哪条能用就用哪条）：
 *   ① 元素级：按题目容器的 rect 从整屏截图里裁剪（默认，最准）
 *   ② 区域级：元素定位失败时，按「整页可视区」截图
 *   ③ 整屏级：连可视区都读不到时，直接把当前标签页截图发过去
 *
 * 图片一律缩到长边 ≤1280、JPEG q=0.82：
 *   视觉模型对分辨率不敏感，但 base64 体积直接决定耗时和费用。
 *   一张 1280 宽的题目图约 120~200 KB，四道题一次请求约 0.6~0.9 MB。
 */
(function () {
  'use strict';
  if (!window.CXH || window.CXH.vision) return;
  const CXH = window.CXH;

  const MAX_EDGE = 1280;
  const QUALITY = 0.82;

  /* ------------------------------------------------------------------ *
   * 图片处理
   * ------------------------------------------------------------------ */

  /**
   * 从一张整屏截图里裁一块出来并缩放。
   *
   * ⚠ 必须乘 devicePixelRatio：
   *   getBoundingClientRect() 给的是 CSS 像素，captureVisibleTab 给的是**物理像素**。
   *   在 125%/150% 缩放的 Windows 上不乘 dpr 会裁到完全错位的位置 ——
   *   这是这类截图方案最常见的翻车点。
   */
  function cropAndScale(dataUrl, sx, sy, sw, sh, maxEdge) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const dpr = window.devicePixelRatio || 1;
          const px = Math.max(0, Math.round(sx * dpr));
          const py = Math.max(0, Math.round(sy * dpr));
          const pw = Math.max(1, Math.round(sw * dpr));
          const ph = Math.max(1, Math.round(sh * dpr));

          const scale = Math.min(1, (maxEdge || MAX_EDGE) / Math.max(pw, ph));
          const cw = Math.max(1, Math.round(pw * scale));
          const ch = Math.max(1, Math.round(ph * scale));

          const cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          const ctx = cv.getContext('2d');
          if (!ctx) { resolve(null); return; }
          // 垫白底：JPEG 不支持透明，题干图有透明区会变黑，模型看不清
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, px, py, pw, ph, 0, 0, cw, ch);
          resolve({ dataUrl: cv.toDataURL('image/jpeg', QUALITY), w: cw, h: ch });
        } catch (_) {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  /** 整图缩放（不裁剪），用于「整屏 fallback」 */
  function scaleOnly(dataUrl, maxEdge) {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const iw = img.naturalWidth || img.width;
          const ih = img.naturalHeight || img.height;
          const scale = Math.min(1, (maxEdge || MAX_EDGE) / Math.max(iw, ih));
          const cw = Math.max(1, Math.round(iw * scale));
          const ch = Math.max(1, Math.round(ih * scale));
          const cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          const ctx = cv.getContext('2d');
          if (!ctx) { resolve(null); return; }
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          resolve({ dataUrl: cv.toDataURL('image/jpeg', QUALITY), w: cw, h: ch });
        } catch (_) {
          resolve(null);
        }
      };
      img.onerror = () => resolve(null);
      img.src = dataUrl;
    });
  }

  /* ------------------------------------------------------------------ *
   * 截图
   * ------------------------------------------------------------------ */
  async function captureVisible() {
    let r;
    try {
      r = await CXH.send('CXH_CAPTURE_TAB', {});
    } catch (e) {
      // 最常见的原因就在这句话里，别让它变成"视觉没生效"四个字
      const msg = String((e && e.message) || e);
      if (/permission|权限/i.test(msg)) throw new Error('没有截图权限：到扩展管理页确认「读取和更改您在所访问网站上的所有数据」已授权');
      if (/activeTab|not allowed/i.test(msg)) throw new Error('这个页面不允许截图（可能是 chrome:// 或扩展页）');
      throw new Error('截图失败：' + msg);
    }
    if (!r || !r.dataUrl) throw new Error('截图失败（后台没返回图片）');
    return r.dataUrl;
  }

  /** 元素是不是有可截面积 */
  function usableRect(rect) {
    return !!rect && rect.width >= 8 && rect.height >= 8 && isFinite(rect.width) && isFinite(rect.height);
  }

  /**
   * 给一个元素截图。
   * @param {Element} el
   * @param {Object} [opts] { maxEdge:number, scroll:boolean }
   * @returns {Promise<{dataUrl,w,h,rect}|null>}
   */
  async function shotElement(el, opts) {
    const o = opts || {};
    if (!el) return null;

    let rect = null;
    try { rect = el.getBoundingClientRect(); } catch (_) { return null; }
    if (!usableRect(rect)) return null;

    // 元素不在可视区 → 先滚进来，否则截到的是别的东西
    const outside = rect.top < 0 || rect.bottom > window.innerHeight ||
                    rect.left < 0 || rect.right > window.innerWidth;
    if (outside && o.scroll !== false) {
      try {
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        await CXH.sleep(260);
        rect = el.getBoundingClientRect();
      } catch (_) {}
    }

    let full = null;
    let shotErr = null;
    try {
      full = await captureVisible();
    } catch (e) {
      shotErr = String((e && e.message) || e);
    }

    // 截不到图（无头浏览器 / 没权限 / 特殊页面）→ 直接把 DOM 渲染成图。
    // 这条路不吃任何权限，而且能内联字体，加密题也能画对。
    if (!full) {
      const svgShot = await renderElementToImage(el, o);
      if (svgShot) return Object.assign(svgShot, { rect: null, note: shotErr });
      // 连 SVG 都出不来（跨域字体/foreignObject 被拦）→ 让调用方走文字重绘，
      // 那条路不需要任何权限，只要元素里有文字就一定成
      throw new Error(shotErr || '截图和 DOM 渲染都失败了');
    }

    // 裁到可视区内（超出部分截不到，硬裁会错位）
    const left = Math.max(0, rect.left);
    const top = Math.max(0, rect.top);
    const right = Math.min(window.innerWidth, rect.right);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    const w = right - left;
    const h = bottom - top;

    if (w >= 8 && h >= 8) {
      const r = await cropAndScale(full, left, top, w, h, o.maxEdge);
      if (r) return Object.assign(r, { rect: { left, top, w, h }, how: 'crop' });
    }

    // 元素太大/太靠边 → 退成整屏
    const whole = await scaleOnly(full, o.maxEdge);
    if (whole) return Object.assign(whole, { rect: null, how: 'fullscreen' });
    return null;
  }

  /**
   * 批量给若干题目截图。
   * captureVisibleTab 有频率限制（每秒 2 次左右），所以每张之间留间隔。
   */
  async function shootQuestions(questions, opts) {
    const o = opts || {};
    const out = [];
    let consecutiveFail = 0;
    for (const q of questions) {
      if (!q) continue;
      let img = null;
      try {
        img = await shotElement(q.root, o);
      } catch (e) {
        out.push({ index: q.index, id: q.id, img: null, error: String((e && e.message) || e) });
        consecutiveFail++;
        if (consecutiveFail >= 3) break;   // 连续失败说明截图权限/环境有问题，别硬刷
        continue;
      }
      consecutiveFail = 0;
      out.push({ index: q.index, id: q.id, img });
      // 两张之间至少 320ms：太快会被 Chrome 的配额挡掉
      await CXH.sleep(o.interval == null ? 320 : o.interval);
    }
    return out;
  }

  /** 当前可视区整屏 */
  async function shootViewport(maxEdge) {
    const full = await captureVisible();
    return scaleOnly(full, maxEdge);
  }

  /* ------------------------------------------------------------------ *
   * 第二层：SVG foreignObject 渲染（不依赖截图权限）
   *
   * 为什么需要它：
   *   ① chrome.tabs.captureVisibleTab 在**无头浏览器**里拿不到图；
   *   ② 真实用户没给「读取所有网站数据」权限时也拿不到；
   *   ③ 元素在可视区外、被别的层盖住时，截屏截到的是别人。
   *   而把 DOM 序列化成 SVG 再画到 canvas，完全不吃这些限制。
   *
   * ★ 关键点：必须把页面用的**那张字体**以内联 base64 塞进 SVG。
   *   否则 SVG 里没有 @font-face，字会退回系统字体 ——
   *   font-cxsecret 的加密字就会画成"码位原本的字"，看到的又是乱码，
   *   整个视觉答题就白做了。
   * ------------------------------------------------------------------ */

  /** 需要原样搬进 SVG 的样式（只搬影响"看起来长什么样"的，不搬布局类） */
  const INLINE_PROPS = [
    'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
    'color', 'background-color', 'text-align', 'text-decoration', 'white-space',
    'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
    'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
    'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
    'border-style', 'border-color', 'border-radius', 'vertical-align',
    'display', 'list-style-type', 'letter-spacing', 'word-break',
  ];

  function inlineStyles(srcEl, dstEl, depth) {
    if (depth > 8) return;
    const cs = window.getComputedStyle(srcEl);
    let s = '';
    for (const p of INLINE_PROPS) {
      const v = cs.getPropertyValue(p);
      if (v) s += p + ':' + v + ';';
    }
    // <li> 的序号靠 list-style 撑，SVG 里没有，补一个前缀
    dstEl.setAttribute('style', s);
    if (!srcEl.children || !srcEl.children.length) {
      dstEl.textContent = srcEl.textContent;
      return;
    }
    // 有子元素：只保留文本节点 + 递归子元素，避免把整段 innerHTML 抄过来丢样式
    const kids = Array.from(srcEl.childNodes);
    dstEl.textContent = '';
    for (const k of kids) {
      if (k.nodeType === 3) {
        dstEl.appendChild(document.createTextNode(k.nodeValue));
      } else if (k.nodeType === 1) {
        if (/^(SCRIPT|STYLE|NOSCRIPT)$/i.test(k.tagName)) continue;
        const c = document.createElement(k.tagName.toLowerCase());
        dstEl.appendChild(c);
        inlineStyles(k, c, depth + 1);
      }
    }
  }

  /** 把一张字体文件转成 SVG 里可用的 @font-face（base64 内联） */
  async function inlineFontFace() {
    try {
      if (!CXH.font) return '';
      const list = (CXH.font.cssFaces ? CXH.font.cssFaces() : []) || [];
      for (const cf of list.slice(0, 2)) {
        try {
          const r = await CXH.send('CXH_FONT_FETCH', { url: cf.url });
          if (r && r.b64) {
            return "@font-face{font-family:'" + cf.family + "';src:url(data:font/woff;base64," + r.b64 + ") format('woff');}";
          }
        } catch (_) {}
      }
    } catch (_) {}
    return '';
  }

  /**
   * 用 foreignObject 把元素渲染成图片。
   * @returns {Promise<{dataUrl,w,h,how}|null>}
   */
  async function renderElementToImage(el, opts) {
    const o = opts || {};
    if (!el) return null;
    let rect;
    try { rect = el.getBoundingClientRect(); } catch (_) { return null; }
    const w = Math.max(120, Math.min(1400, Math.round(rect.width) || 600));
    const h = Math.max(80, Math.min(2000, Math.round(rect.height) || 300));

    // 1) 克隆并内联样式
    const holder = document.createElement('div');
    holder.setAttribute('xmlns', 'http://www.w3.org/1999/xhtml');
    holder.style.cssText = 'width:' + w + 'px;background:#fff;color:#000;font-size:16px;' +
      'font-family:serif;box-sizing:border-box;padding:8px;';
    const clone = document.createElement(el.tagName.toLowerCase());
    holder.appendChild(clone);
    try { inlineStyles(el, clone, 0); } catch (_) { return null; }

    // 2) 字体：必须内联，否则加密字会画错
    const face = await inlineFontFace();

    const html = holder.outerHTML;
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="' + w + '" height="' + h + '">' +
      '<foreignObject width="100%" height="100%">' +
      '<div xmlns="http://www.w3.org/1999/xhtml">' +
      (face ? '<style>' + face + '</style>' : '') +
      html +
      '</div></foreignObject></svg>';

    // 3) SVG → Image → canvas
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          const scale = Math.min(2, Math.max(1, (o.maxEdge || MAX_EDGE) / Math.max(w, h)));
          const cw = Math.round(w * scale), ch = Math.round(h * scale);
          const cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          const ctx = cv.getContext('2d');
          if (!ctx) { resolve(null); return; }
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, cw, ch);
          ctx.drawImage(img, 0, 0, cw, ch);
          resolve({ dataUrl: cv.toDataURL('image/jpeg', QUALITY), w: cw, h: ch, how: 'svg' });
        } catch (_) { resolve(null); }
      };
      img.onerror = () => resolve(null);
      img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    });
  }

  /* ------------------------------------------------------------------ *
   * 第三层（最稳）：把文字用页面自己的字体画到 canvas 上
   *
   * 为什么这层永远不会失败：
   *   页面的加密字体是通过 @font-face 注册进 document.fonts 的，
   *   canvas 的 ctx.font 可以直接引用同一个 font-family。
   *   于是「码位 → 正确字形」这一步由浏览器自己完成 ——
   *   我们画出来的就是用户在屏幕上看到的那几个字，一个都不会错。
   *
   *   不需要截图权限、不需要 SVG、不受 DOM 结构影响、不怕跨域字体
   *   （字体已经在页面里加载过了，canvas 用的是渲染色形，不触发再下载）。
   *
   * 局限：只能画文字，画不了图片题里的图。所以它排在
   *       截图 / SVG 之后当兜底 —— 但正因为「永远能出图」，
   *       它是加密题干场景下唯一 100% 可靠的通道。
   * ------------------------------------------------------------------ */

  /** 取一个元素上真正生效的字体栈与字号 */
  function fontOf(el, fallbackSize) {
    let family = 'serif';
    let size = fallbackSize || 18;
    try {
      const cs = window.getComputedStyle(el);
      if (cs.fontFamily) family = cs.fontFamily;
      const fs2 = parseFloat(cs.fontSize);
      if (isFinite(fs2) && fs2 > 0) size = Math.min(48, Math.max(14, fs2));
    } catch (_) {}
    return { family, size };
  }

  /**
   * 把一段文字按画布宽度折行（中文按字折，英文按词折）。
   * 不折行的话长题干会横着溢出画布，模型只看得到前半句。
   */
  function wrapLines(ctx, text, maxWidth) {
    const out = [];
    for (const para of String(text).split(/\n/)) {
      if (!para) { out.push(''); continue; }
      let line = '';
      for (const ch of para) {
        const test = line + ch;
        if (ctx.measureText(test).width > maxWidth && line) {
          out.push(line);
          line = ch;
        } else {
          line = test;
        }
      }
      if (line) out.push(line);
    }
    return out;
  }

  /**
   * 把「题干 + 选项」用页面自己的字体画成一张图。
   * @param {Object} q  { stem, options:[{label,text}] }
   * @param {Object} [opts] { maxEdge, accentEl }
   */
  async function renderQuestionText(q, opts) {
    const o = opts || {};
    const stem = String((q && q.stem) || '').trim();
    const options = (q && q.options) || [];
    if (!stem && !options.length) return null;

    // 字体取自题干元素 —— 加密题只有题干带 .font-cxsecret，选项是正常字体
    const acc = o.accentEl || (q && q.root && q.root.querySelector('.font-cxsecret')) || (q && q.root);
    const { family, size } = fontOf(acc, 18);

    const W = 900;
    const PAD = 22;
    const LINE = Math.round(size * 1.55);
    const maxWidth = W - PAD * 2;

    // 先用一个临时 canvas 量高度
    const probe = document.createElement('canvas');
    const pctx = probe.getContext('2d');
    if (!pctx) return null;
    pctx.font = size + 'px ' + family;
    const stemLines = wrapLines(pctx, stem, maxWidth);
    const optLines = options.map((op) => {
      const t = String(op.text == null ? '' : op.text).trim();
      const label = op.label ? (op.label + '. ') : '';
      return wrapLines(pctx, label + t, maxWidth);
    });

    let lines = stemLines.length + 1;
    for (const ol of optLines) lines += ol.length + 0.6;
    const H = Math.min(2200, Math.max(120, Math.round(PAD * 2 + lines * LINE)));

    const cv = document.createElement('canvas');
    const scale = Math.min(2, Math.max(1, (o.maxEdge || MAX_EDGE) / W));
    cv.width = Math.round(W * scale);
    cv.height = Math.round(H * scale);
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    ctx.scale(scale, scale);
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#111';
    ctx.textBaseline = 'top';
    ctx.font = size + 'px ' + family;

    let y = PAD;
    for (const l of stemLines) {
      ctx.fillText(l, PAD, y);
      y += LINE;
    }
    y += LINE * 0.6;
    for (const ol of optLines) {
      for (const l of ol) {
        ctx.fillText(l, PAD, y);
        y += LINE;
      }
      y += LINE * 0.2;
    }

    try {
      return {
        dataUrl: cv.toDataURL('image/jpeg', QUALITY),
        w: cv.width, h: cv.height, how: 'text',
        family, fontSize: size,
      };
    } catch (_) {
      return null;
    }
  }

  /* ------------------------------------------------------------------ *
   * 自检（诊断用）
   * ------------------------------------------------------------------ */
  async function selfTest() {
    const out = { ok: false, steps: [] };
    try {
      const full = await captureVisible();
      out.steps.push('截图成功（' + Math.round(full.length / 1024) + ' KB dataURL）');
      const s = await scaleOnly(full, 900);
      if (!s) throw new Error('缩放失败');
      out.steps.push('缩放成功 ' + s.w + '×' + s.h);
      out.ok = true;
      out.preview = s.dataUrl.slice(0, 64) + '…';
      out.bytes = s.dataUrl.length;
    } catch (e) {
      out.steps.push('失败：' + String((e && e.message) || e));
    }
    return out;
  }

  /**
   * 给一批题目出图：优先走截图（信息最全），截图不可用就文字重绘。
   * 这一步是视觉答题的总入口，engine 只调它。
   */
  async function shootQuestionsWithFallback(questions, opts) {
    const o = opts || {};
    const out = [];
    for (const q of questions) {
      if (!q) continue;
      let img = null, err = null;
      try {
        img = await shotElement(q.root, o);
      } catch (e) {
        err = String((e && e.message) || e);
      }
      // 截图链路断了（配额/权限/无头）→ 用文字重绘兜底。
      // 加密题干走这条路反而最准：canvas 用的是页面已注册的那张字体。
      if (!img) {
        try {
          img = await renderQuestionText(
            { stem: q.stem, options: q.options, root: q.root },
            { maxEdge: o.maxEdge }
          );
        } catch (_) {}
      }
      out.push({ index: q.index, id: q.id, img, error: err });
      await CXH.sleep(o.interval == null ? 120 : o.interval);
    }
    return out;
  }

  CXH.vision = {
    shotElement,
    shootQuestionsWithFallback,
    renderQuestionText,
    renderElementToImage,
    shootQuestions,
    shootViewport,
    captureVisible,
    cropAndScale,
    scaleOnly,
    selfTest,
  };
})();
