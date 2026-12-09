/*!
 * Snoop Blocker - neutraliza o sequestro de clique (popunder) do skidrowreloaded.com
 *
 * No primeiro clique o site cria um <div id="dontfoid"> transparente, fixo,
 * com z-index 2147483647, cobrindo a pagina inteira. O proximo clique cai nesse
 * div, que abre um popunder em outra aba e impede o link de verdade de abrir.
 * Por isso o download escolhido nunca aparece e surge uma propaganda no lugar.
 *
 * Como o script e inline (nada passa pela rede), lista de filtros e DNS nao
 * resolvem: precisa de um script no mundo da pagina, em document_start.
 *
 * O que este arquivo faz:
 *  1. remove o div do popunder e overlays de anuncio que ficam por cima;
 *  2. desarma a API de popunder do site (aclib.runPop) nas paginas de lista;
 *  3. mantem o detector de anti-adblock satisfeito e remove o aviso de links.
 *
 * O popunder aberto por window.open e barrado em guard.js (mundo isolado,
 * fora do alcance do site). Autocontido.
 */
(function () {
  'use strict';
  var host = '';
  function isPostPage() {
    try { return /\/\d{4}\//.test(String(location.pathname || '')) && /\/\d{4}\//.test(String(document.referrer || '')); } catch (e) { return false; }
  }
  try { host = String(location.hostname || ''); } catch (e) {}
  if (!/(^|\.)skidrowreloaded\.com$/i.test(host)) return;
  var w = window;
  if (w.__snoopSkidrow) return;
  w.__snoopSkidrow = '1.0.13';

  var removed = 0;

  /* 1. remove o overlay do popunder e as zonas de anuncio que ficam por cima */
  function removeTraps(root) {
    if (!root || !root.querySelectorAll) return;
    var list = root.querySelectorAll('div#dontfoid, div[znid]');
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (!el.parentNode) continue;
      var id = el.id || '';
      if (id === 'snoop-picker-ui' || id === 'snoop-cosmetic-style') continue;
      var z = 0;
      try { z = parseInt(w.getComputedStyle(el).zIndex || '0', 10) || 0; } catch (e) {}
      var trap = id === 'dontfoid' || (z >= 1000000 && el.tagName === 'DIV') || (el.getAttribute('znid') && el.tagName === 'DIV' && z > 1000);
      if (trap) {
        removed++;
        try { el.parentNode.removeChild(el); } catch (e) {}
      }
    }
  }

  /* 3. detector de anti-adblock satisfeito */
  function calmDetector() {
    try {
      if ('runPop' in w && typeof w.runPop === 'undefined') w.runPop = function () { return null; };
      if (typeof w.advanced_ads_adblocker_test !== 'undefined') w.advanced_ads_adblocker_test = true;
    } catch (e) {}
  }

  /* aviso do site que impede abrir os links DDL */
  function dropNotice() {
    var btn = null;
    try { btn = document.getElementById('closeNoticeBtn'); } catch (e) {}
    if (btn) { try { btn.click(); } catch (e) {} }
    var blocks = document.querySelectorAll('div');
    for (var i = 0; i < blocks.length; i++) {
      var b = blocks[i];
      var txt = b.textContent || '';
      if (txt.length > 0 && txt.length < 500 && /currently preventing|ad extension/i.test(txt)) {
        try { b.parentNode && b.parentNode.removeChild(b); } catch (e) {}
      }
    }
  }

  function tick() {
    if (!isPostPage()) disarmPop();
    removeTraps(document);
    calmDetector();
    dropNotice();
  }

  /* varredura limitada: 600 x 500 ms (cobre a navegacao inteira) e para sozinha */
  var runs = 0;
  var timer = setInterval(function () {
    runs++;
    tick();
    if (runs >= 600) clearInterval(timer);
  }, 500);

  try {
    document.addEventListener('DOMContentLoaded', tick, true);
  } catch (e) {}

  tick();
})();