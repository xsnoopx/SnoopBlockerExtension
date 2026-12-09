/*!
 * Snoop Blocker - cancela popunders que o site abre por window.open.
 *
 * Roda no mundo isolado do content script (por isso o site nao ve nem
 * substitui este gancho) e sonda window.open em intervalos curtos: quando
 * o popunder tentar abrir, a janela e fechada na hora. Autocontido.
 */
(function () {
  'use strict';
  var host = '';
  try { host = String(location.hostname || ''); } catch (e) {}
  if (!/(^|\.)skidrowreloaded\.com$/i.test(host)) return;
  if (window.__snoopGuard) return;
  window.__snoopGuard = '1.0.13';
  try { window.__snoopGuardStart = Date.now(); } catch (e) {}

  /* dominios de popunder conhecidos + URLs de campanha de rede de anuncio */
  var AD = /(?:grwptraq|affs\.[a-z]+|jugabet|meteorocasino|adbtgcdn|propellerads|popads|popcash|onclickads|adservetx|alitems|nonesualiked|browserpro\.online|adcash|aliexpress\.com\/e\/|s\.click\.)/i;
  var TRACK = /(?:[?&](creative_id|serial|anid|qtag|tsrc|affid|cid|dp|al)=|\/(redirect|regtel|signup|click\.php|click|visit|track)\b)/i;
  var closed = 0;
  var lastGesture = -1e9;

  var now = function () { try { return Date.now(); } catch (e) { return 0; } };
  var mark = function () { lastGesture = now(); };
  try {
    document.addEventListener('mousedown', mark, true);
    document.addEventListener('touchstart', mark, true);
    document.addEventListener('keydown', mark, true);
  } catch (e) {}

  /* re-embrulha sempre: o proprio site troca window.open de tempos em tempos */
  function wrap() {
    var orig = window.open;
    if (!orig || orig.__snoopGuard) return;
    var wrapped = function () {
      var url = arguments.length ? String(arguments[0] || '') : '';
      var fresh = now() - lastGesture < 1500;
      /* popunder: URL de campanha anunciada ou janela aberta sem clique recente */
      if (!fresh || AD.test(url) || TRACK.test(url)) {
        closed++;
        return null;
      }
      var r = orig.apply(window, arguments);
      try { window.__snoopOpened = (window.__snoopOpened || []).concat([url.slice(0, 120)]).slice(-8); } catch (e) {}
      return r;
    };
    wrapped.__snoopGuard = true;
    wrapped.__snoopOrig = orig.__snoopOrig || orig;
    try { window.open = wrapped; } catch (e) {}
  }

  var probe = setInterval(wrap, 30);
  wrap();
  try { window.__snoopGuardOn = '1.0.13'; } catch (e) {}
  var guard = document.createElement('div');
  guard.id = 'snoop-guard';
  guard.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;opacity:0;pointer-events:none;z-index:-1;';
  var attach = function () {
    try { if (document.body && !guard.parentNode) document.body.appendChild(guard); } catch (e) {}
  };
  attach();
  try { document.addEventListener('DOMContentLoaded', attach, true); } catch (e) {}

  setTimeout(function () { clearInterval(probe); }, 300000);
})();