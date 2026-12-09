/**
 * Snoop Blocker service worker (MV3).
 *
 * Responsibilities:
 *  - compile user/AI filters into dynamic DNR rules
 *  - serve cosmetic filters to the content script
 *  - inject scriptlets in the MAIN world
 *  - per-site allow/disable via session rules
 *  - ruleset management and the local AI bridge
 */
import {
  parseFilters,
  toDynamicRules,
  mergeCosmetic,
  emptyCosmetic,
  cosmeticForHost,
  cosmeticCss,
  normalizeSiteInput,
  domainSuffixes,
  MAX_DYNAMIC_RULES
} from './engine.js';

const COSMETIC_URL = chrome.runtime.getURL('data/cosmetic.json');
const META_URL = chrome.runtime.getURL('data/meta.json');
const KNOWN_RULESETS = ['snoop'];
const PERSONAL_LIST_MAX = 50;
const PERSONAL_LIST_MAX_BYTES = 8 * 1024 * 1024;
const PERSONAL_LIST_TIMEOUT = 20000;

function newListId() {
  try { return crypto.randomUUID(); } catch (e) {}
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

function normalizePersonalLists(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((x) => x && typeof x === 'object').slice(0, PERSONAL_LIST_MAX).map((x, i) => ({
    id: String(x.id || ('personal-' + i)),
    name: String(x.name || 'Lista pessoal').slice(0, 100),
    url: String(x.url || ''),
    text: typeof x.text === 'string' ? x.text : '',
    enabled: x.enabled !== false,
    updatedAt: x.updatedAt || null,
    error: x.error || null,
    rules: Math.max(0, Number(x.rules) || 0),
    cosmetic: Math.max(0, Number(x.cosmetic) || 0)
  }));
}

function cleanPersonalList(list) {
  return {
    id: String(list.id || ''),
    name: String(list.name || 'Lista pessoal').slice(0, 100),
    url: String(list.url || ''),
    enabled: list.enabled !== false,
    updatedAt: list.updatedAt || null,
    error: list.error || null,
    rules: Math.max(0, Number(list.rules) || 0),
    cosmetic: Math.max(0, Number(list.cosmetic) || 0)
  };
}

function personalListText(settings) {
  return (settings.personalLists || [])
    .filter((l) => l && l.enabled && l.text)
    .map((l) => l.text)
    .join('\n');
}

function cosmeticCount(c) {
  if (!c) return 0;
  let n = (c.generic || []).length + (c.scriptletsGeneric || []).length;
  for (const arr of Object.values(c.specific || {})) n += (arr || []).length;
  for (const arr of Object.values(c.scriptletsSpecific || {})) n += (arr || []).length;
  return n;
}

function personalListStats(text) {
  const parsed = parseFilters(text, 'personal');
  return {
    rules: parsed.network.length,
    cosmetic: cosmeticCount(parsed.cosmetic),
    warnings: parsed.warnings.length,
    errors: parsed.errors.length
  };
}

async function fetchPersonalList(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl));
  } catch (e) {
    throw new Error('URL inválida');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('a URL precisa ser http:// ou https://');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PERSONAL_LIST_TIMEOUT);
  try {
    const res = await fetch(url.href, {
      cache: 'no-store',
      credentials: 'omit',
      redirect: 'follow',
      signal: controller.signal,
      headers: { Accept: 'text/plain, text/*, */*;q=0.1' }
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const declared = Number(res.headers.get('content-length') || 0);
    if (declared > PERSONAL_LIST_MAX_BYTES) throw new Error('lista maior que 8 MB');
    const buf = await res.arrayBuffer();
    if (buf.byteLength > PERSONAL_LIST_MAX_BYTES) throw new Error('lista maior que 8 MB');
    let text = new TextDecoder('utf-8').decode(buf).replace(/^\uFEFF/, '');
    if (!text.trim()) throw new Error('lista vazia');
    if (/^\s*(?:<!doctype\s+html|<html[\s>])/i.test(text.slice(0, 300))) {
      throw new Error('a URL devolveu HTML, não uma lista de filtros');
    }
    return text;
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('tempo esgotado ao baixar a lista');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

const DEFAULTS = {
  enabled: true,
  bridgeUrl: 'http://127.0.0.1:8765/snoop.json',
  bridgeAuto: true,
  allowRemoteBridge: false,
  customFilters: '',
  customCosmetic: '',
  personalLists: [],
  allowlist: [],
  disabledSites: [],
  blockedSites: [],
  blockedAction: 'close',
  rulesets: { snoop: true },
  seedExtras: null,
  rulesetsUserSet: false,
  lastSync: null,
  lastSyncMessage: ''
};

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  const s = stored.settings || {};
  return {
    ...DEFAULTS,
    ...s,
    rulesets: { ...DEFAULTS.rulesets, ...(s.rulesets || {}) },
    personalLists: normalizePersonalLists(s.personalLists),
    allowlist: Array.isArray(s.allowlist) ? s.allowlist : [],
    disabledSites: Array.isArray(s.disabledSites) ? s.disabledSites : [],
    blockedSites: Array.isArray(s.blockedSites) ? s.blockedSites : [],
    blockedAction: s.blockedAction === 'notice' ? 'notice' : 'close',
  };
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

async function getBridge() {
  const stored = await chrome.storage.local.get('bridge');
  const b = stored.bridge || {};
  return {
    filters: Array.isArray(b.filters) ? b.filters : [],
    cosmetic: Array.isArray(b.cosmetic) ? b.cosmetic : [],
    allowlist: Array.isArray(b.allowlist) ? b.allowlist : [],
    enableRulesets: Array.isArray(b.enableRulesets) ? b.enableRulesets : [],
    disableRulesets: Array.isArray(b.disableRulesets) ? b.disableRulesets : [],
    updatedAt: b.updatedAt || null
  };
}

let baseCosmeticPromise = null;
function getBaseCosmetic() {
  if (!baseCosmeticPromise) {
    baseCosmeticPromise = fetch(COSMETIC_URL)
      .then((r) => r.json())
      .catch((e) => {
        baseCosmeticPromise = null;
        throw e;
      });
  }
  return baseCosmeticPromise;
}

let metaPromise = null;
function getMeta() {
  if (!metaPromise) {
    metaPromise = fetch(META_URL).then((r) => r.json()).catch(() => ({}));
  }
  return metaPromise;
}

let userCosmeticCache = { key: null, value: null };
function getParsedCosmetic(text) {
  if (userCosmeticCache.key === text) return userCosmeticCache.value;
  const parsed = parseFilters(text, 'user');
  userCosmeticCache = { key: text, value: parsed.cosmetic };
  return parsed.cosmetic;
}

async function getUserCosmetic(settings) {
  const bridge = await getBridge();
  const text = [settings.customCosmetic, bridge.cosmetic.join('\n'), personalListText(settings)].filter(Boolean).join('\n');
  return getParsedCosmetic(text);
}

async function getCosmeticFor(host, settings) {
  const [base, user] = await Promise.all([getBaseCosmetic(), getUserCosmetic(settings)]);
  const merged = emptyCosmetic();
  mergeCosmetic(merged, base);
  mergeCosmetic(merged, user);
  return cosmeticForHost(merged, host);
}

function isDisabledHost(host, settings) {
  const list = new Set([...(settings.disabledSites || []), ...(settings.allowlist || [])]);
  return domainSuffixes(host).some((d) => list.has(d));
}

let dynamicStats = { rules: 0, network: 0, limited: false };

async function rebuildDynamicRules() {
  const settings = await getSettings();
  const bridge = await getBridge();
  const text = [settings.customFilters, bridge.filters.join('\n'), personalListText(settings)].filter(Boolean).join('\n');
  const parsed = parseFilters(text, 'custom');
  const sites = [...new Set((settings.blockedSites || []).map(normalizeSiteInput).filter(Boolean))];
  const budget = Math.max(0, MAX_DYNAMIC_RULES - sites.length);
  const rules = toDynamicRules(parsed, 1, budget);
  const networkRules = rules.length;
  for (let i = 0; i < sites.length; i++) {
    const host = sites[i];
    const isIp = /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
    rules.push({
      id: networkRules + i + 1,
      // Acima de allowAllRequests (allowlist 100k / global off 1M): um site
      // bloqueado aqui não abre nem com o bloqueador desligado.
      priority: 1000001,
      action: { type: 'block' },
      condition: isIp
        ? { urlFilter: '||' + host + '^', resourceTypes: ['main_frame', 'sub_frame'] }
        : { requestDomains: [host], resourceTypes: ['main_frame', 'sub_frame'] }
    });
  }
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.map((r) => r.id),
    addRules: rules
  });
  dynamicStats = {
    rules: rules.length,
    network: networkRules,
    blockedSites: sites.length,
    limited: parsed.network.length > networkRules
  };
  refreshContentScripts();
  return {
    ...dynamicStats,
    warnings: parsed.warnings.length,
    errors: parsed.errors.length,
    warningsSample: parsed.warnings.slice(0, 20)
  };
}

function refreshContentScripts() {
  try {
    chrome.tabs.query({ url: ['http://*/*', 'https://*/*'] }).then((tabs) => {
      for (const tab of tabs || []) {
        if (tab.id == null) continue;
        Promise.resolve(chrome.tabs.sendMessage(tab.id, { type: 'snoop:refresh' })).catch(() => {});
      }
    }).catch(() => {});
  } catch (e) {}
}

async function rebuildSessionRules() {
  const settings = await getSettings();
  const hosts = [...new Set([...(settings.disabledSites || []), ...(settings.allowlist || [])])].filter(Boolean);
  const existing = await chrome.declarativeNetRequest.getSessionRules();
  if (existing.length) {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: existing.map((r) => r.id) });
  }
  const addRules = [];
  if (!settings.enabled) {
    // Global off: allow every request in every frame. allowAllRequests only
    // accepts main_frame, but the allowance covers the whole frame tree.
    addRules.push({
      id: 1,
      priority: 1000000,
      action: { type: 'allowAllRequests' },
      condition: { urlFilter: '*', resourceTypes: ['main_frame'] }
    });
  }
  for (const host of hosts.slice(0, 4000)) {
    const isIp = /^[0-9.]+$/.test(host) || host.includes(':');
    addRules.push({
      id: addRules.length + 1,
      priority: 100000,
      action: { type: 'allowAllRequests' },
      condition: isIp
        ? { urlFilter: '||' + host + '^', resourceTypes: ['main_frame'] }
        : { requestDomains: [host], resourceTypes: ['main_frame'] }
    });
  }
  if (!addRules.length) return 0;
  await chrome.declarativeNetRequest.updateSessionRules({ addRules });
  return addRules.length;
}

