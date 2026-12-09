/**
 * Snoop Blocker content script.
 *
 *  - injects cosmetic CSS as early as possible
 *  - provides the element picker / zapper
 *
 * Scriptlets run in the MAIN world from the service worker, not here.
 */
(() => {
  'use strict';

  const HOST = location.hostname;
  if (!HOST) return;

  const STYLE_ID = 'snoop-cosmetic-style';
  let styleEl = null;
  let currentCss = '';

  function ensureStyle() {
    if (styleEl && styleEl.isConnected) return styleEl;
    styleEl = document.getElementById(STYLE_ID);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.id = STYLE_ID;
      (document.head || document.documentElement).appendChild(styleEl);
    }
    return styleEl;
  }

  function setCss(css) {
    currentCss = css || '';
    const el = ensureStyle();
    el.textContent = currentCss;
  }

  function targetsPageRoot(selector) {
    // Hiding html/body turns the whole page into a blank/black screen.
    return /^(?:html|body|:root)(?![a-z0-9_-])/i.test(String(selector || '').trim());
  }

  function addCssRule(selector) {
    if (!selector || targetsPageRoot(selector)) return false;
    currentCss += '\n' + selector + '{display:none!important}';
    setCss(currentCss);
    return true;
  }

  function send(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) return resolve(null);
          resolve(response);
        });
      } catch (e) {
        resolve(null);
      }
    });
  }

  async function loadCosmetic() {
    const response = await send({ type: 'snoop:cosmetic', host: HOST });
    if (!response || !response.ok) return;
    if (response.result.disabled) {
      setCss('');
      return;
    }
    setCss(response.result.css);
  }

  loadCosmetic();

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg && msg.type === 'snoop:ping') {
      // o pop-up usa isso para saber se o script desta aba é o atual
      sendResponse({ ok: true, linkPicker: true, v: 2 });
      return false;
    }
    if (msg && msg.type === 'snoop:refresh') {
      loadCosmetic().then(() => sendResponse({ ok: true }));
      return true;
    }
    if (msg && msg.type === 'snoop:picker') {
      if (msg.mode === 'link') startUrlPicker();
      else startPicker(msg.mode === 'zap' ? 'zap' : 'pick');
      sendResponse({ ok: true });
      return false;
    }
  });

  /* ------------------------------------------------------------------ */
  /* Element picker                                                      */
  /* ------------------------------------------------------------------ */

  const UI_ID = 'snoop-picker-ui';
  let picker = null;

  function cssEscape(value) {
    if (window.CSS && CSS.escape) return CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (c) => '\\' + c);
  }

  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id && /^[A-Za-z][\w-]*$/.test(el.id)) return '#' + cssEscape(el.id);
    // Custom elements (YouTube/Polymer, Material) have stable, unique tags.
    const tagName = el.tagName.toLowerCase();
    if (tagName.includes('-') && document.getElementsByTagName(el.tagName).length === 1) return tagName;
    const parts = [];
    let node = el;
    while (node && node.nodeType === 1 && node !== document.documentElement && parts.length < 6) {
      let part = node.tagName.toLowerCase();
      const classes = Array.from(node.classList || [])
        .filter((c) => /^[A-Za-z][\w-]*$/.test(c) && !/^(active|open|show|visible|hover|focus|selected)$/i.test(c))
        .slice(0, 2);
      if (classes.length) part += '.' + classes.map(cssEscape).join('.');
      if (node.id && /^[A-Za-z][\w-]*$/.test(node.id)) {
        parts.unshift('#' + cssEscape(node.id));
        break;
      }
      const parent = node.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      node = parent;
    }
    return parts.join(' > ');
  }

  function isOurs(el) {
    try {
      return !!(el && el.closest && el.closest('#' + UI_ID));
    } catch (e) {
      return false;
    }
  }

  const OVERLAY_TAGS = new Set(['ytd-popup-container', 'tp-yt-paper-dialog', 'tp-yt-iron-overlay-backdrop', 'tp-yt-paper-toast']);
  const OVERLAY_TOKENS = /(?:^|[\s_-])(?:modal|popup|overlay|dialog|drawer|lightbox)(?:$|[\s_-])/i;

  function isOverlayContainer(el) {
    if (!el || el.nodeType !== 1) return false;
    if (OVERLAY_TAGS.has(el.tagName.toLowerCase())) return true;
    if (el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') return true;
    const bag = (el.getAttribute('class') || '') + ' ' + (el.id || '');
    return OVERLAY_TOKENS.test(bag);
  }

  // Site com shadow DOM (YouTube, Polymer): elementFromPoint devolve o host,
  // nao o elemento interno. Descer nos shadow roots abertos resolve isso.
  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    let guard = 0;
    while (el && el.shadowRoot && guard++ < 8) {
      const inner = el.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  // Sobe do elemento clicado ate o container do popup (dialogo/modal/overlay).
  // Sem isso o usuario acaba escondendo um <span> inutil e o popup continua.
  function blockTarget(el) {
    if (!el || el.nodeType !== 1) return el;
    const viewport = window.innerWidth * window.innerHeight;
    let node = el;
    let found = el;
    let guard = 0;
    while (node && node.nodeType === 1 && guard++ < 12) {
      if (isOverlayContainer(node)) return node;
      let pos = '';
      let area = 0;
      try {
        pos = getComputedStyle(node).position;
        const r = node.getBoundingClientRect();
        area = r.width * r.height;
      } catch (e) { /* ignora */ }
      if ((pos === 'fixed' || pos === 'sticky') && area > viewport * 0.25) found = node;
      const parent = node.parentElement || (node.getRootNode && node.getRootNode().host) || null;
      if (!parent || parent === document.body || parent === document.documentElement) break;
      node = parent;
    }
    return found;
  }

  // CSS nao atravessa shadow root: para esconder algo de dentro dele, o alvo
  // tem que ser o host que vive no documento.
  function toDocumentElement(el) {
    let node = el;
    let guard = 0;
    while (node && guard++ < 8) {
      const root = node.getRootNode ? node.getRootNode() : null;
      if (!root || root === document) return node;
      if (!root.host) return node;
      node = root.host;
    }
    return node;
  }

  // Elemento descendente bem especifico (custom element raro) para montar
  // "container:has(child)" em vez de esconder TODO container do site.
  function distinctiveDescendant(el) {
    if (!el || !el.querySelectorAll) return null;
    let best = null;
    let bestCount = Infinity;
    const all = el.querySelectorAll('*');
    for (let i = 0; i < all.length && i < 400; i++) {
      const tag = all[i].tagName.toLowerCase();
      if (!tag.includes('-')) continue;
      const count = document.getElementsByTagName(all[i].tagName).length;
      if (count < bestCount) { bestCount = count; best = tag; }
    }
    return bestCount <= 3 ? best : null;
  }

  // YouTube/Polymer deixa o backdrop escuro na tela quando o dialogo some.
  function clearLeftoverBackdrops() {
    try {
      const openDialog = document.querySelector('tp-yt-paper-dialog[aria-hidden="false"], tp-yt-paper-dialog.opened, tp-yt-paper-dialog[opened]');
      if (openDialog) return;
      document.querySelectorAll('tp-yt-iron-overlay-backdrop.opened').forEach((bd) => bd.remove());
    } catch (e) { /* ignora */ }
  }

  function buildUi() {
    const box = document.createElement('div');
    box.id = UI_ID + '-box';
    Object.assign(box.style, {
      position: 'fixed',
      pointerEvents: 'none',
      zIndex: '2147483646',
      border: '2px solid #4ea1ff',
      background: 'rgba(78, 161, 255, 0.16)',
      boxSizing: 'border-box',
      borderRadius: '3px',
      display: 'none',
      transition: 'all 40ms linear'
    });

    const bar = document.createElement('div');
    bar.id = UI_ID + '-bar';
    Object.assign(bar.style, {
      position: 'fixed',
      zIndex: '2147483647',
      left: '50%',
      bottom: '24px',
      transform: 'translateX(-50%)',
      background: '#0b1220',
      color: '#e8eefc',
      font: '13px/1.4 system-ui, -apple-system, Segoe UI, sans-serif',
      padding: '10px 12px',
      borderRadius: '10px',
      boxShadow: '0 12px 40px rgba(0,0,0,.45)',
      display: 'none',
      gap: '10px',
      alignItems: 'center',
      maxWidth: '92vw'
    });
    bar.id = UI_ID + '-bar';

    const label = document.createElement('span');
    label.id = UI_ID + '-label';
    label.style.cssText = 'max-width:52vw;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#9fb3d1;font-family:ui-monospace,monospace;font-size:12px';

    const block = document.createElement('button');
    block.textContent = 'Bloquear';
    block.style.cssText = 'background:#2f7cf6;color:#fff;border:0;border-radius:7px;padding:7px 12px;font:inherit;font-weight:600;cursor:pointer';

    const cancel = document.createElement('button');
    cancel.textContent = 'Cancelar';
    cancel.style.cssText = 'background:#1b2740;color:#cfe0ff;border:0;border-radius:7px;padding:7px 12px;font:inherit;cursor:pointer';

    bar.appendChild(label);
    bar.appendChild(block);
    bar.appendChild(cancel);

    const ui = document.createElement('div');
    ui.id = UI_ID;
    ui.appendChild(box);
    ui.appendChild(bar);
    (document.body || document.documentElement).appendChild(ui);

    return { ui, box, bar, label, block, cancel };
  }

  function startPicker(mode) {
    if (window.top !== window) return;
    if (picker) return;
    const { ui, box, bar, label, block, cancel } = buildUi();
    let selected = null;
    let hovered = null;

    const toast = document.createElement('div');
    toast.id = UI_ID + '-toast';
    Object.assign(toast.style, {
      position: 'fixed',
      zIndex: '2147483647',
      left: '50%',
      bottom: '86px',
      transform: 'translateX(-50%)',
      background: '#12351f',
      color: '#c7f5d8',
      border: '1px solid #2f7d4f',
      padding: '8px 12px',
      borderRadius: '8px',
      font: '13px system-ui, sans-serif',
      display: 'none'
    });
    (document.body || document.documentElement).appendChild(toast);

    function placeBox(el) {
      const r = el.getBoundingClientRect();
      Object.assign(box.style, {
        display: 'block',
        left: r.left + 'px',
        top: r.top + 'px',
        width: r.width + 'px',
        height: r.height + 'px'
      });
    }

    function pickTarget(x, y) {
      const raw = deepElementFromPoint(x, y);
      if (!raw || isOurs(raw)) return null;
      return toDocumentElement(blockTarget(raw));
    }

    function onMove(e) {
      const el = pickTarget(e.clientX, e.clientY);
      if (!el || el === document.documentElement) return;
      hovered = el;
      placeBox(el);
      label.textContent = selectorFor(el).slice(0, 120);
    }

    function onClick(e) {
      if (isOurs(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      const el = pickTarget(e.clientX, e.clientY);
      if (!el || el === document.documentElement) return;
      selected = el;
      placeBox(el);
      bar.style.display = 'flex';
      if (mode === 'zap') {
        finish(true);
      }
    }

    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    }

    async function finish(remove) {
      if (!picker) return;
      const el = selected;
      let selector = el ? selectorFor(el) : '';
      if (el && selector && isOverlayContainer(el)) {
        const child = distinctiveDescendant(el);
        if (child && !selector.includes(':has(')) selector += ':has(' + child + ')';
      }
      if (remove && (!el || !selector || targetsPageRoot(selector))) {
        toast.textContent = 'Seletor inválido: escolha um elemento dentro da página';
        toast.style.display = 'block';
        setTimeout(() => { toast.style.display = 'none'; }, 2600);
        return;
      }
      cleanup();
      if (!remove || !el) return;
      el.remove();
      clearLeftoverBackdrops();
      addCssRule(selector);
      const response = await send({ type: 'snoop:pickerSave', host: HOST, selector });
      if (response && response.ok) {
        toast.textContent = 'Bloqueado: ' + selector.slice(0, 70);
        toast.style.display = 'block';
        setTimeout(() => { toast.style.display = 'none'; }, 2200);
      }
    }

    function cleanup() {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      ui.remove();
      setTimeout(() => { toast.remove(); }, 3000);
      picker = null;
    }

    block.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      finish(true);
    });
    cancel.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    });

    picker = { ui, cleanup };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    bar.style.display = 'flex';
    label.textContent = mode === 'zap' ? 'Clique no elemento para remover' : 'Clique no elemento para bloquear';
  }

  /* ------------------------------------------------------------------ */
  /* URL picker: clique num link e o domínio vem pronto para bloquear     */
  /* ------------------------------------------------------------------ */

  function absoluteHttp(raw) {
    try {
      const abs = new URL(raw, location.href);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return null;
      return { url: abs.href, host: abs.hostname };
    } catch (e) {
      return null;
    }
  }

  // aceita "exemplo.com.br", "exemplo.com/x", "https://exemplo.com" e devolve o host
  function hostFromInput(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const comEsquema = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
    const alvo = absoluteHttp(comEsquema ? text : 'https://' + text.replace(/^\/+/, ''));
    return alvo ? alvo.host : '';
  }

  function startUrlPicker() {
    if (window.top !== window) return;
    if (picker) return;
    const { ui, box, bar, label, block, cancel } = buildUi();
    let alvo = null;      // { host, url }
    let clicado = false;

    const toast = document.createElement('div');
    Object.assign(toast.style, {
      position: 'fixed', zIndex: '2147483647', left: '50%', bottom: '86px',
      transform: 'translateX(-50%)', background: '#12351f', color: '#c7f5d8',
      border: '1px solid #2f7d4f', padding: '8px 12px', borderRadius: '8px',
      font: '13px system-ui, sans-serif', display: 'none', maxWidth: '90vw'
    });
    (document.body || document.documentElement).appendChild(toast);

    function aviso(texto) {
      toast.textContent = texto;
      toast.style.display = 'block';
      setTimeout(() => { toast.style.display = 'none'; }, 2600);
    }

    function linkEm(x, y) {
      const raw = deepElementFromPoint(x, y);
      if (!raw || isOurs(raw)) return null;
      const el = raw.closest ? raw.closest('a[href], area[href], iframe[src]') : null;
      if (!el) return null;
      const alvoLink = absoluteHttp(el.getAttribute('href') || el.getAttribute('src') || '');
      if (!alvoLink) return null;
      return { el, ...alvoLink };
    }

    function pintar(el, host) {
      const r = el.getBoundingClientRect();
      Object.assign(box.style, {
        display: 'block', left: r.left + 'px', top: r.top + 'px',
        width: r.width + 'px', height: r.height + 'px'
      });
      label.textContent = host;
    }

    function onMove(e) {
      if (clicado) return;
      const achado = linkEm(e.clientX, e.clientY);
      if (!achado) { box.style.display = 'none'; return; }
      pintar(achado.el, achado.host);
    }

    function selecionar(host, url, el) {
      alvo = { host, url };
      clicado = true;
      if (el) pintar(el, host); else box.style.display = 'none';
      label.textContent = 'Bloquear ' + host + '?';
      bar.style.display = 'flex';
    }

    function onClick(e) {
      if (isOurs(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      const achado = linkEm(e.clientX, e.clientY);
      // clique num link: pega o domínio dele; clique no vazio: pega o site atual
      if (achado) selecionar(achado.host, achado.url, achado.el);
      else selecionar(HOST, location.href, null);
    }

    function onKey(e) {
      if (e.key === 'Escape') { e.preventDefault(); finish(); }
      if (e.key === 'Enter' && alvo) { e.preventDefault(); bloquear(); }
    }

    async function bloquear() {
      if (!alvo) return;
      const host = alvo.host;
      cleanup();
      const resposta = await send({ type: 'snoop:setBlocked', host, blocked: true });
      if (resposta && resposta.ok) {
        aviso('Bloqueado: ' + host + (host === HOST ? ' — recarregue a página' : ''));
      } else {
        aviso('Não foi possível bloquear ' + host);
      }
    }

    function cleanup() {
      document.removeEventListener('mousemove', onMove, true);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
      ui.remove();
      setTimeout(() => { toast.remove(); }, 3000);
      picker = null;
    }

    function finish() {
      cleanup();
    }

    block.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      bloquear();
    });

    cancel.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      finish();
    });

    picker = { ui, cleanup };
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    bar.style.display = 'flex';
    block.textContent = 'Bloquear';
    cancel.textContent = 'Cancelar';
    label.textContent = 'Clique no link para pegar o domínio';
  }
})();
