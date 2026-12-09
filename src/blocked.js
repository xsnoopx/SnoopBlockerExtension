'use strict';

/**
 * Página exibida quando o DNR barra uma navegação para um site da lista
 * "Sites bloqueados" (o service worker troca a página de erro do Chrome por
 * esta, passando host/regra/URL original).
 */

const $ = (id) => document.getElementById(id);

const params = new URLSearchParams(location.search);
const host = (params.get('host') || '').toLowerCase();
const rule = (params.get('rule') || host).toLowerCase();
// Só devolvemos o usuário para http(s) — nunca para javascript: ou data:.
const rawTarget = params.get('u') || '';
const target = /^https?:\/\//i.test(rawTarget) ? rawTarget : (host ? 'https://' + host + '/' : '');

$('host').textContent = rule || 'domínio bloqueado';
document.title = (rule || 'Site') + ' bloqueado — Snoop Blocker';

function send(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response) return reject(new Error('sem resposta do service worker'));
      if (!response.ok) return reject(new Error(response.error || 'erro'));
      resolve(response.result);
    });
  });
}

$('unblock').addEventListener('click', async () => {
  if (!rule) return;
  const button = $('unblock');
  button.disabled = true;
  try {
    await send({ type: 'snoop:setBlocked', host: rule, blocked: false });
    $('status').textContent = rule + ' foi desbloqueado. Abrindo…';
    if (target) location.replace(target);
  } catch (e) {
    button.disabled = false;
    $('status').textContent = 'Não foi possível desbloquear: ' + e.message;
  }
});

$('manage').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
});

$('back').addEventListener('click', () => {
  if (history.length > 1) history.back();
  else chrome.runtime.openOptionsPage();
});