async function applyRuleSetIds(enable = [], disable = []) {
  const enableIds = [...new Set(enable)].filter((id) => KNOWN_RULESETS.includes(id));
  const disableIds = [...new Set(disable)].filter((id) => KNOWN_RULESETS.includes(id));
  const out = { enabled: [], disabled: [], error: null };
  for (const id of enableIds) {
    try {
      await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: [id] });
      out.enabled.push(id);
    } catch (e) {
      out.error = 'enable ' + id + ': ' + String(e.message || e);
    }
  }
  for (const id of disableIds) {
    try {
      await chrome.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: [id] });
      out.disabled.push(id);
    } catch (e) {
      out.error = 'disable ' + id + ': ' + String(e.message || e);
    }
  }
  return out;
}

function validateBridgePayload(data) {
  if (!data || typeof data !== 'object') throw new Error('JSON inválido');
  const strList = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length < 4000) : []);
  const filters = strList(data.filters);
  const cosmetic = strList(data.cosmetic);
  if (filters.length > 20000) throw new Error('filtros demais (máx. 20000)');
  if (cosmetic.length > 20000) throw new Error('cosméticos demais (máx. 20000)');
  const allowlist = strList(data.allowlist).filter((h) => /^[a-z0-9.-]+$/i.test(h));
  const enableRulesets = strList(data.enableRulesets);
  const disableRulesets = strList(data.disableRulesets);
  return { filters, cosmetic, allowlist, enableRulesets, disableRulesets };
}

