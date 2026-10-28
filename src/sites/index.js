/*
 * 站点适配器注册表
 *
 * 为什么要这一层：学习通和知到（智慧树）虽然都是"网课平台"，但
 * 前端结构、播放器、题目 DOM、提交流程**没有任何一处可复用** ——
 * 不是同一套东西的不同皮肤，是两套独立实现。所以按平台分文件，
 * 靠 hostname 选一个，而不是塞一堆 if。
 *
 * 用法：
 *   CXH.registerSite({ id, label, match(host, location) })
 *   CXH.pickSite()  →  当前页面命中的适配器，或 null
 *
 * 平台无关的公共流程放 src/engine.js（取答案、回写题库、预览）。
 */
(function () {
  'use strict';
  if (!window.CXH || window.CXH.sites) return;
  const CXH = window.CXH;

  const sites = [];
  CXH.sites = sites;

  CXH.registerSite = function registerSite(adapter) {
    if (!adapter || !adapter.id) {
      CXH.log && CXH.log('站点适配器缺少 id，已忽略');
      return;
    }
    if (sites.some((s) => s.id === adapter.id)) return;
    sites.push(adapter);
  };

  /** 当前 host 属于哪个平台。先注册的优先。 */
  CXH.pickSite = function pickSite() {
    const host = location.hostname || '';
    for (const s of sites) {
      try {
        if (s.match(host, location)) return s;
      } catch (_) {}
    }
    return null;
  };

  /** 这个 host 是不是我们支持的平台（给 main.js 做早退判断用） */
  CXH.isSupportedHost = function isSupportedHost() {
    return !!CXH.pickSite();
  };

  /**
   * 当前页面有没有本平台要干的活。
   * 先看 URL 特征，再看平台上声明的探针选择器（应对异步渲染 / URL 不典型的情况）。
   */
  CXH.siteRelevant = function siteRelevant() {
    const s = CXH.site;
    if (!s) return false;
    try {
      if (s.urlRe && s.urlRe.test(location.href)) return true;
    } catch (_) {}
    for (const sel of (s.probeSelectors || [])) {
      try {
        if (document.querySelector(sel)) return true;
      } catch (_) {}
    }
    return false;
  };
})();
