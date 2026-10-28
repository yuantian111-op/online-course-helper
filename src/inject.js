/*
 * 学习通课程助手 —— 页面主世界（MAIN world）注入脚本
 *
 * 为什么必须跑在 MAIN world：
 *   - `ans.VideoJs` / `Ext.getCmp` / `mArg` / `window.videojs` 都挂在页面自己的
 *     window 上，隔离世界的 content script 完全看不到
 *   - 弹题的答案校验接口要带着**页面域的 cookie** 去请求，只能在这里发
 *
 * 通信：content script 用 window.postMessage({__cxh:'call', id, action, args})
 *       本文件回 {__cxh:'reply', id, result|error}
 *
 * 注意：本文件在所有 frame、document_start 运行，并且会改页面原型链。
 * 所有改动都必须包 try/catch —— 注入脚本把页面搞崩，比不生效严重得多。
 */
(function () {
  'use strict';
  if (window.__cxhInject) return;
  window.__cxhInject = true;

  /* ------------------------------------------------------------------ *
   * 运行状态（可由隔离世界的 content script 通过 configure 动态改）
   * ------------------------------------------------------------------ */
  const state = {
    antiBlur: true,          // 屏蔽鼠标移出/切窗口导致的暂停
    killPause: false,        // 把 pause() 变成空操作（比较霸道，默认关）
    forcedRate: 0,           // 强制倍速，0 = 不干预
    hooked: false,           // 是否已经挂上 ans.VideoJs.params2VideoOpt
    hookedVia: '',           // params2VideoOpt | instances
    ansHookImpossible: false,// 页面对 params2VideoOpt 做了 defineProperty(writable:false)
    videojsHooked: false,    // 是否已接管 videojs 工厂
    extDefineHooked: false,  // 是否已接管 Ext.define
    extDefinePatched: false, // 是否在页面冻结前包住了 ans.VideoJs.params2VideoOpt
    cookieGuarded: false,    // 是否已屏蔽 videojs_id 多标签互斥 cookie
    pauseBlocked: 0,         // 后台时拦下了多少次平台发起的 pause()
    blockedPlugins: [],      // 被拆掉的限制插件
    hookWhy: null,           // 挂钩失败时的现场（诊断报告用）
    patchedEvents: [],       // 记录我们拦过哪些事件，便于诊断
  };

  const log = (...a) => {
    try { console.log('%c[CXH/page]', 'color:#8b5cf6', ...a); } catch (_) {}
  };

  /**
   * 只有播放器/音频 iframe 才需要做 Ext/videojs 拦截。
   * 课程页 studentstudy、目录页 cards 也有 Ext，如果在它们初始化 Ext 的过程中
   * 去包 Ext.define / 给 window.Ext 装 setter，可能把整个页面的 Ext 初始化搞坏
   * （表现就是课程页框架出来了、内容区一直不加载）。
   */
  const IS_MEDIA_FRAME = (() => {
    try { return /\/ananas\/modules\/(video|audio)\//i.test(location.href); } catch (_) { return false; }
  })();

  /* ================================================================== *
   * 一、反暂停：只掐鼠标移出 + 拆 studyControl
   * ================================================================== */

  // ⚠ 只拦鼠标事件。
  // visibilitychange / blur / pagehide / freeze 绝对不能再拦：平台的心跳、
  // 进度保存、作业提交都挂在这些事件上，拦掉会让服务端看到"学习行为缺失"。
  // 真正让学习通视频"切窗口就暂停"的是 studyControl 插件（mouseout + cookie），
  // 下面用 videojs 工厂拦截 + 屏蔽 videojs_id cookie 从源头拆掉它。
  const BLOCK_MOUSE = ['mouseleave', 'mouseout'];

  function isPlayerArea(target) {
    if (!target || target.nodeType !== 1) return false;
    try {
      return !!(target.closest && target.closest(
        '.ans-attach-ct, .ans-video, .ans-video-container, #video_html5_api, ' +
        '.video-js, .videoArea, .ans-videoquiz, .ans-timelineobjects, .prism-player, .vjs-tech'
      ));
    } catch (_) {
      return false;
    }
  }

  /**
   * 本帧是不是「专门用来放播放器的帧」。
   *
   * 只有这种帧才允许把鼠标移出事件**全局**掐掉。学习通的播放器在自己的 iframe 里
   * （/ananas/modules/video/…），全局拦没有副作用；但知到是把播放器直接嵌在课程页
   * 里的，全局拦会把整个页面的鼠标交互搞死，所以那种页面只能用 isPlayerArea() 精确拦。
   */
  let playerFrame = null;
  function isPlayerFrame() {
    if (playerFrame === true) return true;
    try {
      if (/ananas\/modules\/video|videoStudy/i.test(location.href)) { playerFrame = true; return true; }
      if (document.getElementById('video_html5_api')) { playerFrame = true; return true; }
    } catch (_) {}
    return false;   // 不缓存 false —— 播放器可能是异步插进来的，下次再判
  }

  function killEvent(e) {
    try { e.stopImmediatePropagation(); } catch (_) {}
    try { e.stopPropagation(); } catch (_) {}
    // 社区脚本实证：mouseleave / mouseout 这两个必须连 preventDefault 一起给才拦得住
    try { e.preventDefault(); } catch (_) {}
  }

  function onMouseLeaveLike(e) {
    if (!state.antiBlur) return;
    // relatedTarget 为空 = 鼠标离开了整个窗口。
    // 学习通 studyControl 插件的 mouseout 处理器正是在这一下里调 player.pause()。
    if (isPlayerFrame() || isPlayerArea(e.target) || !e.relatedTarget) killEvent(e);
  }

  /* ------------------------------------------------------------------ *
   * 1.1 页面不可见时的 pause() 兜底
   *
   * ⚠ 只在 document.hidden === true 时生效 —— 不伪造可见性、不拦事件，
   * 可见状态下的暂停（用户点暂停、到时间限制、弹题）一律放行。
   * 覆盖的是"切到别的标签/最小化后平台主动 pause"这一类；
   * 如果平台弹了验证/弹题层，也不拦（那是让你处理它，不是脚本该抢的）。
   * ------------------------------------------------------------------ */
  let pauseGuardInstalled = false;
  function installPauseGuard() {
    if (pauseGuardInstalled) return;
    try {
      const origPause = HTMLMediaElement.prototype.pause;
      HTMLMediaElement.prototype.pause = function () {
        try {
          if (state.antiBlur && document.hidden && !this.ended && this.readyState > 0) {
            const layer = document.querySelector('.ans-videoquiz, .configIframe, #videoquiz-submit');
            if (!layer || !layer.getClientRects || layer.getClientRects().length === 0) {
              state.pauseBlocked++;
              return;
            }
          }
        } catch (_) {}
        return origPause.apply(this, arguments);
      };
      pauseGuardInstalled = true;
    } catch (_) {}
  }

  /** 记录哪些 DOM0 属性已经被我们改过，避免重复 defineProperty */
  const dom0Patched = {};

  function installAntiBlur() {
    // 1) 清掉已经挂上的 DOM0 鼠标句柄（只动鼠标，别碰 visibility/blur/pagehide）
    for (const t of BLOCK_MOUSE) {
      try { document['on' + t] = null; } catch (_) {}
      try { document.body && (document.body['on' + t] = null); } catch (_) {}
    }

    // 2) 捕获阶段掐断「鼠标移出播放器/移出窗口」。
    //    鼠标这两个必须**连 window 一起挂**：如果页面把监听注册在 window 的捕获阶段，
    //    而我只挂在 document 上，它会比我先跑 —— 这正是「鼠标一离开就暂停」的根因之一。
    for (const t of BLOCK_MOUSE) {
      try {
        window.addEventListener(t, onMouseLeaveLike, true);
        document.addEventListener(t, onMouseLeaveLike, true);
        state.patchedEvents.push(t);
      } catch (_) {}
    }

    // 3) 拦「之后才注册」的鼠标监听 —— 播放器是初始化时才注册的，所以这里才是主战场
    try {
      const origAdd = EventTarget.prototype.addEventListener;
      EventTarget.prototype.addEventListener = function (type, listener, opts) {
        const t = String(type || '').toLowerCase();
        const self = this;
        if (state.antiBlur && BLOCK_MOUSE.indexOf(t) >= 0 &&
            (isPlayerFrame() || (self && self.nodeType === 1 && isPlayerArea(self)))) {
          return;
        }
        return origAdd.call(this, type, listener, opts);
      };
    } catch (_) {}

    // 4) 拦 DOM0 写法（el.onmouseleave = fn）。
    //    上层拦的是 addEventListener，管不到这种直接赋值的写法。
    for (const prop of ['onmouseleave', 'onmouseout']) {
      try {
        if (dom0Patched[prop]) continue;
        const d = Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop);
        if (!d || !d.set) continue;
        Object.defineProperty(HTMLElement.prototype, prop, {
          configurable: true,
          enumerable: d.enumerable,
          get() { return d.get.call(this); },
          set(v) {
            if (state.antiBlur && v && (isPlayerFrame() || isPlayerArea(this))) return;
            return d.set.call(this, v);
          },
        });
        dom0Patched[prop] = true;
      } catch (_) {}
    }
  }

  /* ================================================================== *
   * 二、挂钩 ans.VideoJs：拆掉 studyControl 插件（失焦暂停就是它干的）
   * ================================================================== */
  /**
   * video.js 实例层面的兜底：直接把 studyControl 之类从已建好的播放器上摘掉。
   * 主路径（hook params2VideoOpt）抓不到的时候用这个。
   */
  function hookVideojsInstances() {
    let n = 0;
    try {
      const vjs = window.videojs;
      if (!vjs || typeof vjs.getPlayers !== 'function') return 0;
      const players = vjs.getPlayers();
      for (const k in players) {
        const pl = players[k];
        try {
          if (pl.options_ && pl.options_.plugins) {
            for (const key of Object.keys(pl.options_.plugins)) {
              if (/studycontrol|switchwindow|fastforward/i.test(key)) {
                delete pl.options_.plugins[key];
                n++;
              }
            }
          }
          if (pl.plugins) {
            for (const key of Object.keys(pl.plugins)) {
              if (/studycontrol|switchwindow|fastforward/i.test(key)) {
                delete pl.plugins[key];
                n++;
              }
            }
          }
        } catch (_) {}
      }
    } catch (_) {}
    return n;
  }

  /* ------------------------------------------------------------------ *
   * 2.1 接管 videojs 工厂
   *
   * 这是本文件里最可靠的一条路，原因很硬：
   *   ans.VideoJs 构造函数里就是 videojs(el, this.params2VideoOpt(params))，
   *   而 params2VideoOpt 在 videojs-ext.min.js 末尾被
   *   Object.defineProperty(..., {writable:false}) + Object.freeze 锁死了 ——
   *   真机诊断里 hooked=false 就是这个原因：我们给原型赋值会直接抛 TypeError，
   *   而且它每 120ms 抛一次，日志根本看不出根因。
   * 改从工厂拦截：在插件被应用前把 plugins.studyControl 删掉，效果一样且不会抛错。
   * ------------------------------------------------------------------ */
  const LIMITER_PLUGIN_RE = /studycontrol|switchwindow|fastforward|studyctrl/i;

  function stripLimiterPlugins(opts) {
    if (!state.antiBlur || !opts || typeof opts !== 'object' || !opts.plugins) return;
    try {
      for (const k of Object.keys(opts.plugins)) {
        if (!LIMITER_PLUGIN_RE.test(k)) continue;
        delete opts.plugins[k];
        if (state.blockedPlugins.indexOf(k) < 0) state.blockedPlugins.push(k);
      }
    } catch (_) {}
  }

  /* ------------------------------------------------------------------ *
   * 2.00 全局赋值拦截：Ext / videojs 一出现就立刻接管
   *
   * 只靠 120ms 轮询会输给「缓存命中、脚本同步跑完」的情况：
   * Ext.define('ans.VideoJs') 和随后的 Object.freeze 在同一个脚本任务里完成，
   * 定时器根本插不进去。所以在 document_start 就先在 window 上装 setter，
   * 页面执行 `var Ext = ...` / `var videojs = ...` 的那一行就会触发我们。
   * ------------------------------------------------------------------ */
  function installGlobalTrap(name, onSet) {
    try {
      const cur = window[name];
      if (cur !== undefined) {
        try { onSet(cur); } catch (_) {}
        return;
      }
      let val;
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get() { return val; },
        set(v) {
          val = v;
          try { onSet(v); } catch (_) {}
        },
      });
    } catch (_) {}
  }

  function onExtSet(Ext) {
    if (!Ext || (typeof Ext !== 'object' && typeof Ext !== 'function')) return;
    if (typeof Ext.define === 'function') {
      hookExtDefine();
      return;
    }
    // Ext 先出现、define 后挂到它上面：给 define 也装一个 setter
    try {
      let d;
      Object.defineProperty(Ext, 'define', {
        configurable: true,
        enumerable: true,
        get() { return d; },
        set(v) {
          d = v;
          if (typeof v === 'function') {
            try { hookExtDefine(); } catch (_) {}
          }
        },
      });
    } catch (_) {}
  }

  function onVideojsSet(v) {
    if (typeof v === 'function') {
      try { hookVideojsFactory(); } catch (_) {}
    }
  }

  /* ------------------------------------------------------------------ *
   * 2.0 接管 Ext.define —— 在页面冻结前包住 ans.VideoJs.params2VideoOpt
   *
   * 这是比 videojs 工厂更早、更直接的一条路：
   *   videojs-ext.min.js 先 Ext.define('ans.VideoJs', { params2VideoOpt(){...} })，
   *   紧接着在文件末尾把原型方法 defineProperty(writable:false) + freeze。
   *   只要在 Ext.define 被调用的**那一刻**把 overrides.params2VideoOpt 包一层，
   *   页面拿到的就是我们的包装版，之后的冻结也冻的是包装版 —— 不会再出现
   *   "赋值只读属性 → TypeError → hooked=false" 的死局。
   * ------------------------------------------------------------------ */
  function hookExtDefine() {
    const Ext = window.Ext;
    if (!Ext || typeof Ext.define !== 'function') return false;
    if (state.extDefineHooked) return true;
    try {
      const orig = Ext.define;
      if (orig.__cxhWrapped) { state.extDefineHooked = true; return true; }
      const wrapped = function (name, cls) {
        try {
          const n = String(name || '');
          if (state.antiBlur && /(^|\.)ans\.VideoJs$/i.test(n) && cls && typeof cls.params2VideoOpt === 'function') {
            const origP2V = cls.params2VideoOpt;
            cls.params2VideoOpt = function () {
              let ret;
              try { ret = origP2V.apply(this, arguments); } catch (e) { throw e; }
              try {
                stripLimiterPlugins(ret);
                if (ret && ret.plugins && ret.plugins.seekBarControl) {
                  ret.plugins.seekBarControl.enableFastForward = 0;
                }
              } catch (e) {
                log('params2VideoOpt(Ext.define) 后处理失败（不影响播放）:', e && e.message);
              }
              return ret;
            };
            state.extDefinePatched = true;
            log('已在 Ext.define 阶段拦截 ans.VideoJs（早于页面冻结）');
          }
        } catch (e) {
          log('Ext.define 拦截失败:', e && e.message);
        }
        return orig.apply(this, arguments);
      };
      wrapped.__cxhWrapped = true;
      Ext.define = wrapped;
      state.extDefineHooked = true;
      return true;
    } catch (e) {
      try {
        state.hookWhy = Object.assign({}, state.hookWhy, {
          extDefine: 'fail',
          extDefineErr: String((e && e.message) || e),
        });
      } catch (_) {}
      return false;
    }
  }

  function hookVideojsFactory() {
    const v = window.videojs;
    if (!v || typeof v !== 'function') return false;
    if (state.videojsHooked) return true;
    if (typeof Proxy !== 'function') return false;
    try {
      let origRegister = null;
      try { origRegister = v.registerPlugin; } catch (_) {}
      const noopPlugin = function () {};
      const registerStub = function (name, fn) {
        if (state.antiBlur && LIMITER_PLUGIN_RE.test(String(name))) {
          if (state.blockedPlugins.indexOf(String(name)) < 0) state.blockedPlugins.push(String(name));
          // 注册一个空实现而不是完全不注册：万一页面某处直接调 player.studyControl()，
          // 方法不存在会抛错把播放器初始化打断；空实现只是什么都不做。
          if (typeof origRegister === 'function') {
            try { return origRegister.call(v, name, noopPlugin); } catch (_) {}
          }
          return;
        }
        if (typeof origRegister === 'function') return origRegister.call(v, name, fn);
      };
      const proxy = new Proxy(v, {
        apply(target, thisArg, args) {
          try { stripLimiterPlugins(args && args[1]); } catch (_) {}
          return Reflect.apply(target, thisArg, args);
        },
        construct(target, args, newTarget) {
          try { stripLimiterPlugins(args && args[1]); } catch (_) {}
          return Reflect.construct(target, args, newTarget);
        },
        get(target, prop) {
          if (prop === 'registerPlugin' || prop === 'plugin') return registerStub;
          return Reflect.get(target, prop);
        },
      });
      // 先置位再赋值：window.videojs 上装了 setter，赋值会同步回调
      // onVideojsSet → hookVideojsFactory；不先置位会自己包自己，栈溢出。
      state.videojsHooked = true;
      try {
        window.videojs = proxy;
      } catch (e) {
        state.videojsHooked = false;
        throw e;
      }
      log('已接管 videojs 工厂（播放时不会再装 studyControl）');
      return true;
    } catch (e) {
      state.videojsHooked = false;
      try {
        state.hookWhy = Object.assign({}, state.hookWhy, {
          videojsFactory: 'fail',
          videojsErr: String((e && e.message) || e),
        });
      } catch (_) {}
      return false;
    }
  }

  /* ------------------------------------------------------------------ *
   * 2.2 屏蔽 studyControl 的多标签互斥 cookie（videojs_id）
   *
   * 插件每秒读一次 cookie，值变了就 player.pause()。同一门课开两个标签页、
   * 或者播放器被重建过时，两个实例会互相 pause —— 表现就是视频反复停、
   * 平台那边看到一串 pause/play 日志（这就是"被判异常"的一大来源）。
   * 工厂拦截失效时的兜底：让这个 cookie 永远读不到、也写不进去。
   * ------------------------------------------------------------------ */
  function hookExtCookie() {
    const Ext = window.Ext;
    if (!Ext || typeof Ext.getCookie !== 'function' || typeof Ext.setCookie !== 'function') return false;
    if (state.cookieGuarded) return true;
    try {
      const origGet = Ext.getCookie;
      const origSet = Ext.setCookie;
      Ext.getCookie = function (name) {
        if (state.antiBlur && String(name) === 'videojs_id') return undefined;
        return origGet.apply(this, arguments);
      };
      Ext.setCookie = function (name) {
        if (state.antiBlur && String(name) === 'videojs_id') return;
        return origSet.apply(this, arguments);
      };
      state.cookieGuarded = true;
      log('已屏蔽播放器多标签互斥 cookie（videojs_id）');
      return true;
    } catch (e) {
      try {
        state.hookWhy = Object.assign({}, state.hookWhy, {
          cookieGuard: 'fail',
          cookieErr: String((e && e.message) || e),
        });
      } catch (_) {}
      return false;
    }
  }

  function hookVideoJs() {
    if (state.hooked) return true;
    if (state.ansHookImpossible) return false;
    const ans = window.ans;
    const proto = ans && ans.VideoJs && ans.VideoJs.prototype;
    if (!proto || typeof proto.params2VideoOpt !== 'function') {
      // 记下现场，供诊断报告用 —— 一直 hooked=false 说明这条路没走通
      try {
        state.hookWhy = Object.assign({}, state.hookWhy, {
          ans: typeof window.ans,
          VideoJs: !!(ans && ans.VideoJs),
          p2v: !!(proto && proto.params2VideoOpt),
          videojs: typeof window.videojs,
          ananas: typeof window.ananas,
        });
      } catch (_) {}
      // 退而求其次：直接摘已建好的播放器实例上的插件
      const n = hookVideojsInstances();
      if (n > 0 && !state.hooked) {
        state.hooked = true;
        state.hookedVia = 'instances';
        log('已从播放器实例上摘掉 ' + n + ' 个限制插件');
        return true;
      }
      return false;
    }

    // ⚠ 页面在 videojs-ext.min.js 末尾会把 params2VideoOpt 定义成
    //   writable:false / configurable:false，然后 Object.freeze 掉。
    //   这时赋值会抛 TypeError（严格模式）。以前没有这个判断，
    //   120ms 一次的轮询每轮都抛，控制台刷屏、诊断却只显示 hooked=false ——
    //   这就是"自动暂停修不好"的真正原因。
    let desc = null;
    try { desc = Object.getOwnPropertyDescriptor(proto, 'params2VideoOpt'); } catch (_) {}
    if (desc && desc.writable === false && !desc.set) {
      state.ansHookImpossible = true;
      try {
        state.hookWhy = Object.assign({}, state.hookWhy, {
          ans: typeof window.ans,
          VideoJs: true,
          p2v: true,
          frozen: true,
          videojs: typeof window.videojs,
          ananas: typeof window.ananas,
        });
      } catch (_) {}
      log('ans.VideoJs.params2VideoOpt 被页面冻结（writable:false），改走 videojs 工厂拦截');
      return false;
    }

    const orig = proto.params2VideoOpt;
    const wrapped = function () {
      let ret;
      try {
        ret = orig.apply(this, arguments);
      } catch (e) {
        throw e;
      }
      try {
        if (ret && ret.plugins) {
          // 逐项剔除与「切窗口/快进限制」有关的插件
          for (const k of Object.keys(ret.plugins)) {
            if (LIMITER_PLUGIN_RE.test(k)) {
              delete ret.plugins[k];
              log('已移除播放器插件:', k);
            }
          }
        }
        // 有些版本把开关放在 config.plugins 里
        if (ret && ret.config && ret.config.plugins) {
          for (const k of Object.keys(ret.config.plugins)) {
            if (LIMITER_PLUGIN_RE.test(k)) delete ret.config.plugins[k];
          }
        }
        if (ret && ret.plugins && ret.plugins.seekBarControl) {
          // 原生拖拽会被后台判定异常，关掉
          ret.plugins.seekBarControl.enableFastForward = 0;
        }
      } catch (e) {
        log('params2VideoOpt 后处理失败（不影响播放）:', e && e.message);
      }
      return ret;
    };
    try {
      proto.params2VideoOpt = wrapped;
    } catch (e) {
      state.ansHookImpossible = true;
      try {
        state.hookWhy = Object.assign({}, state.hookWhy, {
          ans: typeof window.ans, VideoJs: true, p2v: true,
          frozen: true, err: String((e && e.message) || e),
        });
      } catch (_) {}
      return false;
    }

    // 内层帧属性：服务端 dataset 里有同名字段，清掉更保险
    try {
      if (window.frameElement) {
        window.frameElement.setAttribute('fastforward', '');
        window.frameElement.setAttribute('switchwindow', '');
      }
    } catch (_) { /* 跨源时 frameElement 不可用 */ }

    state.hooked = true;
    state.hookedVia = 'params2VideoOpt';
    log('已挂钩 ans.VideoJs');
    return true;
  }

  function tryHooks() {
    // 非播放器帧（课程页/目录页/答题页）不碰 Ext / videojs。
    if (!IS_MEDIA_FRAME) return;
    hookExtDefine();
    hookVideojsFactory();
    hookExtCookie();
    hookVideoJs();
  }

  // ⚠ 不再给 window.Ext / window.videojs 装 setter。
  // 1.2.7 的全局 setter 会在课程页 Ext 初始化过程中介入，导致 studentstudy
  // 内容区不加载；这里只保留轮询，而且轮询被 IS_MEDIA_FRAME 限制在播放器帧。
  // 轮询兜底。前 5 秒 20ms 一次（抢脚本初始化的窗口），之后 120ms，
  // 3 分钟后转 3 秒一次再试 10 分钟 —— 有些模板切集时才重建播放器。
  let hookTimer = setInterval(tryHooks, 20);
  setTimeout(() => {
    clearInterval(hookTimer);
    hookTimer = setInterval(tryHooks, 120);
  }, 5000);
  setTimeout(() => {
    clearInterval(hookTimer);
    hookTimer = setInterval(tryHooks, 3000);
    setTimeout(() => clearInterval(hookTimer), 600000);
  }, 180000);
  tryHooks();

  installAntiBlur();
  if (IS_MEDIA_FRAME) installPauseGuard();

  /* ================================================================== *
   * 三、把 pause() 变成空操作（可选，比较霸道）
   * ================================================================== */
  let origPause = null;
  function applyKillPause(on) {
    try {
      if (on && !origPause) {
        origPause = HTMLMediaElement.prototype.pause;
        HTMLMediaElement.prototype.pause = function () {
          if (state.killPause) return;
          return origPause.apply(this, arguments);
        };
      }
      state.killPause = !!on;
      // 同时干掉页面直接挂在实例上的 pause
      if (on) {
        document.querySelectorAll('video').forEach((v) => {
          try {
            if (!v.__cxhPauseStub) {
              v.__cxhPauseStub = true;
              v.pause = function () { if (state.killPause) return; };
            }
          } catch (_) {}
        });
      }
    } catch (_) {}
  }

  /* ================================================================== *
   * 四、弹题：读出 timeline 组件里的题目与校验接口
   * ================================================================== */
  function getTimelineCmp() {
    try {
      const Ext = window.Ext;
      if (!Ext || !Ext.getCmp) return null;
      const el = document.querySelector('.ans-timelineobjects');
      if (!el || !el.id) return null;
      return Ext.getCmp(el.id) || null;
    } catch (_) {
      return null;
    }
  }

  /**
   * 列出当前页面上所有弹题（可能已弹出、也可能还没到时间点）。
   * 返回结构尽量与页面结构解耦，坏字段就返回 null 让上层退化处理。
   */
  function probeQuiz() {
    const out = { source: null, validationUrl: null, items: [], domOptions: [] };

    // DOM 侧的选项（弹窗已经出现时才有）
    try {
      const root = document.querySelector('.ans-videoquiz') ||
        document.querySelector('.tkItem') ||
        document.querySelector('.ans-timelineobjects');
      if (root) {
        out.domOptions = Array.from(root.querySelectorAll('.ans-videoquiz-opt, .tkItem label, li label'))
          .map((el, i) => ({ index: i, text: (el.innerText || el.textContent || '').trim() }))
          .filter((o) => o.text);
      }
    } catch (_) {}

    // ExtJS 组件里的题目元数据
    const cmp = getTimelineCmp();
    if (cmp) {
      out.source = 'ext';
      try { out.validationUrl = cmp.validationUrl2 || cmp.validationUrl || null; } catch (_) {}
      try {
        const objects = cmp.objects || [];
        for (const o of objects) {
          const style = String(o.style || '');
          if (!/QUIZ|InteractiveQuiz/i.test(style)) continue;
          for (const d of (o.datas || [])) {
            out.items.push({
              resourceId: d.resourceId != null ? d.resourceId : null,
              memberinfo: d.memberinfo != null ? d.memberinfo : null,
              questionType: d.questionType != null ? d.questionType : null,
              options: (d.options || []).map((x) => x && x.name).filter(Boolean),
              startTime: d.startTime,
              endTime: d.endTime,
            });
          }
        }
      } catch (e) {
        log('读取 timeline objects 失败:', e && e.message);
      }
    }
    return out;
  }

  /**
   * 用页面官方的校验接口试答案。
   * 这不是伪造数据 —— 它就是播放器自己判断「你答对没有」的那个接口，
   * 我们只是把候选逐个试过去，找到 isRight 的那个。
   */
  async function validateAnswer(payload) {
    const { validationUrl, resourceId, memberinfo, candidates } = payload || {};
    const base = validationUrl || (probeQuiz().validationUrl);
    if (!base) throw new Error('页面没有暴露校验接口，无法验证答案');
    if (!Array.isArray(candidates) || !candidates.length) throw new Error('没有候选答案');

    const tried = [];
    for (const cand of candidates) {
      const url = base +
        (base.indexOf('?') >= 0 ? '&' : '?') +
        'eventid=' + encodeURIComponent(resourceId == null ? '' : resourceId) +
        '&memberinfo=' + encodeURIComponent(memberinfo == null ? '' : memberinfo) +
        '&answerContent=' + encodeURIComponent(cand) +
        '&_dc=' + Date.now();
      try {
        const res = await fetch(url, { credentials: 'include' });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch (_) {}
        const isRight = !!(json && (json.isRight === true || json.isRight === 'true' || json.right === true));
        tried.push({ cand, status: res.status, isRight });
        if (isRight) return { answer: cand, tried };
      } catch (e) {
        tried.push({ cand, error: String((e && e.message) || e) });
      }
    }
    return { answer: null, tried };
  }

  /** 直接点某个弹题选项并提交。 */
  function clickQuizOption(index) {
    try {
      const root = document.querySelector('.ans-videoquiz') || document;
      const labels = Array.from(root.querySelectorAll('.ans-videoquiz-opt label, .ans-videoquiz-opt, .tkItem label'));
      if (!labels.length) return { ok: false, error: '页面上没有弹题选项' };
      const target = labels[Math.max(0, Math.min(labels.length - 1, index))];
      // 学习通要求点内部 label / input
      const inner = target.querySelector && (target.querySelector('input') || target.querySelector('label'));
      (inner || target).click();
      return { ok: true, count: labels.length, text: (target.innerText || '').trim().slice(0, 60) };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function submitQuiz() {
    try {
      const btn = document.querySelector('#videoquiz-submit') ||
        document.querySelector('.ans-videoquiz-submit');
      if (!btn) return { ok: false, error: '没找到提交按钮' };
      btn.click();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }

  function continueQuiz() {
    try {
      const btn = document.querySelector('#videoquiz-continue');
      if (!btn) return { ok: false };
      btn.click();
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  }

  /* ================================================================== *
   * 五、消息接口
   * ================================================================== */
  const ACTIONS = {
    ping: () => ({ ok: true }),

    configure: (args) => {
      if (args && typeof args.antiBlur === 'boolean') state.antiBlur = args.antiBlur;
      if (args && typeof args.killPause === 'boolean') applyKillPause(args.killPause);
      if (args && typeof args.rate === 'number') state.forcedRate = args.rate;
      return { ...state };
    },

    state: () => ({ ...state, patched: state.patchedEvents }),

    /** 把当前帧里所有媒体的倍速刷成指定值 */
    setRate: (args) => {
      const rate = Number((args && args.rate) || state.forcedRate) || 1;
      state.forcedRate = rate;
      let n = 0;
      let applied = 0;
      document.querySelectorAll('video, audio').forEach((v) => {
        try {
          // ⚠ 这里曾经用 Object.defineProperty 在元素上盖一个只读的 playbackRate
          // 来"锁速"。那是个大坑：defineProperty 只覆盖了 JS 侧的属性访问，
          // **底层媒体的播放速率根本没变** —— 读出来是 2，实际还在 1 倍速播。
          // 真机诊断报告就是靠这个抓出来的（倍速=1 但日志说"已锁定 2x"）。
          // 锁速不需要，改成「内容脚本每秒校验，漂了就重设」更可靠。
          if (Math.abs((v.playbackRate || 1) - rate) > 0.01) {
            v.playbackRate = rate;
            applied++;
          }
          n++;
        } catch (_) {}
      });
      return { count: n, applied, rate };
    },

    probeQuiz,
    validate: validateAnswer,
    clickOption: (args) => clickQuizOption((args && args.index) || 0),
    submitQuiz,
    continueQuiz,

    /** 页面全局函数清单（诊断用，出问题先看这个） */
    globals: () => {
      const names = ['btnBlueSubmit', 'noSubmit', 'submitCheckTimes', 'form1submit',
        'getTheNextQuestion', 'topreview', 'UE', 'PCount', 'Ext'];
      const out = {};
      for (const n of names) {
        try { out[n] = typeof window[n]; } catch (_) { out[n] = 'error'; }
      }
      return out;
    },

    /**
     * 提交 / 保存作业。
     * 原则：只调页面自己的函数，绝不自己拼 POST —— 页面的提交链路里
     * 可能有我们算不出来的参数，硬拼会静默失败甚至写坏记录。
     */
    submitWork: (args) => {
      const out = { called: [], missing: [] };
      try { window.alert = () => {}; } catch (_) {}
      const wantSave = args && args.mode === 'save';
      const order = wantSave
        ? ['noSubmit', 'tempsave']
        : ['btnBlueSubmit', 'form1submit'];
      let ok = false;
      for (const n of order) {
        try {
          if (typeof window[n] === 'function') {
            window[n]();
            out.called.push(n);
            ok = true;
            break;
          }
        } catch (e) {
          out.called.push(n + '(抛错:' + ((e && e.message) || e) + ')');
        }
      }
      if (!ok) {
        const btn = document.querySelector('.Btn_blue_1, #tempsave, a.btnSubmit, .Zy_bottom input[value="提交"]');
        if (btn) {
          try { btn.click(); out.called.push('click:' + (btn.className || btn.id || 'btn')); ok = true; } catch (_) {}
        }
      }
      if (!ok) out.missing.push(wantSave ? 'noSubmit' : 'btnBlueSubmit');
      return out;
    },

    /** 关掉提交确认弹层（学习通是自定义弹层，不是 window.confirm） */
    confirmSubmit: () => {
      const out = { called: [] };
      try {
        if (typeof window.submitCheckTimes === 'function') {
          window.submitCheckTimes();
          out.called.push('submitCheckTimes');
        }
      } catch (e) {
        out.called.push('submitCheckTimes(抛错)');
      }
      try {
        const pop = document.querySelector('#workpop');
        if (pop) { pop.style.display = 'none'; out.called.push('hide#workpop'); }
      } catch (_) {}
      try {
        const scope = document.querySelector('#workpop, #confirmSubWin, .layui-layer') || document;
        const btns = Array.prototype.slice.call(scope.querySelectorAll('a, button, input[type=button], .btn'));
        const yes = btns.find((b) => /^(确定|确认|提交|是)$/.test(((b.innerText || b.value || '') + '').trim()));
        if (yes && yes.offsetParent !== null) {
          yes.click();
          out.called.push('click确认');
        }
      } catch (_) {}
      return out;
    },

    /** 填 UEditor 富文本框（简答题会用到） */
    fillEditor: (args) => {
      const text = (args && args.text) || '';
      const filled = [];
      try {
        if (window.UE && window.UE.instants) {
          for (const k in window.UE.instants) {
            try { window.UE.instants[k].setContent(text); filled.push('UE:' + k); } catch (_) {}
          }
        }
      } catch (_) {}
      try {
        document.querySelectorAll('iframe[id^=ueditor], .edui-iframe, .edui-body-container iframe').forEach((f, i) => {
          try {
            if (f.contentDocument && f.contentDocument.body) {
              f.contentDocument.body.innerHTML = text;
              filled.push('iframe' + i);
            }
          } catch (_) {}
        });
      } catch (_) {}
      return { filled };
    },

    /** 检测人脸识别弹窗 —— 出现就必须停下等人工，绝不能继续自动操作 */
    faceCheck: () => {
      try {
        const old = document.querySelector('#fcqrimg');
        const nw = document.querySelector('.chapterVideoFaceMaskDiv');
        const visible = (el) => {
          if (!el) return false;
          const st = getComputedStyle(el);
          return st.display !== 'none' && st.visibility !== 'hidden' && el.getClientRects().length > 0;
        };
        return { old: visible(old), now: visible(nw) };
      } catch (_) {
        return { old: false, now: false };
      }
    },

    /** 拿页面自己的 mArg（附件/任务点清单），拿不到就返回 null */
    mArg: () => {
      try {
        if (window.mArg) {
          return {
            attachments: (window.mArg.attachments || []).map((a) => ({
              jobid: a.jobid,
              objectId: a.property && a.property.objectid,
              isPassed: a.isPassed,
              name: a.name,
              type: a.type,
            })),
          };
        }
      } catch (_) {}
      return null;
    },

    /**
     * 读取播放器允许的最高倍速。
     * 学习通有些课程把 doublespeed 关掉：params2VideoOpt 里 playbackRates 是 []，
     * 同时 ratechange 处理器会 if (rate > 1) { player.pause(); player.playbackRate(1); }。
     * 我们如果硬设 2x，平台每 1 秒就把视频 pause 一次 —— 这就是"反复被暂停"的根因。
     * 返回 null 表示读不到（上层不做限制）。
     */
    rateLimit: () => {
      try {
        const vjs = window.videojs;
        if (!vjs || typeof vjs.getPlayers !== 'function') return null;
        const players = vjs.getPlayers();
        let found = false, max = 1;
        for (const k in players) {
          const pl = players[k];
          let rates = null;
          try { rates = pl.options_ && pl.options_.playbackRates; } catch (_) {}
          if (!Array.isArray(rates)) {
            try {
              const btn = pl.controlBar && pl.controlBar.getChild && pl.controlBar.getChild('playbackRateMenuButton');
              rates = btn && (btn.playbackRates_ || (btn.options_ && btn.options_.playbackRates));
            } catch (_) {}
          }
          if (Array.isArray(rates)) {
            found = true;
            if (!rates.length) {
              max = Math.max(max, 1);
            } else {
              for (const r of rates) {
                const n = Number(r);
                if (isFinite(n) && n > max) max = n;
              }
            }
          }
        }
        return found ? max : null;
      } catch (_) {
        return null;
      }
    },

    /** 播放器状态快照 */
    player: () => {
      try {
        const v = document.getElementById('video_html5_api') || document.querySelector('video');
        if (!v) return null;
        return {
          currentTime: v.currentTime,
          duration: v.duration,
          paused: v.paused,
          ended: v.ended,
          muted: v.muted,
          volume: v.volume,
          playbackRate: v.playbackRate,
          readyState: v.readyState,
        };
      } catch (_) {
        return null;
      }
    },
  };

  window.addEventListener('message', async (ev) => {
    const d = ev.data;
    if (!d || d.__cxh !== 'call' || !d.id) return;
    const fn = ACTIONS[d.action];
    if (!fn) {
      window.postMessage({ __cxh: 'reply', id: d.id, error: '未知操作：' + d.action }, '*');
      return;
    }
    try {
      const result = await fn(d.args || {});
      window.postMessage({ __cxh: 'reply', id: d.id, result }, '*');
    } catch (e) {
      window.postMessage({ __cxh: 'reply', id: d.id, error: String((e && e.message) || e) }, '*');
    }
  });

  log('主世界脚本已就绪');
})();