async function applyBridgePayload(data, source = 'bridge') {
  const clean = validateBridgePayload(data);
  const bridge = { ...clean, updatedAt: new Date().toISOString(), source };
  await chrome.storage.local.set({ bridge });

  const settings = await getSettings();
  const mergedAllow = [...new Set([...(settings.allowlist || []), ...clean.allowlist])];
  await saveSettings({ allowlist: mergedAllow, lastSync: bridge.updatedAt });
  await rebuildSessionRules();
  const rules = await rebuildDynamicRules();
  const rulesets = await applyRuleSetIds(clean.enableRulesets, clean.disableRulesets);
  const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
  await saveSettings({ rulesets: Object.fromEntries(KNOWN_RULESETS.map((id) => [id, enabled.includes(id)])) });
  return {
    updatedAt: bridge.updatedAt,
    filters: clean.filters.length,
    cosmetic: clean.cosmetic.length,
    allowlist: clean.allowlist.length,
    dynamicRules: rules.rules,
    rulesets
  };
}

async function syncBridge() {
  const settings = await getSettings();
  const url = new URL(settings.bridgeUrl);
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  if (!loopback && !settings.allowRemoteBridge) {
    throw new Error('A ponte precisa ser loopback (127.0.0.1/localhost). Ative "permitir remoto" se souber o que está fazendo.');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('protocolo não suportado');
  const res = await fetch(url.href, { cache: 'no-store', credentials: 'omit' });
  if (!res.ok) throw new Error('ponte respondeu HTTP ' + res.status);
  const data = await res.json();
  const result = await applyBridgePayload(data, 'bridge');
  await saveSettings({ lastSyncMessage: 'OK — ' + result.filters + ' filtros, ' + result.cosmetic + ' cosméticos' });
  return result;
}

async function statsForTab(tabId) {
  try {
    const matched = await chrome.declarativeNetRequest.getMatchedRules({
      tabId,
      minTimeStamp: Date.now() - 5 * 60 * 1000
    });
    const rules = matched.rulesMatchedInfo || [];
    return { count: rules.length, rules: rules.slice(-20) };
  } catch (e) {
    return { count: 0, unavailable: true, message: String(e.message || e) };
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ */
/* Scriptlets: injected in the MAIN world by the service worker.      */
/* This function is serialized by chrome.scripting.executeScript, so  */
/* it must be self-contained (no imports, no outer references).       */
/* ------------------------------------------------------------------ */
function runSnoopScriptlets(entries) {
  'use strict';
  const seen = new Set();

  function toValue(raw) {
    const s = String(raw === undefined ? '' : raw).trim();
    if (s === 'true') return true;
    if (s === 'false') return false;
    if (s === 'null') return null;
    if (s === 'undefined') return undefined;
    if (s === 'noopFunc') return function () {};
    if (s === 'emptyArr') return [];
    if (s === 'emptyObj') return {};
    if (s === '') return '';
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    return s;
  }

  function ownerAndProp(path) {
    const parts = String(path || '').split('.').filter(Boolean);
    if (!parts.length) return null;
    let owner = window;
    for (let i = 0; i < parts.length - 1; i++) {
      const key = parts[i];
      if (owner[key] == null) {
        try {
          owner[key] = {};
        } catch (e) {
          return null;
        }
      }
      owner = owner[key];
      if (owner == null) return null;
    }
    return { owner, prop: parts[parts.length - 1] };
  }

  function setConstant(path, raw) {
    const target = ownerAndProp(path);
    if (!target) return;
    const value = toValue(raw);
    try {
      Object.defineProperty(target.owner, target.prop, {
        get: function () { return value; },
        set: function () {},
        configurable: true
      });
    } catch (e) {
      try { target.owner[target.prop] = value; } catch (e2) {}
    }
  }

  function abortOn(path, mode) {
    const target = ownerAndProp(path);
    if (!target) return;
    const boom = function () { throw new ReferenceError('snoop'); };
    try {
      Object.defineProperty(target.owner, target.prop, {
        get: mode === 'write' ? function () { return undefined; } : boom,
        set: mode === 'read' ? function () {} : boom,
        configurable: true
      });
    } catch (e) {}
  }

  function removeClass(className, selector) {
    if (!className) return;
    const cls = String(className).split(/\s+/).filter(Boolean);
    if (!cls.length) return;
    const strip = function () {
      try {
        const nodes = selector
          ? document.querySelectorAll(selector)
          : document.querySelectorAll('.' + CSS.escape(cls[0]));
        for (let i = 0; i < nodes.length; i++) {
          nodes[i].classList.remove.apply(nodes[i].classList, cls);
        }
        for (const root of [document.documentElement, document.body]) {
          if (!root) continue;
          if (selector && !root.matches(selector)) continue;
          root.classList.remove.apply(root.classList, cls);
        }
      } catch (e) {}
    };
    strip();
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', strip, { once: true });
    }
    // Bounded sweeps for late elements. Never observe class mutations here:
    // the site re-adds the class and an attribute observer would loop.
    let ticks = 0;
    const timer = setInterval(() => {
      strip();
      if (++ticks >= 20) clearInterval(timer);
    }, 500);
    let scheduled = null;
    try {
      const observer = new MutationObserver(() => {
        if (scheduled) return;
        scheduled = setTimeout(() => { scheduled = null; strip(); }, 250);
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
      setTimeout(() => observer.disconnect(), 30000);
    } catch (e) {}
  }

  function matchUrl(url, pattern) {
    if (!pattern) return true;
    const p = String(pattern);
    if (p.length > 2 && p[0] === '/' && p[p.length - 1] === '/') {
      try { return new RegExp(p.slice(1, -1)).test(url); } catch (e) { return false; }
    }
    return url.indexOf(p) !== -1;
  }

  function preventFetch(pattern) {
    if (typeof window.fetch !== 'function') return;
    const orig = window.fetch;
    window.fetch = function (input) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (matchUrl(String(url), pattern)) {
        return Promise.reject(new TypeError('snoop blocked'));
      }
      return orig.apply(this, arguments);
    };
  }

  function preventXhr(pattern) {
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      if (matchUrl(String(url), pattern)) {
        this.__snoopBlocked = true;
      }
      return open.apply(this, arguments);
    };
    const send = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function () {
      if (this.__snoopBlocked) {
        try { this.abort(); } catch (e) {}
        return;
      }
      return send.apply(this, arguments);
    };
  }

  function jsonPrune(path) {
    const parts = String(path || '').split('.').filter(Boolean);
    if (!parts.length) return;
    const parse = JSON.parse;
    JSON.parse = function () {
      const obj = parse.apply(JSON, arguments);
      try {
        let owner = obj;
        for (let i = 0; i < parts.length - 1 && owner; i++) owner = owner[parts[i]];
        if (owner && typeof owner === 'object') delete owner[parts[parts.length - 1]];
      } catch (e) {}
      return obj;
    };
  }

  function eventDefuser(type, pattern) {
    const orig = EventTarget.prototype.addEventListener;
    EventTarget.prototype.addEventListener = function (t) {
      if (String(t) === String(type) && (!pattern || matchUrl(location.href, pattern))) return;
      return orig.apply(this, arguments);
    };
  }

  function setCookie(name, value, path) {
    if (!name) return;
    try {
      document.cookie = name + '=' + (value == null ? '' : value) + '; path=' + (path || '/');
    } catch (e) {}
  }

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || !entry.name) continue;
    const key = entry.name + '|' + JSON.stringify(entry.args || []);
    if (seen.has(key)) continue;
    seen.add(key);
    const args = entry.args || [];
    try {
      if (entry.name === 'set-constant') setConstant(args[0], args[1]);
      else if (entry.name === 'abort-on-property-read') abortOn(args[0], 'read');
      else if (entry.name === 'abort-on-property-write') abortOn(args[0], 'write');
      else if (entry.name === 'remove-class') removeClass(args[0], args[1]);
      else if (entry.name === 'prevent-fetch') preventFetch(args[0]);
      else if (entry.name === 'prevent-xhr') preventXhr(args[0]);
      else if (entry.name === 'json-prune') jsonPrune(args[0]);
      else if (entry.name === 'addEventListener-defuser') eventDefuser(args[0], args[1]);
      else if (entry.name === 'set-cookie' || entry.name === 'trusted-set-cookie') setCookie(args[0], args[1], args[2]);
    } catch (e) {}
  }
}

chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0) return;
  if (!/^https?:/.test(details.url)) return;
  const host = hostOf(details.url);
  if (!host) return;
  const settings = await getSettings();
  if (!settings.enabled || isDisabledHost(host, settings)) return;
  try {
    const data = await getCosmeticFor(host, settings);
    if (!data.scriptlets.length) return;
    await chrome.scripting.executeScript({
      target: { tabId: details.tabId, frameIds: [0] },
      world: 'MAIN',
      func: runSnoopScriptlets,
      args: [data.scriptlets.slice(0, 200)]
    });
  } catch (e) {
    // Navigation raced with the tab closing; nothing to do.
  }
});

const BLOCKED_PAGE = chrome.runtime.getURL('src/blocked.html');

/** Domínio da lista "Sites bloqueados" que cobre este host, ou ''. */
function blockedRuleFor(host, settings) {
  const list = (settings.blockedSites || []).map(normalizeSiteInput).filter(Boolean);
  if (!list.length) return '';
  return domainSuffixes(host).find((d) => list.includes(d)) || '';
}

async function showBlockedPage(tabId, url, host, rule) {
  const target = BLOCKED_PAGE +
    '?host=' + encodeURIComponent(host) +
    '&rule=' + encodeURIComponent(rule) +
    '&u=' + encodeURIComponent(url);
  try {
    await chrome.tabs.update(tabId, { url: target });
  } catch (e) {}
}

