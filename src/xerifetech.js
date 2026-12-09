/**
 * Xerife Tech / MDP Deblocker neutralizer.
 *
 * xerifetech.com runs the WordPress "MDP Deblocker" plugin. LiteSpeed defers
 * the plugin's inline bootstrap until the first user interaction; then it probes
 * for an ad blocker by inserting a <script src=".../adsbygoogle.js"> (no query
 * string) and firing three XHRs to that same URL. When any probe fails, it blurs
 * the page and appends a red .mdpDeblocker-blackout / .mdpDeblocker-wrapper
 * modal. Network and cosmetic lists cannot stop that: the wall is assembled at
 * runtime from inline JavaScript and uses class names that are not in the
 * generic anti-adblock lists.
 *
 * This MAIN-world script runs at document_start, before the page scripts, and:
 *   - answers only the plugin's no-query adsbygoogle probes with a local stub;
 *   - keeps window.adsbygoogle defined for the page's inline AdSense calls;
 *   - hides/removes any wall that still appears and clears the blur;
 *   - stops the plugin's "devtools open" trap from deleting <body>/<head>.
 *
 * The real Google ad requests (the page's adsbygoogle.js?client=... calls) are
 * left alone: when protection is on they stay blocked by the network ruleset;
 * when the user pauses Snoop on this site they load normally.
 */
