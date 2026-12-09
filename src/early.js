/**
 * AntiAdBlock Core (AABC) early neutralizer for fcportables.com.
 *
 * AABC ships an inline bootstrap (id="antiadblock-core-js") that builds its
 * "Something is blocking ads" modal, and its CSS locks scrolling even when the
 * modal is not shown. DNR cannot block inline scripts, so this runs at
 * document_start in the page's MAIN world, before the inline bootstrap.
 *
 * The bootstrap exits early when `_cfx` is in the future or when one of the
 * `__tlm`/`__tlx` flags is set. We set all three and refresh the timestamp on
 * every visit. We also unlock vertical scrolling, because the AABC stylesheet
 * applies `overflow: hidden` to <body> independently of the modal.
 */
(() => {
  'use strict';

  const unlock = () => {
    try {
      if (document.documentElement) {
        document.documentElement.style.setProperty('overflow-y', 'auto', 'important');
      }
      if (document.body) {
        document.body.style.setProperty('overflow-y', 'auto', 'important');
      }
    } catch (e) {}
  };

  try {
    localStorage.setItem('_cfx', String(Date.now() + 24 * 60 * 60 * 1000));
  } catch (e) {
    // localStorage can be disabled; the window flags below still work.
  }
  try {
    window.__tlm = 1;
    window.__tlx = 1;
    window.__aabcL = 1;
  } catch (e) {}

  unlock();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', unlock, { once: true });
  }

  // AABC may apply its stylesheet a few seconds after load. Re-apply with a
  // bounded interval; a MutationObserver here would observe our own style
  // writes and loop forever, hanging the page.
  let ticks = 0;
  const timer = setInterval(() => {
    unlock();
    if (++ticks >= 20) clearInterval(timer);
  }, 500);
})();