/**
 * Fecha a aba do site bloqueado o mais cedo possível. Quando a aba é a única
 * da janela, fechar significa fechar a janela, então caímos na página de aviso.
 */
async function handleBlockedNavigation(tabId, url, host, rule, settings) {
  if (settings.blockedAction !== 'close') {
    await showBlockedPage(tabId, url, host, rule);
    return;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    const siblings = await chrome.tabs.query({ windowId: tab.windowId });
    if (siblings.length <= 1) {
      await showBlockedPage(tabId, url, host, rule);
      return;
    }
    await chrome.tabs.remove(tabId);
  } catch (e) {
    // A aba já foi fechada (ou a janela sumiu): nada a fazer.
  }
}

/**
 * No modo "fechar", a aba desaparece antes de a requisição sair — sem página
 * de erro nem piscada do site. O onErrorOccurred abaixo continua como rede de
 * segurança para navegações que não passam por aqui.
 */
chrome.webNavigation.onBeforeNavigate.addListener(async (details) => {
  if (details.frameId !== 0) return;
  if (!/^https?:/.test(details.url)) return;
  let host = '';
  try {
    host = new URL(details.url).hostname.toLowerCase();
  } catch (e) {
    return;
  }
  const settings = await getSettings();
  if (settings.blockedAction !== 'close') return;
  const rule = blockedRuleFor(host, settings);
  if (!rule) return;
  await handleBlockedNavigation(details.tabId, details.url, host, rule, settings);
});

/**
 * Um site da lista "Sites bloqueados" falha com ERR_BLOCKED_BY_CLIENT. Em vez
 * de deixar a página de erro do Chrome, mostramos nossa tela com o botão de
 * desbloquear (ou fechamos a aba, quando esse é o modo escolhido).
 */