(() => {
  'use strict';

  const HOST = location.hostname;
  if (!/(^|\.)xerifetech\.com$/i.test(HOST)) return;
  try { window.__snoopXerife = '1.0.12'; } catch (e) {}

  // Only the detector uses the bare URL. The site's own AdSense requests carry
  // ?client=..., so they are never intercepted here.
  const BAIT = /^https?:\/\/pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js$/i;
  const isBait = (url) => BAIT.test(String(url || ''));

  /* 1. The page calls (adsbygoogle = window.adsbygoogle || []).push({}). */
  try {
    if (!window.adsbygoogle) window.adsbygoogle = [];
  } catch (e) {}

  /* 2. The plugin's three XHR probes must look like a successful fetch. */
  try {
    const proto = XMLHttpRequest.prototype;
    const nativeOpen = proto.open;
    const nativeSend = proto.send;
    proto.open = function (method, url) {
      try {
        this.__snoopDeblockerBait = isBait(url);
        this.__snoopDeblockerUrl = String(url || '');
      } catch (e) {}
      return nativeOpen.apply(this, arguments);
    };
    proto.send = function () {
      if (!this.__snoopDeblockerBait) return nativeSend.apply(this, arguments);
      const xhr = this;
      const reply = '/* snoop */';
      try {
        Object.defineProperty(xhr, 'readyState', { configurable: true, get: () => 4 });
        Object.defineProperty(xhr, 'status', { configurable: true, get: () => 200 });
        Object.defineProperty(xhr, 'statusText', { configurable: true, get: () => 'OK' });
        Object.defineProperty(xhr, 'responseURL', { configurable: true, get: () => xhr.__snoopDeblockerUrl });
        Object.defineProperty(xhr, 'responseText', { configurable: true, get: () => reply });
        Object.defineProperty(xhr, 'response', { configurable: true, get: () => reply });
      } catch (e) {}
      setTimeout(() => {
        try { if (typeof xhr.onreadystatechange === 'function') xhr.onreadystatechange(); } catch (e) {}
        try { if (typeof xhr.onload === 'function') xhr.onload(); } catch (e) {}
        try { xhr.dispatchEvent(new Event('load')); } catch (e) {}
      }, 0);
      return undefined;
    };
  } catch (e) {}

  /* 3. The script probe: answer it locally instead of fetching Google. */
  const isBaitScript = (node) => {
    try {
      return !!node && node.tagName === 'SCRIPT' &&
        isBait(node.src || node.getAttribute('src') || '');
    } catch (e) {
      return false;
    }
  };
  const fakeLoad = (script) => {
    if (!script || script.__snoopDeblockerLoaded) return;
    script.__snoopDeblockerLoaded = true;
    setTimeout(() => {
      try {
        if (typeof script.onload === 'function') script.onload.call(script);
      } catch (e) {}
      try { script.dispatchEvent(new Event('load')); } catch (e) {}
    }, 0);
  };
  try {
    const nativeAppend = Node.prototype.appendChild;
    const nativeInsert = Node.prototype.insertBefore;
    Node.prototype.appendChild = function (node) {
      if (isBaitScript(node)) {
        try { node.type = 'text/snoop'; } catch (e) {}
        const result = nativeAppend.call(this, node);
        fakeLoad(node);
        return result;
      }
      return nativeAppend.apply(this, arguments);
    };
    Node.prototype.insertBefore = function (node, ref) {
      if (isBaitScript(node)) {
        try { node.type = 'text/snoop'; } catch (e) {}
        const result = nativeInsert.call(this, node, ref);
        fakeLoad(node);
        return result;
      }
      return nativeInsert.apply(this, arguments);
    };
  } catch (e) {}

  /* 4. Never let the plugin's devtools check delete the document. */
  try {
    const nativeRemove = Node.prototype.removeChild;
    Node.prototype.removeChild = function (child) {
      if (child === document.body || child === document.head) return child;
      return nativeRemove.apply(this, arguments);
    };
  } catch (e) {}

  /* 5. Fallback: hide and remove the wall, unblur the page. */
  const WALL_SELECTORS = [
    '.mdpDeblocker-blackout',
    '.mdpDeblocker-wrapper',
    '.mdpDeblocker-modal',
    '#mdp-deblocker-js-disabled'
  ];

  const STYLE_ID = 'snoop-deblocker-style';
  const styleText = [
    '.mdpDeblocker-blackout,.mdpDeblocker-wrapper,.mdpDeblocker-modal,#mdp-deblocker-js-disabled{display:none!important;visibility:hidden!important}',
    'body.mdpDeblocker-blur>*{filter:none!important;-webkit-filter:none!important}'
  ].join('\n');
  const addStyle = () => {
    if (document.getElementById(STYLE_ID)) return;
    const css = document.createElement('style');
    css.id = STYLE_ID;
    css.textContent = styleText;
    try {
      (document.head || document.documentElement).appendChild(css);
    } catch (e) {}
  };
  addStyle();

  let scheduled = false;
  const clean = () => {
    scheduled = false;
    addStyle();
    let hadWall = false;
    for (const sel of WALL_SELECTORS) {
      try {
        document.querySelectorAll(sel).forEach((node) => {
          hadWall = true;
          node.remove();
        });
      } catch (e) {}
    }
    const body = document.body;
    if (body) {
      try {
        if (body.classList.contains('mdpDeblocker-blur')) hadWall = true;
        body.classList.remove('mdpDeblocker-blur');
        for (const name of Array.from(body.classList)) {
          if (name.indexOf('mdpDeblocker-style-') === 0) body.classList.remove(name);
        }
      } catch (e) {}
    }
    // Only undo handlers and scroll locks when a wall was actually present;
    // otherwise the site's own context menu and modals keep working.
    if (!hadWall) return;
    try {
      if (body) {
        body.style.removeProperty('overflow');
        body.style.removeProperty('overflow-y');
        body.style.removeProperty('pointer-events');
        body.style.removeProperty('user-select');
      }
    } catch (e) {}
    try { document.oncontextmenu = null; } catch (e) {}
    try { if (body) body.oncontextmenu = null; } catch (e) {}
    try { document.ondragstart = null; } catch (e) {}
    try { if (typeof window.enableSelection === 'function' && body) window.enableSelection(body); } catch (e) {}
    try { if (typeof window.enableContextMenu === 'function') window.enableContextMenu(); } catch (e) {}
    try { if (typeof window.enableHotKeys === 'function') window.enableHotKeys(); } catch (e) {}
  };
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    setTimeout(clean, 150);
  };

  try {
    const observer = new MutationObserver(schedule);
    const observe = () => {
      if (document.body) observer.observe(document.body, { childList: true });
    };
    if (document.body) observe();
    else document.addEventListener('DOMContentLoaded', observe, { once: true });
  } catch (e) {}

  clean();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', clean, { once: true });
  }

  // LiteSpeed runs the wall script after the first interaction, so sweep for a
  // while instead of only at load. The observer above stays for the whole page.
  let ticks = 0;
  const timer = setInterval(() => {
    clean();
    if (++ticks >= 120) clearInterval(timer);
  }, 500);
})();