'use strict';

const $ = (id) => document.getElementById(id);

function api(type, payload = {}) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ type, ...payload }, (response) => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      if (!response) return reject(new Error('sem resposta do service worker'));
      if (!response.ok) return reject(new Error(response.error || 'erro'));
      resolve(response.result);
    });
  });
}

let toastTimer = null;
function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.className = 'toast show' + (isError ? ' error' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3800);
}

const TITLES = {
  general: ['Geral', 'Estado do bloqueador e sites liberados.'],
  lists: ['Listas', 'Snoop List, listas pessoais e fontes compiladas.'],
  filters: ['Filtros', 'Suas regras de rede e cosméticas.'],
  ai: ['IA / Ponte', 'Sincronize filtros editados por uma IA local.'],
  advanced: ['Avançado', 'Diagnóstico e manutenção.']
};

document.querySelectorAll('.nav').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav').forEach((b) => b.classList.toggle('active', b === btn));
    const tab = btn.dataset.tab;
    document.body.dataset.tab = tab;
    document.querySelectorAll('.tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + tab));
    $('page-title').textContent = TITLES[tab][0];
    $('page-sub').textContent = TITLES[tab][1];
  });
});

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'text') node.textContent = v;
    else if (k === 'className') node.className = v;
    else if (k === 'html') node.innerHTML = v;
    else node.setAttribute(k, v);
  }
  for (const c of children) node.appendChild(c);
  return node;
}

function renderRulesets(meta, enabled) {
  const box = $('rulesets');
  box.textContent = '';
  const defs = [
    ['snoop', 'Snoop List', 'Lista única: base + core + extras + HaGeZi PRO, sem duplicatas (~237 mil regras).']
  ];
  for (const [id, name, desc] of defs) {
    const info = (meta.rulesets && meta.rulesets[id]) || {};
    const on = enabled.includes(id);
    const input = el('input', { type: 'checkbox' });
    input.checked = on;
    input.dataset.id = id;
    input.addEventListener('change', async () => {
      try {
        const res = await api('snoop:setRuleset', { id, enabled: input.checked });
        if (res.error) throw new Error(res.error);
        toast(name + (input.checked ? ' ativado' : ' desativado'));
        await refresh();
      } catch (e) {
        input.checked = !input.checked;
        toast(e.message, true);
      }
    });
    const sw = el('label', { className: 'switch' }, [input, el('span', { className: 'slider' })]);
    box.appendChild(el('div', { className: 'ruleset' + (on ? '' : ' disabled') }, [
      sw,
      el('div', { className: 'meta' }, [
        el('div', { className: 'name', text: name }),
        el('div', { className: 'desc', text: desc })
      ]),
      el('div', { className: 'count', text: info.rules != null ? info.rules.toLocaleString('pt-BR') : '—' })
    ]));
  }
}

function renderSources(meta) {
  const box = $('sources');
  box.textContent = '';
  for (const s of meta.sources || []) {
    box.appendChild(el('div', { className: 'source' }, [
      el('span', {}, [el('b', { text: s.name }), document.createTextNode('  ' + s.id)]),
      el('span', { className: 'n', text: Number(s.network).toLocaleString('pt-BR') + ' regras' })
    ]));
  }
}

function formatWhen(iso) {
  if (!iso) return 'nunca';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('pt-BR');
}