chrome.webNavigation.onErrorOccurred.addListener(async (details) => {
  if (details.frameId !== 0) return;
  if (!/ERR_BLOCKED_BY_CLIENT/i.test(details.error || '')) return;
  let host = '';
  try {
    host = new URL(details.url).hostname.toLowerCase();
  } catch (e) {
    return;
  }
  if (!host) return;
  const settings = await getSettings();
  const rule = blockedRuleFor(host, settings);
  if (!rule) return;
  await handleBlockedNavigation(details.tabId, details.url, host, rule, settings);
});

const handlers = {
  async 'snoop:state'(msg) {
    const settings = await getSettings();
    const bridge = await getBridge();
    const host = msg.host || '';
    const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
    let available = null;
    try {
      available = await chrome.declarativeNetRequest.getAvailableStaticRuleCount();
    } catch (e) {}
    return {
      settings: {
        enabled: settings.enabled,
        allowlist: settings.allowlist,
        disabledSites: settings.disabledSites,
        blockedSites: settings.blockedSites || [],
        blockedAction: settings.blockedAction || 'close',
        rulesets: Object.fromEntries(KNOWN_RULESETS.map((id) => [id, enabled.includes(id)])),
        personalLists: settings.personalLists.map(cleanPersonalList),
        bridgeUrl: settings.bridgeUrl,
        bridgeAuto: settings.bridgeAuto,
        allowRemoteBridge: settings.allowRemoteBridge,
        lastSync: settings.lastSync,
        lastSyncMessage: settings.lastSyncMessage
      },
      host,
      siteEnabled: !isDisabledHost(host, settings),
      globalEnabled: settings.enabled,
      bridgeUpdatedAt: bridge.updatedAt,
      bridgeCounts: { filters: bridge.filters.length, cosmetic: bridge.cosmetic.length },
      rulesetsEnabled: enabled,
      availableStaticRules: available,
      dynamicRules: dynamicStats.rules,
      dynamicLimit: MAX_DYNAMIC_RULES,
      dynamicLimited: dynamicStats.limited,
      meta: await getMeta()
    };
  },

  async 'snoop:cosmetic'(msg) {
    const settings = await getSettings();
    const host = msg.host || '';
    if (!settings.enabled || isDisabledHost(host, settings)) {
      return { disabled: true, css: '', scriptlets: [] };
    }
    const data = await getCosmeticFor(host, settings);
    return {
      disabled: data.disabled,
      css: cosmeticCss(data.selectors, data.rawCss),
      count: data.selectors.length,
      scriptlets: data.scriptlets
    };
  },

  async 'snoop:setSite'(msg) {
    const settings = await getSettings();
    const host = String(msg.host || '').toLowerCase();
    if (!host) throw new Error('host ausente');
    const disabled = new Set(settings.disabledSites || []);
    if (msg.enabled) disabled.delete(host);
    else disabled.add(host);
    await saveSettings({ disabledSites: [...disabled] });
    await rebuildSessionRules();
    return { host, siteEnabled: msg.enabled };
  },

  async 'snoop:setGlobal'(msg) {
    await saveSettings({ enabled: !!msg.enabled });
    await rebuildSessionRules();
    return { enabled: !!msg.enabled };
  },

  async 'snoop:setBlocked'(msg) {
    const host = normalizeSiteInput(msg.host);
    if (!host) throw new Error('informe um domínio, por exemplo exemplo.com.br');
    const settings = await getSettings();
    const set = new Set((settings.blockedSites || []).map(normalizeSiteInput).filter(Boolean));
    if (msg.blocked) set.add(host);
    else set.delete(host);
    const blockedSites = [...set].sort();
    await saveSettings({ blockedSites });
    const stats = await rebuildDynamicRules();
    return { host, blocked: !!msg.blocked, blockedSites, dynamicRules: stats.rules };
  },

  async 'snoop:setBlockedAction'(msg) {
    const blockedAction = msg.action === 'notice' ? 'notice' : 'close';
    await saveSettings({ blockedAction });
    return { blockedAction };
  },

  async 'snoop:setAllowlist'(msg) {
    const list = Array.isArray(msg.allowlist) ? msg.allowlist : [];
    await saveSettings({ allowlist: list.map((h) => String(h).toLowerCase()).filter(Boolean) });
    await rebuildSessionRules();
    return { allowlist: list };
  },

  async 'snoop:setFilters'(msg) {
    const customFilters = String(msg.filters || '');
    const customCosmetic = String(msg.cosmetic || '');
    await saveSettings({ customFilters, customCosmetic });
    userCosmeticCache = { key: null, value: null };
    const stats = await rebuildDynamicRules();
    return stats;
  },

  async 'snoop:getFilters'() {
    const settings = await getSettings();
    const bridge = await getBridge();
    return {
      filters: settings.customFilters,
      cosmetic: settings.customCosmetic,
      bridgeFilters: bridge.filters,
      bridgeCosmetic: bridge.cosmetic
    };
  },

  async 'snoop:addPersonalList'(msg) {
    const settings = await getSettings();
    if (settings.personalLists.length >= PERSONAL_LIST_MAX) {
      throw new Error('limite de ' + PERSONAL_LIST_MAX + ' listas pessoais');
    }
    let url = String(msg.url || '').trim();
    let text = String(msg.text || '');
    if (url) {
      try {
        const parsed = new URL(url);
        if (!/^https?:$/.test(parsed.protocol)) throw new Error('protocol');
        url = parsed.href;
      } catch (e) {
        throw new Error('URL inválida (use http:// ou https://)');
      }
    }
    if (!text.trim()) {
      if (!url) throw new Error('informe uma URL ou cole o conteúdo da lista');
      text = await fetchPersonalList(url);
    }
    if (!text.trim()) throw new Error('a lista está vazia');
    if (text.length > PERSONAL_LIST_MAX_BYTES) throw new Error('lista maior que 8 MB');
    const stats = personalListStats(text);
    const fallbackName = url ? new URL(url).hostname : 'Lista pessoal ' + (settings.personalLists.length + 1);
    const list = {
      id: newListId(),
      name: String(msg.name || '').trim().slice(0, 100) || fallbackName,
      url,
      text,
      enabled: true,
      updatedAt: new Date().toISOString(),
      error: null,
      ...stats
    };
    await saveSettings({ personalLists: [...settings.personalLists, list] });
    userCosmeticCache = { key: null, value: null };
    const dynamic = await rebuildDynamicRules();
    return { list: cleanPersonalList(list), dynamic };
  },

  async 'snoop:setPersonalList'(msg) {
    const settings = await getSettings();
    const id = String(msg.id || '');
    const idx = settings.personalLists.findIndex((l) => l.id === id);
    if (idx < 0) throw new Error('lista não encontrada');
    const next = settings.personalLists.slice();
    next[idx] = { ...next[idx], enabled: !!msg.enabled };
    await saveSettings({ personalLists: next });
    userCosmeticCache = { key: null, value: null };
    const dynamic = await rebuildDynamicRules();
    return { list: cleanPersonalList(next[idx]), dynamic };
  },

  async 'snoop:removePersonalList'(msg) {
    const settings = await getSettings();
    const id = String(msg.id || '');
    const next = settings.personalLists.filter((l) => l.id !== id);
    if (next.length === settings.personalLists.length) throw new Error('lista não encontrada');
    await saveSettings({ personalLists: next });
    userCosmeticCache = { key: null, value: null };
    const dynamic = await rebuildDynamicRules();
    return { dynamic };
  },

  async 'snoop:refreshPersonalList'(msg) {
    const settings = await getSettings();
    const id = String(msg.id || '');
    const idx = settings.personalLists.findIndex((l) => l.id === id);
    if (idx < 0) throw new Error('lista não encontrada');
    const list = settings.personalLists[idx];
    if (!list.url) throw new Error('esta lista foi colada e não tem URL para atualizar');
    let text;
    try {
      text = await fetchPersonalList(list.url);
    } catch (e) {
      const next = settings.personalLists.slice();
      next[idx] = { ...list, error: String(e.message || e) };
      await saveSettings({ personalLists: next });
      throw new Error('falha ao atualizar ' + list.name + ': ' + String(e.message || e));
    }
    const stats = personalListStats(text);
    const next = settings.personalLists.slice();
    next[idx] = { ...list, text, updatedAt: new Date().toISOString(), error: null, ...stats };
    await saveSettings({ personalLists: next });
    userCosmeticCache = { key: null, value: null };
    const dynamic = await rebuildDynamicRules();
    return { list: cleanPersonalList(next[idx]), dynamic };
  },

  async 'snoop:refreshAllPersonalLists'() {
    const settings = await getSettings();
    const next = settings.personalLists.map((l) => ({ ...l }));
    let updated = 0;
    const errors = [];
    for (let i = 0; i < next.length; i++) {
      const list = next[i];
      if (!list.url) continue;
      try {
        const text = await fetchPersonalList(list.url);
        const stats = personalListStats(text);
        next[i] = { ...list, text, updatedAt: new Date().toISOString(), error: null, ...stats };
        updated++;
      } catch (e) {
        next[i] = { ...list, error: String(e.message || e) };
        errors.push({ id: list.id, name: list.name, error: String(e.message || e) });
      }
    }
    await saveSettings({ personalLists: next });
    userCosmeticCache = { key: null, value: null };
    const dynamic = await rebuildDynamicRules();
    return { updated, errors, dynamic };
  },

  async 'snoop:rebuild'() {
    userCosmeticCache = { key: null, value: null };
    return rebuildDynamicRules();
  },

  async 'snoop:pickerSave'(msg) {
    const host = String(msg.host || '').toLowerCase();
    const selector = String(msg.selector || '').trim();
    if (!host || !selector) throw new Error('host/seletor ausente');
    const settings = await getSettings();
    const line = host + '##' + selector;
    const lines = settings.customCosmetic ? settings.customCosmetic.split('\n') : [];
    if (!lines.includes(line)) lines.push(line);
    await saveSettings({ customCosmetic: lines.join('\n') });
    userCosmeticCache = { key: null, value: null };
    refreshContentScripts();
    return { ok: true, line };
  },

  async 'snoop:syncBridge'() {
    return syncBridge();
  },

  async 'snoop:applyJson'(msg) {
    let data;
    try {
      data = typeof msg.json === 'string' ? JSON.parse(msg.json) : msg.json;
    } catch (e) {
      throw new Error('JSON inválido: ' + e.message);
    }
    return applyBridgePayload(data, 'manual');
  },

  async 'snoop:bridgeState'() {
    const bridge = await getBridge();
    const settings = await getSettings();
    return {
      bridge,
      bridgeUrl: settings.bridgeUrl,
      bridgeAuto: settings.bridgeAuto,
      lastSync: settings.lastSync,
      lastSyncMessage: settings.lastSyncMessage
    };
  },

  async 'snoop:setBridge'(msg) {
    const patch = {};
    if (typeof msg.bridgeUrl === 'string') patch.bridgeUrl = msg.bridgeUrl;
    if (typeof msg.bridgeAuto === 'boolean') patch.bridgeAuto = msg.bridgeAuto;
    if (typeof msg.allowRemoteBridge === 'boolean') patch.allowRemoteBridge = msg.allowRemoteBridge;
    await saveSettings(patch);
    return getSettings();
  },

  async 'snoop:setRuleset'(msg) {
    const id = String(msg.id || '');
    if (!KNOWN_RULESETS.includes(id)) throw new Error('ruleset desconhecido');
    const result = await applyRuleSetIds(msg.enabled ? [id] : [], msg.enabled ? [] : [id]);
    const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
    await saveSettings({
      rulesetsUserSet: true,
      rulesets: Object.fromEntries(KNOWN_RULESETS.map((r) => [r, enabled.includes(r)]))
    });
    return { ...result, enabled };
  },

  async 'snoop:stats'(msg) {
    return statsForTab(msg.tabId);
  },

  async 'snoop:diagnostics'() {
    const dynamic = await chrome.declarativeNetRequest.getDynamicRules();
    const session = await chrome.declarativeNetRequest.getSessionRules();
    const enabled = await chrome.declarativeNetRequest.getEnabledRulesets();
    let available = null;
    try { available = await chrome.declarativeNetRequest.getAvailableStaticRuleCount(); } catch (e) {}
    return {
      dynamicRules: dynamic.length,
      sessionRules: session.length,
      enabledRulesets: enabled,
      availableStaticRules: available,
      meta: await getMeta()
    };
  },

  async 'snoop:openOptions'() {
    await chrome.runtime.openOptionsPage();
    return { ok: true };
  }
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = handlers[msg && msg.type];
  if (!handler) return false;
  Promise.resolve(handler(msg, sender))
    .then((result) => sendResponse({ ok: true, result }))
    .catch((error) => sendResponse({ ok: false, error: String(error && error.message ? error.message : error) }));
  return true;
});

