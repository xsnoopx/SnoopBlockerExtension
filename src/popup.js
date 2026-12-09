'use strict';

const $ = (id) => document.getElementById(id);

function api(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response) return reject(new Error('sem resposta'));
      if (!response.ok) return reject(new Error(response.error || 'erro'));
      resolve(response.result);
    });
  });
}

let tab = null;
let host = '';

async function getTab() {
  // A real popup is anchored on the page tab, but the page can also be opened
  // in a tab (tests, chrome-extension:// URLs). In that case fall back to the
  // most recently used http(s) tab in this window.
  const tabs = await chrome.tabs.query({ currentWindow: true });
  const web = tabs.filter((t) => t.url && /^https?:/.test(t.url));
  const active = web.find((t) => t.active);
  if (active) return active;
  web.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return web[0] || null;
}

function renderState(state) {
  const siteOn = !!state.siteEnabled;
  $('site-toggle').checked = siteOn;
  $('host').textContent = host || 'página interna';
  const label = $('site-state');
  if (!state.globalEnabled) {
    label.textContent = 'Global desligado · site ' + (siteOn ? 'ativo' : 'desativado');
    label.className = 'site-state off';
  } else {
    label.textContent = siteOn ? 'Ativo neste site' : 'Desativado neste site';
    label.className = 'site-state ' + (siteOn ? 'on' : 'off');
  }
  // A linha de lista/quota saiu da tela inicial: o status agora só aparece
  // quando há aviso ou erro (o CSS esconde quando está vazio).
  $('status').textContent = '';
}

async function refresh() {
  tab = await getTab();
  if (!tab || !tab.url || !/^https?:/.test(tab.url)) {
    $('host').textContent = 'página interna';
    $('site-state').textContent = 'Abra um site http(s)';
    $('site-state').className = 'site-state';
    $('site-toggle').disabled = true;
    $('pick').disabled = true;
    $('zap').disabled = true;
    $('status').textContent = 'Abra uma página http(s) para usar o Snoop.';
    return;
  }
  host = new URL(tab.url).hostname;
  try {
    const state = await api('snoop:state', { host });
    renderState(state);
    const stats = await api('snoop:stats', { tabId: tab.id });
    $('blocked').textContent = stats.count || 0;
    const cosmetic = await api('snoop:cosmetic', { host });
    $('cosmetic').textContent = cosmetic.disabled ? 0 : (cosmetic.count || 0);
    if (cosmetic.disabled) {
      $('status').innerHTML = '<span class="warn">site liberado nesta sessão</span>';
    }
  } catch (e) {
    $('status').textContent = 'Erro: ' + e.message;
  }
}

$('site-toggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    await api('snoop:setSite', { host, enabled });
    await chrome.tabs.sendMessage(tab.id, { type: 'snoop:refresh' }).catch(() => {});
    await refresh();
  } catch (err) {
    e.target.checked = !enabled;
    $('status').textContent = 'Erro: ' + err.message;
  }
});

async function startPicker(mode) {
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'snoop:picker', mode });
    window.close();
  } catch (e) {
    $('status').textContent = 'Não foi possível iniciar nesta página.';
  }
}

$('pick').addEventListener('click', () => startPicker('pick'));
$('zap').addEventListener('click', () => startPicker('zap'));

/* ------------------------------------------------------------------ */
/* Bloquear site: captura o endereço da página e oferece o bloqueio     */
/* ------------------------------------------------------------------ */

function animarPainel(abrir) {
  $('block-panel').classList.toggle('hidden', !abrir);
  $('block-site').classList.toggle('open', abrir);
  if (abrir) {
    $('block-input').value = host || '';
    $('block-msg').textContent = '';
    $('block-msg').className = 'short-msg';
    setTimeout(() => {
      $('block-panel').scrollIntoView({ block: 'nearest' });
      $('block-input').focus();
      $('block-input').select();
    }, 40);
  }
}

// aceita "exemplo.com.br", "exemplo.com/x" e "https://exemplo.com/x"
function hostFromInput(value) {
  const texto = String(value || '').trim();
  if (!texto) return '';
  const comEsquema = /^[a-z][a-z0-9+.-]*:\/\//i.test(texto);
  try {
    const url = new URL(comEsquema ? texto : 'https://' + texto.replace(/^\/+/, ''));
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.hostname;
  } catch (e) {
    return '';
  }
}