function renderPersonalLists(lists) {
  const box = $('personal-lists');
  box.textContent = '';
  if (!lists || !lists.length) {
    box.appendChild(el('p', { className: 'muted small', text: 'Nenhuma lista pessoal adicionada.' }));
    return;
  }
  for (const list of lists) {
    const toggle = el('input', { type: 'checkbox' });
    toggle.checked = list.enabled !== false;
    toggle.addEventListener('change', async () => {
      try {
        await api('snoop:setPersonalList', { id: list.id, enabled: toggle.checked });
        toast(list.name + (toggle.checked ? ' ativada' : ' desativada'));
        await refresh();
      } catch (e) {
        toggle.checked = !toggle.checked;
        toast(e.message, true);
      }
    });
    const actions = el('div', { className: 'pl-actions' });
    if (list.url) {
      const refreshBtn = el('button', { className: 'btn small', text: 'Atualizar' });
      refreshBtn.addEventListener('click', async () => {
        refreshBtn.disabled = true;
        try {
          await api('snoop:refreshPersonalList', { id: list.id });
          toast('Lista atualizada: ' + list.name);
          await refresh();
        } catch (e) {
          toast(e.message, true);
          await refresh();
        } finally {
          refreshBtn.disabled = false;
        }
      });
      actions.appendChild(refreshBtn);
    }
    const removeBtn = el('button', { className: 'btn small danger', text: 'Remover' });
    removeBtn.addEventListener('click', async () => {
      if (!confirm('Remover a lista “' + list.name + '”?')) return;
      try {
        await api('snoop:removePersonalList', { id: list.id });
        toast('Lista removida');
        await refresh();
      } catch (e) {
        toast(e.message, true);
      }
    });
    actions.appendChild(removeBtn);
    const meta = el('div', { className: 'pl-meta' }, [
      el('div', { className: 'pl-name', text: list.name }),
      el('div', { className: 'pl-desc', text: (list.url || 'conteúdo colado') + ' · ' + formatWhen(list.updatedAt) }),
      el('div', {
        className: 'pl-counts',
        text: (list.rules || 0).toLocaleString('pt-BR') + ' regras de rede · ' +
          (list.cosmetic || 0).toLocaleString('pt-BR') + ' cosméticos'
      })
    ]);
    if (list.error) meta.appendChild(el('div', { className: 'pl-error', text: list.error }));
    box.appendChild(el('div', { className: 'personal-list' + (list.enabled === false ? ' disabled' : '') }, [
      el('label', { className: 'switch' }, [toggle, el('span', { className: 'slider' })]),
      meta,
      actions
    ]));
  }
}

function renderDisabled(sites, allowlist) {
  const box = $('disabled-sites');
  box.textContent = '';
  const all = [
    ...(sites || []).map((h) => ({ host: h, kind: 'popup' })),
    ...(allowlist || []).map((h) => ({ host: h, kind: 'allowlist' }))
  ];
  if (!all.length) {
    box.appendChild(el('span', { className: 'muted small', text: 'Nenhum site desativado.' }));
    return;
  }
  for (const item of all) {
    const btn = el('button', { title: 'Remover', text: '×' });
    btn.addEventListener('click', async () => {
      try {
        if (item.kind === 'popup') {
          await api('snoop:setSite', { host: item.host, enabled: true });
        } else {
          const next = (allowlist || []).filter((h) => h !== item.host);
          await api('snoop:setAllowlist', { allowlist: next });
          $('allowlist').value = next.join('\n');
        }
        await refresh();
      } catch (e) {
        toast(e.message, true);
      }
    });
    box.appendChild(el('span', { className: 'chip' }, [
      document.createTextNode(item.host + (item.kind === 'allowlist' ? ' (allowlist)' : '')),
      btn
    ]));
  }
}

function renderBlocked(sites) {
  const box = $('blocked-sites');
  box.textContent = '';
  const list = sites || [];
  if (!list.length) {
    box.appendChild(el('span', { className: 'muted small', text: 'Nenhum site bloqueado.' }));
    return;
  }
  for (const host of list) {
    const btn = el('button', { title: 'Desbloquear', text: '×' });
    btn.addEventListener('click', async () => {
      try {
        await api('snoop:setBlocked', { host, blocked: false });
        toast(host + ' desbloqueado');
        await refresh();
      } catch (e) {
        toast(e.message, true);
      }
    });
    box.appendChild(el('span', { className: 'chip' }, [document.createTextNode(host), btn]));
  }
}