async function ensureAlarms() {
  const settings = await getSettings();
  const existing = await chrome.alarms.get('snoop-bridge');
  if (settings.bridgeAuto && !existing) {
    chrome.alarms.create('snoop-bridge', { periodInMinutes: 15 });
  } else if (!settings.bridgeAuto && existing) {
    await chrome.alarms.clear('snoop-bridge');
  }
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== 'snoop-bridge') return;
  try {
    await syncBridge();
  } catch (e) {
    await saveSettings({ lastSyncMessage: 'Erro: ' + String(e.message || e) });
  }
});

async function seedRulesets() {
  const settings = await getSettings();
  // A deliberate choice in Opções → Listas wins over the automatic seed.
  if (settings.rulesetsUserSet) return;
  if (settings.rulesets.snoop) return;
  try {
    await chrome.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: ['snoop'] });
    await saveSettings({ rulesets: { snoop: true }, lastSyncMessage: 'Snoop List ativada' });
  } catch (e) {
    await saveSettings({ lastSyncMessage: 'Snoop List indisponível: ' + String(e.message || e) });
  }
}

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  await saveSettings(settings);
  await seedRulesets();
  await rebuildDynamicRules();
  await rebuildSessionRules();
  await ensureAlarms();
});

chrome.runtime.onStartup.addListener(async () => {
  await seedRulesets();
  await rebuildDynamicRules();
  await rebuildSessionRules();
  await ensureAlarms();
});