function msgBlock(texto, tipo) {
  const el = $('block-msg');
  el.textContent = texto;
  el.className = 'short-msg' + (tipo ? ' ' + tipo : '');
}

async function aplicarBloqueio(valor, bloquear) {
  const alvo = hostFromInput(valor);
  if (!alvo) {
    msgBlock('Digite um site válido, ex.: exemplo.com.br', 'err');
    return;
  }
  try {
    await api('snoop:setBlocked', { host: alvo, blocked: bloquear });
    msgBlock((bloquear ? 'Bloqueado: ' : 'Desbloqueado: ') + alvo, 'ok');
    $('block-input').value = '';
    if (bloquear && alvo === host && tab && tab.id != null) {
      setTimeout(() => { chrome.tabs.reload(tab.id); }, 450);
    } else {
      refresh();
    }
  } catch (e) {
    msgBlock('Erro: ' + e.message, 'err');
  }
}

$('block-site').addEventListener('click', () => {
  animarPainel($('block-panel').classList.contains('hidden'));
});
$('block-cancel').addEventListener('click', () => animarPainel(false));
$('block-go').addEventListener('click', () => aplicarBloqueio($('block-input').value, true));
$('block-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    aplicarBloqueio($('block-input').value, true);
  }
  if (e.key === 'Escape') animarPainel(false);
});

/* ---------- captura de link (com injeção sob demanda) ---------- */

function pingTab(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, { type: 'snoop:ping' }, (response) => {
        if (chrome.runtime.lastError) return resolve(null);
        resolve(response || null);
      });
    } catch (e) {
      resolve(null);
    }
  });
}

// A aba pode ter sido aberta antes de a extensão ser atualizada: nesse caso o
// content script antigo não responde (ou não conhece o modo link) e nós
// injetamos o atual antes de abrir o capturador.
async function prepararCaptura(tabId) {
  let resposta = await pingTab(tabId);
  if (!resposta || !resposta.linkPicker) {
    try {
      await chrome.scripting.executeScript({ target: { tabId, allFrames: false }, files: ['src/content.js'] });
    } catch (e) { /* página protegida */ }
    resposta = await pingTab(tabId);
  }
  return !!(resposta && resposta.linkPicker);
}

$('block-capture').addEventListener('click', async () => {
  if (!tab || !tab.url || !/^https?:/.test(tab.url)) {
    msgBlock('Abra um site http(s) para capturar links.', 'err');
    return;
  }
  const pronto = await prepararCaptura(tab.id);
  if (!pronto) {
    msgBlock('Não deu para capturar nesta página. Recarregue a aba (F5) e tente de novo.', 'err');
    return;
  }
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'snoop:picker', mode: 'link' });
    window.close();
  } catch (e) {
    msgBlock('Não foi possível capturar nesta página.', 'err');
  }
});

$('options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

/* ---------- doação ---------- */

const PIX_CODE = '00020126370014br.gov.bcb.pix0115xsnoopx@msn.com5204000053039865802BR5916SNOOP RADIO ETS26006BRASIL62070503***6304BC64';
const DISCORD_URL = 'https://discord.com/users/791789988315398165';
const donateModal = $('donate-modal');

function openDonate() {
  donateModal.hidden = false;
  $('donate-status').textContent = '';
}

function closeDonate() {
  donateModal.hidden = true;
}

async function copyPix() {
  try {
    await navigator.clipboard.writeText(PIX_CODE);
  } catch (e) {
    const area = document.createElement('textarea');
    area.value = PIX_CODE;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  $('donate-status').textContent = 'Código Pix copiado!';
}

$('donate-open').addEventListener('click', openDonate);
$('donate-close').addEventListener('click', closeDonate);
$('btn-pix').addEventListener('click', copyPix);
$('btn-copy-pix').addEventListener('click', copyPix);
$('btn-discord').addEventListener('click', () => {
  chrome.tabs.create({ url: DISCORD_URL });
});

donateModal.addEventListener('click', (event) => {
  if (event.target === donateModal) closeDonate();
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !donateModal.hidden) closeDonate();
});
refresh();