async function refresh() {
  const state = await api('snoop:state', { host: '' });
  $('global-toggle').checked = state.globalEnabled;
  $('version').textContent = 'v' + (chrome.runtime.getManifest().version || '1.0.0');
  $('quota').textContent = state.availableStaticRules != null
    ? 'quota ' + state.availableStaticRules.toLocaleString('pt-BR')
    : 'quota —';
  $('allowlist').value = (state.settings.allowlist || []).join('\n');
  renderDisabled(state.settings.disabledSites, state.settings.allowlist);
  renderBlocked(state.settings.blockedSites || []);
  $('blocked-close').checked = state.settings.blockedAction !== 'notice';
  renderRulesets(state.meta || {}, state.rulesetsEnabled || []);
  renderSources(state.meta || {});
  renderPersonalLists(state.settings.personalLists || []);
  const total = (state.meta.rulesets.snoop && state.meta.rulesets.snoop.rules) || 0;
  $('quota-note').textContent = total
    ? total.toLocaleString('pt-BR') + ' regras ativas. Quota livre: ' +
      (state.availableStaticRules != null ? state.availableStaticRules.toLocaleString('pt-BR') : '—') + '.'
    : '';
  const dynamicRules = Number(state.dynamicRules) || 0;
  const dynamicLimit = Number(state.dynamicLimit) || 30000;
  $('personal-status').textContent = dynamicRules.toLocaleString('pt-BR') + ' regras dinâmicas em uso de ' +
    dynamicLimit.toLocaleString('pt-BR') + '. Listas pessoais e filtros personalizados compartilham esse limite.' +
    (state.dynamicLimited || dynamicRules >= dynamicLimit ? ' Limite atingido: as regras excedentes foram ignoradas.' : '');
  return state;
}

$('global-toggle').addEventListener('change', async (e) => {
  try {
    await api('snoop:setGlobal', { enabled: e.target.checked });
    toast(e.target.checked ? 'Bloqueador ligado' : 'Bloqueador desligado');
    await refresh();
  } catch (err) {
    e.target.checked = !e.target.checked;
    toast(err.message, true);
  }
});

$('site-disable').addEventListener('click', async () => {
  const raw = ($('site-input').value || '').trim().toLowerCase();
  const host = raw.replace(/^[a-z]+:\/\//, '').split('/')[0].split(':')[0];
  if (!host || !/^[a-z0-9.-]+$/.test(host)) {
    toast('Informe um domínio, por exemplo exemplo.com.br', true);
    return;
  }
  try {
    await api('snoop:setSite', { host, enabled: false });
    $('site-input').value = '';
    toast('Bloqueio desativado em ' + host);
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

$('site-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('site-disable').click();
});

$('blocked-close').addEventListener('change', async (e) => {
  try {
    await api('snoop:setBlockedAction', { action: e.target.checked ? 'close' : 'notice' });
    toast(e.target.checked ? 'A aba será fechada na hora' : 'Vamos mostrar a página de aviso');
  } catch (err) {
    e.target.checked = !e.target.checked;
    toast(err.message, true);
  }
});

$('site-block').addEventListener('click', async () => {
  const raw = ($('block-input').value || '').trim();
  if (!raw) {
    toast('Informe um domínio, por exemplo exemplo.com.br', true);
    return;
  }
  try {
    const res = await api('snoop:setBlocked', { host: raw, blocked: true });
    $('block-input').value = '';
    toast(res.host + ' bloqueado');
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

$('block-input').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') $('site-block').click();
});

$('save-allowlist').addEventListener('click', async () => {
  const list = $('allowlist').value.split(/\r?\n/).map((s) => s.trim().toLowerCase()).filter(Boolean);
  try {
    await api('snoop:setAllowlist', { allowlist: list });
    toast('Allowlist salva (' + list.length + ')');
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

$('enable-all').addEventListener('click', async () => {
  try {
    const res = await api('snoop:setRuleset', { id: 'snoop', enabled: true });
    if (res.error) throw new Error(res.error);
    toast('Snoop List ativada');
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

async function addPersonalList(payload, button) {
  button.disabled = true;
  try {
    toast('Baixando e compilando a lista…');
    const res = await api('snoop:addPersonalList', payload);
    $('pl-name').value = '';
    $('pl-url').value = '';
    $('pl-text').value = '';
    toast('Lista adicionada: ' + res.list.name);
    await refresh();
  } catch (e) {
    toast(e.message, true);
    await refresh();
  } finally {
    button.disabled = false;
  }
}

$('pl-add-url').addEventListener('click', () => {
  const url = $('pl-url').value.trim();
  if (!url) {
    toast('Informe a URL da lista', true);
    return;
  }
  addPersonalList({ name: $('pl-name').value.trim(), url }, $('pl-add-url'));
});

$('pl-add-text').addEventListener('click', () => {
  const text = $('pl-text').value.trim();
  if (!text) {
    toast('Cole o conteúdo da lista', true);
    return;
  }
  addPersonalList({
    name: $('pl-name').value.trim(),
    url: $('pl-url').value.trim(),
    text
  }, $('pl-add-text'));
});

$('pl-refresh-all').addEventListener('click', async () => {
  const button = $('pl-refresh-all');
  button.disabled = true;
  try {
    toast('Atualizando listas com URL…');
    const res = await api('snoop:refreshAllPersonalLists');
    toast(res.errors.length
      ? 'Atualizadas: ' + res.updated + ' · falhas: ' + res.errors.length
      : 'Listas atualizadas: ' + res.updated);
    await refresh();
  } catch (e) {
    toast(e.message, true);
    await refresh();
  } finally {
    button.disabled = false;
  }
});

/* ------------------------------- filters ------------------------------- */

async function loadFilters() {
  const data = await api('snoop:getFilters');
  $('custom-filters').value = data.filters || '';
  $('custom-cosmetic').value = data.cosmetic || '';
}

$('save-filters').addEventListener('click', async () => {
  try {
    const res = await api('snoop:setFilters', {
      filters: $('custom-filters').value,
      cosmetic: $('custom-cosmetic').value
    });
    $('filter-result').textContent =
      'Regras dinâmicas: ' + res.rules +
      '\nAvisos: ' + res.warnings +
      (res.warningsSample && res.warningsSample.length
        ? '\n\n' + res.warningsSample.map((w) => w.reason + '  ' + w.line.slice(0, 100)).join('\n')
        : '');
    toast('Filtros compilados');
  } catch (e) {
    toast(e.message, true);
  }
});

/* --------------------------------- IA ---------------------------------- */

async function loadBridge() {
  const state = await api('snoop:bridgeState');
  $('bridge-url').value = state.bridgeUrl || '';
  $('bridge-auto').checked = !!state.bridgeAuto;
  $('allow-remote').checked = !!(await api('snoop:state', { host: '' })).settings.allowRemoteBridge;
  $('bridge-state').textContent = JSON.stringify({
    updatedAt: state.bridge.updatedAt,
    filters: state.bridge.filters.length,
    cosmetic: state.bridge.cosmetic.length,
    allowlist: state.bridge.allowlist.length,
    lastSync: state.lastSync,
    message: state.lastSyncMessage
  }, null, 2);
  $('bridge-status').textContent = state.lastSyncMessage || '';
}

$('save-bridge').addEventListener('click', async () => {
  try {
    await api('snoop:setBridge', {
      bridgeUrl: $('bridge-url').value.trim(),
      bridgeAuto: $('bridge-auto').checked,
      allowRemoteBridge: $('allow-remote').checked
    });
    toast('Configuração salva');
    await loadBridge();
  } catch (e) {
    toast(e.message, true);
  }
});

$('sync-bridge').addEventListener('click', async () => {
  $('bridge-status').textContent = 'sincronizando…';
  try {
    const res = await api('snoop:syncBridge');
    $('bridge-status').textContent = JSON.stringify(res, null, 2);
    toast('Ponte sincronizada');
    await loadBridge();
  } catch (e) {
    $('bridge-status').textContent = 'Erro: ' + e.message;
    toast(e.message, true);
  }
});

const SCHEMA = {
  filters: ['||ads.exemplo.com^'],
  cosmetic: ['exemplo.com##.promo'],
  allowlist: [],
  enableRulesets: ['snoop'],
  disableRulesets: []
};

$('insert-schema').addEventListener('click', () => {
  $('bridge-json').value = JSON.stringify(SCHEMA, null, 2);
});

$('apply-json').addEventListener('click', async () => {
  try {
    const res = await api('snoop:applyJson', { json: $('bridge-json').value });
    $('bridge-status').textContent = JSON.stringify(res, null, 2);
    toast('JSON aplicado');
    await loadBridge();
    await refresh();
  } catch (e) {
    toast(e.message, true);
  }
});

$('export-bridge').addEventListener('click', async () => {
  const state = await api('snoop:bridgeState');
  downloadJson('snoop-bridge.json', {
    filters: state.bridge.filters,
    cosmetic: state.bridge.cosmetic,
    allowlist: state.bridge.allowlist,
    enableRulesets: state.bridge.enableRulesets,
    disableRulesets: state.bridge.disableRulesets
  });
});

/* ------------------------------ advanced ------------------------------- */

async function loadDiagnostics() {
  const d = await api('snoop:diagnostics');
  $('diagnostics').textContent = JSON.stringify(d, null, 2);
}

$('refresh-diag').addEventListener('click', loadDiagnostics);

$('clear-filters').addEventListener('click', async () => {
  if (!confirm('Limpar todos os filtros personalizados?')) return;
  try {
    await api('snoop:setFilters', { filters: '', cosmetic: '' });
    await loadFilters();
    toast('Filtros limpos');
  } catch (e) {
    toast(e.message, true);
  }
});

$('reset-all').addEventListener('click', async () => {
  if (!confirm('Redefinir TODAS as configurações do Snoop Blocker?')) return;
  await chrome.storage.local.clear();
  try { await api('snoop:rebuild'); } catch (e) {}
  location.reload();
});

/* ------------------------------- backup -------------------------------- */

function downloadJson(name, value) {
  const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

$('export').addEventListener('click', async () => {
  const all = await chrome.storage.local.get(null);
  downloadJson('snoop-blocker-backup.json', { exportedAt: new Date().toISOString(), data: all });
});

$('import').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    const data = parsed.data || parsed;
    if (!data || typeof data !== 'object') throw new Error('arquivo inválido');
    await chrome.storage.local.set(data);
    await api('snoop:rebuild');
    toast('Backup importado');
    await refresh();
    await loadFilters();
    await loadBridge();
  } catch (err) {
    toast('Falha ao importar: ' + err.message, true);
  }
});

/* ------------------------------- doação -------------------------------- */

const OPT_PIX_CODE = '00020126370014br.gov.bcb.pix0115xsnoopx@msn.com5204000053039865802BR5916SNOOP RADIO ETS26006BRASIL62070503***6304BC64';
const OPT_DISCORD_URL = 'https://discord.com/users/791789988315398165';

async function optCopyPix() {
  try {
    await navigator.clipboard.writeText(OPT_PIX_CODE);
  } catch (e) {
    const area = document.createElement('textarea');
    area.value = OPT_PIX_CODE;
    document.body.appendChild(area);
    area.select();
    document.execCommand('copy');
    area.remove();
  }
  $('donate-status').textContent = 'Código Pix copiado!';
}

$('donate-pix').addEventListener('click', optCopyPix);
$('donate-copy').addEventListener('click', optCopyPix);
$('donate-discord').addEventListener('click', () => {
  chrome.tabs.create({ url: OPT_DISCORD_URL });
});
/* ------------------------------- boot ---------------------------------- */

(async () => {
  try {
    await refresh();
    await loadFilters();
    await loadBridge();
    await loadDiagnostics();
  } catch (e) {
    toast('Erro ao carregar: ' + e.message, true);
  }
})();
