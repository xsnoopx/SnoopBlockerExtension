/**
 * Snoop Blocker filter engine.
 * Converts a practical subset of uBlock Origin / AdGuard / EasyList syntax
 * into Chrome declarativeNetRequest rules and cosmetic filter data.
 *
 * No Chrome APIs here: this module is shared by the service worker, the
 * options page (preview) and the Node build tools.
 */

/** Chrome 121+ allows 30k *safe* dynamic/session rules. */
export const MAX_DYNAMIC_RULES = 30000;
/** regexFilter rules are scarce: stay well below the 1,000 per ruleset cap. */
export const MAX_REGEX_RULES = 900;
/** Guaranteed static rules for an extension (base + enabled list rulesets). */
export const MAX_STATIC_RULES = 30000;
export const MAX_GENERIC_COSMETIC = 2500;
export const MAX_COSMETIC_PER_PAGE = 20000;

const RESOURCE_TYPES = new Set([
  'main_frame',
  'sub_frame',
  'stylesheet',
  'script',
  'image',
  'font',
  'object',
  'xmlhttprequest',
  'ping',
  'csp_report',
  'media',
  'websocket',
  'webtransport',
  'webbundle',
  'other'
]);

const TYPE_OPTIONS = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  'object-subrequest': 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  document: 'main_frame',
  doc: 'main_frame',
  font: 'font',
  media: 'media',
  websocket: 'websocket',
  ping: 'ping',
  beacon: 'ping',
  csp_report: 'csp_report',
  other: 'other',
  all: '*'
};

const SKIP_ACTION_OPTIONS = new Set([
  'csp',
  'removeparam',
  'queryprune',
  'header',
  'permissions',
  'replace',
  'urltransform',
  'rewrite',
  'cookie',
  'stealth',
  'redirect-rule'
]);

const TARGETED_OPTIONS = new Set(['app', 'client', 'ctag', 'network', 'extension']);

const POPUP_OPTIONS = new Set(['popup']);

const NO_BLOCK_OPTIONS = new Set(['genericblock', 'inline-script', 'inline-font', 'webrtc']);

const COSMETIC_FLAGS = new Set(['elemhide', 'generichide', 'specifichide', 'ghide', 'ehide', 'shide']);

const UNSUPPORTED_PROCEDURAL = [
  ':has-text(',
  ':upward(',
  ':xpath(',
  ':matches-attr(',
  ':matches-css(',
  ':matches-path(',
  ':min-text-length(',
  ':others(',
  ':watch-attr(',
  ':remove-attr(',
  ':remove-class(',
  ':matches-media(',
  ':matches-prop('
];

export const SCRIPTLET_NAMES = new Set([
  'set-constant',
  'abort-on-property-read',
  'abort-on-property-write',
  'remove-class',
  'set-cookie',
  'trusted-set-cookie',
  'no-setter',
  'no-getter',
  'prevent-fetch',
  'prevent-xhr',
  'json-prune',
  'addEventListener-defuser'
]);

export function emptyCosmetic() {
  return {
    generic: [],
    specific: {},
    genericExceptions: {},
    specificExceptions: {},
    scriptletsGeneric: [],
    scriptletsSpecific: {},
    rawCssGeneric: [],
    rawCssSpecific: {},
    disableAll: [],
    disableGeneric: [],
    disableSpecific: []
  };
}

export function emptyParsed() {
  return {
    network: [],
    cosmetic: emptyCosmetic(),
    errors: [],
    warnings: []
  };
}

const arraySets = new WeakMap();

function pushUnique(obj, key, value) {
  if (!obj[key]) obj[key] = [];
  const arr = obj[key];
  let set = arraySets.get(arr);
  if (!set) {
    set = new Set(arr);
    arraySets.set(arr, set);
  }
  if (!set.has(value)) {
    set.add(value);
    arr.push(value);
  }
}

function normDomain(d) {
  return String(d || '')
    .trim()
    .toLowerCase()
    .replace(/^\.+/, '')
    .replace(/\.+$/, '');
}

export function validDomain(d) {
  if (!d || d.length > 253) return false;
  if (d.includes('*') || d.includes('/') || d.includes(' ')) return false;
  return /^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/.test(d) || /^[a-z0-9-]+$/.test(d);
}

/**
 * Normaliza um site digitado pelo usuário: `https://www.exemplo.com/x?y=1`,
 * `exemplo.com:8080` e `exemplo.com` viram `exemplo.com`. Devolve '' quando
 * o valor não é um domínio utilizável.
 */
export function normalizeSiteInput(value) {
  let v = String(value || '').trim().toLowerCase();
  if (!v) return '';
  v = v.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  v = v.replace(/^[^/@]*@/, '');
  v = v.split(/[\/?#]/)[0];
  if (v.startsWith('[')) return ''; // IPv6 literal: sem equivalente no DNR
  v = v.replace(/:\d+$/, '');
  if (v.includes(':')) return '';
  v = v.replace(/^www\./, '').replace(/^\.+/, '').replace(/\.+$/, '');
  if (!v || v.includes('*') || v.includes(' ') || v.includes('..')) return '';
  return validDomain(v) ? v : '';
}

function domainList(value) {
  const include = [];
  const exclude = [];
  let invalid = 0;
  for (const part of String(value || '').split('|')) {
    const raw = part.trim();
    if (!raw) continue;
    const neg = raw.startsWith('~');
    const d = normDomain(neg ? raw.slice(1) : raw);
    if (!validDomain(d)) {
      invalid++;
      continue;
    }
    if (neg) exclude.push(d);
    else include.push(d);
  }
  return { include, exclude, invalid };
}

function splitOptions(line) {
  // AdGuard/EasyList path filters can start with '/', e.g.
  // "/wp-content/plugins/popup-maker/*". Only a trailing unescaped '/'
  // (or one immediately before the options '$') makes it a /regex/.
  if (line.startsWith('/')) {
    let lastSlash = -1;
    for (let i = line.length - 1; i >= 1; i--) {
      if (line[i] === '/' && line[i - 1] !== '\\') {
        lastSlash = i;
        break;
      }
    }
    if (lastSlash !== -1) {
      if (lastSlash === line.length - 1) return { pattern: line, options: '' };
      if (line[lastSlash + 1] === '$') {
        return { pattern: line.slice(0, lastSlash + 1), options: line.slice(lastSlash + 2) };
      }
    }
  }
  const dollar = line.indexOf('$');
  if (dollar === -1) return { pattern: line, options: '' };
  return { pattern: line.slice(0, dollar), options: line.slice(dollar + 1) };
}

function looksLikeRegex(pattern) {
  return pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/');
}

function regexUnsafe(pattern) {
  if (pattern.length > 1000) return true;
  if (/\\(?:[1-9]|k<)/.test(pattern)) return true; // backreferences
  if (/\(\?[=!<]/.test(pattern)) return true; // lookarounds
  if (/\(\?P</.test(pattern)) return true;
  // RE2 does not support these either.
  if (/\\[pP]\{/.test(pattern)) return false;
  try {
    new RegExp(pattern);
  } catch (e) {
    return true;
  }
  // ASCII only (DNR requirement).
  if (/[^\x00-\x7F]/.test(pattern)) return true;
  return false;
}

function normalizePattern(pattern) {
  let p = String(pattern || '').trim();
  if (!p) return '';
  // Hosts-file lines: "0.0.0.0 example.com"
  if (/^(?:\d{1,3}\.){3}\d{1,3}\s+/.test(p)) {
    const host = p.split(/\s+/)[1];
    return host ? '||' + host + '^' : '';
  }
  if (p.startsWith('||')) return p;
  if (p.startsWith('|')) return p;
  // Bare hostname -> domain anchor
  if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(p)) return '||' + p + '^';
  return p;
}

function supportedUrlFilter(pattern) {
  if (!pattern || pattern.length > 2000) return false;
  if (/[^\x00-\x7F]/.test(pattern)) return false;
  if (pattern.startsWith('||*')) return false;
  if (!pattern.startsWith('|') && pattern.includes('|')) return false;
  if (pattern.startsWith('|') && pattern.slice(2).includes('|') && !pattern.endsWith('|')) {
    // "||foo|bar" is invalid; "||foo|" is fine.
    return false;
  }
  return true;
}

function addNetwork(parsed, rule, raw) {
  if (!rule.condition.urlFilter && !rule.condition.regexFilter &&
      !(rule.condition.requestDomains && rule.condition.requestDomains.length)) {
    return false;
  }
  if (rule.condition.resourceTypes && rule.condition.resourceTypes.length === 0) return false;
  rule.raw = raw;
  parsed.network.push(rule);
  return true;
}

function parseNetwork(parsed, raw) {
  let line = raw.trim();
  let exception = false;
  if (line.startsWith('@@')) {
    exception = true;
    line = line.slice(2);
  }

  const { pattern: rawPattern, options } = splitOptions(line);
  const pattern = normalizePattern(rawPattern);
  if (!pattern) return;

  const opts = options ? options.split(',') : [];
  const condition = {};
  const resourceTypes = new Set();
  let priority = exception ? 200 : 100;
  let badfilter = false;
  let sawPopup = false;
  let sawNoBlock = false;
  let sawType = false;
  let sawDocument = false;
  let cosmeticFlag = null;

  for (const optRaw of opts) {
    const opt = optRaw.trim();
    if (!opt) continue;
    const eq = opt.indexOf('=');
    const keyRaw = (eq === -1 ? opt : opt.slice(0, eq)).toLowerCase();
    const value = eq === -1 ? '' : opt.slice(eq + 1);
    const neg = keyRaw.startsWith('~');
    const key = neg ? keyRaw.slice(1) : keyRaw;

    if (key === 'important') {
      priority = 1000;
      continue;
    }
    if (key === 'match-case') {
      condition.isUrlFilterCaseSensitive = true;
      continue;
    }
    if (key === 'third-party' || key === '3p') {
      condition.domainType = neg ? 'firstParty' : 'thirdParty';
      continue;
    }
    if (key === 'first-party' || key === '1p') {
      condition.domainType = neg ? 'thirdParty' : 'firstParty';
      continue;
    }
    if (key === 'strict1p') {
      condition.domainType = 'firstParty';
      continue;
    }
    if (key === 'strict3p') {
      condition.domainType = 'thirdParty';
      continue;
    }
    if (key === 'domain' || key === 'from') {
      const dl = domainList(value);
      if (dl.invalid) {
        // Dropping the restriction would turn the rule global.
        parsed.warnings.push({ line: raw, reason: 'wildcard/unsupported domain in ' + key });
        return;
      }
      if (dl.include.length) condition.initiatorDomains = dl.include;
      if (dl.exclude.length) condition.excludedInitiatorDomains = dl.exclude;
      continue;
    }
    if (key === 'to') {
      const dl = domainList(value);
      if (dl.invalid) {
        parsed.warnings.push({ line: raw, reason: 'wildcard/unsupported domain in to' });
        return;
      }
      if (dl.include.length) condition.requestDomains = dl.include;
      if (dl.exclude.length) condition.excludedRequestDomains = dl.exclude;
      continue;
    }
    if (key === 'denyallow') {
      const dl = domainList(value);
      if (dl.invalid) {
        parsed.warnings.push({ line: raw, reason: 'wildcard/unsupported domain in denyallow' });
        return;
      }
      if (dl.include.length) condition.excludedRequestDomains = dl.include;
      continue;
    }
    if (key === 'badfilter') {
      badfilter = true;
      continue;
    }
    if (COSMETIC_FLAGS.has(key)) {
      cosmeticFlag = key;
      continue;
    }
    if (SKIP_ACTION_OPTIONS.has(key)) {
      parsed.warnings.push({ line: raw, reason: 'option not supported: ' + key });
      return;
    }
    if (TARGETED_OPTIONS.has(key)) {
      parsed.warnings.push({ line: raw, reason: 'targeted option ignored: ' + key });
      return;
    }
    if (POPUP_OPTIONS.has(key)) {
      sawPopup = true;
      continue;
    }
    if (NO_BLOCK_OPTIONS.has(key)) {
      sawNoBlock = true;
      continue;
    }
    if (key === 'redirect' || key === 'empty' || key === 'mp4' || key === 'nooptext' || key === '1x1-transparent.gif') {
      // DNR cannot redirect to extension resources the way uBO does.
      // Blocking the request is a safe approximation.
      continue;
    }
    if (TYPE_OPTIONS[key]) {
      const t = TYPE_OPTIONS[key];
      sawType = true;
      if (t === 'main_frame') sawDocument = true;
      if (t === '*') {
        for (const x of RESOURCE_TYPES) resourceTypes.add(x);
      } else {
        resourceTypes.add(t);
      }
      continue;
    }
    // Unknown option: keep the blocking intent.
    parsed.warnings.push({ line: raw, reason: 'unknown option ignored: ' + key });
  }

  if ((sawPopup || sawNoBlock) && !sawType) return;

  if (cosmeticFlag) {
    if (!exception) return;
    const domain = patternToDomain(pattern);
    if (!domain) return;
    const c = parsed.cosmetic;
    if (cosmeticFlag === 'elemhide' || cosmeticFlag === 'ehide') pushUnique(c, 'disableAll', domain);
    else if (cosmeticFlag === 'generichide' || cosmeticFlag === 'ghide') pushUnique(c, 'disableGeneric', domain);
    else if (cosmeticFlag === 'specifichide' || cosmeticFlag === 'shide') pushUnique(c, 'disableSpecific', domain);
    return;
  }

  if (badfilter) {
    parsed._badfilter.add(normalizeBadfilter(raw));
    return;
  }

  let rulePattern = pattern;
  let isRegex = false;
  if (looksLikeRegex(pattern)) {
    rulePattern = pattern.slice(1, -1);
    isRegex = true;
    if (regexUnsafe(rulePattern)) {
      parsed.warnings.push({ line: raw, reason: 'unsafe regex ignored' });
      return;
    }
  } else {
    rulePattern = normalizePattern(pattern);
    if (!supportedUrlFilter(rulePattern)) {
      parsed.warnings.push({ line: raw, reason: 'urlFilter shape unsupported' });
      return;
    }
  }

  if (resourceTypes.size) condition.resourceTypes = [...resourceTypes];
  if (isRegex) condition.regexFilter = rulePattern;
  else condition.urlFilter = rulePattern;

  if (Object.keys(condition).length === 0) return;

  if (sawDocument) {
    // uBO's $document exception disables every filter for the whole frame.
    // allowAllRequests is the DNR equivalent and must outrank $important.
    if (exception) {
      const allCondition = { ...condition };
      delete allCondition.resourceTypes;
      allCondition.resourceTypes = ['main_frame'];
      addNetwork(parsed, { action: 'allowAllRequests', priority: 2000, condition: allCondition }, raw);
      const others = [...resourceTypes].filter((t) => t !== 'main_frame' && t !== 'sub_frame');
      if (others.length) {
        addNetwork(parsed, {
          action: 'allow',
          priority: 200,
          condition: { ...condition, resourceTypes: others }
        }, raw);
      }
      return;
    }
  }

  const action = exception ? 'allow' : 'block';
  addNetwork(parsed, { action, priority, condition }, raw);
}

function normalizeBadfilter(raw) {
  return raw
    .replace(/\$?badfilter,?/i, '')
    .replace(/,\s*$/, '')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function patternToDomain(pattern) {
  let p = pattern.trim();
  if (p.startsWith('||')) p = p.slice(2);
  else if (p.startsWith('|')) p = p.slice(1);
  p = p.replace(/\^$/, '').replace(/\/$/, '');
  if (!/^[a-z0-9._-]+$/i.test(p)) return null;
  const d = normDomain(p);
  return validDomain(d) ? d : null;
}

function splitScriptletArgs(inner) {
  const args = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  for (const ch of inner) {
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      cur += ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      args.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim() || args.length) args.push(cur.trim());
  return args.map((a) => {
    const s = a.trim();
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    return s;
  });
}

function addScriptlet(cosmetic, domains, name, args) {
  if (!SCRIPTLET_NAMES.has(name)) return false;
  const entry = { name, args };
  if (!domains.include.length) {
    cosmetic.scriptletsGeneric.push(entry);
  } else {
    for (const d of domains.include) pushUnique(cosmetic.scriptletsSpecific, d, entry);
  }
  return true;
}

function addSelector(cosmetic, domains, selector) {
  if (!selector) return;
  if (domains.include.length === 0) {
    pushUnique(cosmetic, 'generic', selector);
  } else {
    for (const d of domains.include) pushUnique(cosmetic.specific, d, selector);
  }
  for (const d of domains.exclude) {
    if (domains.include.length === 0) pushUnique(cosmetic.genericExceptions, d, selector);
    else pushUnique(cosmetic.specificExceptions, d, selector);
  }
}

function addRawCss(cosmetic, domains, css) {
  if (!css) return;
  if (!domains.include.length) pushUnique(cosmetic, 'rawCssGeneric', css);
  else for (const d of domains.include) pushUnique(cosmetic.rawCssSpecific, d, css);
}

/**
 * Split a cosmetic selector into its plain part and its `:style(...)` bodies.
 * Returns null when the pseudo does not close, so the filter is dropped
 * instead of leaking unbalanced CSS.
 */
function extractStylePseudo(selector) {
  const source = String(selector || '');
  const lower = source.toLowerCase();
  const STYLE = ':style(';
  const REMOVE = ':remove()';
  let out = '';
  let styles = [];
  let removed = false;
  let i = 0;
  while (i < source.length) {
    const styleAt = lower.indexOf(STYLE, i);
    const removeAt = lower.indexOf(REMOVE, i);
    if (removeAt !== -1 && (styleAt === -1 || removeAt < styleAt)) {
      out += source.slice(i, removeAt);
      removed = true;
      i = removeAt + REMOVE.length;
      continue;
    }
    if (styleAt === -1) {
      out += source.slice(i);
      break;
    }
    out += source.slice(i, styleAt);
    let depth = 1;
    let quote = null;
    let body = '';
    let closed = false;
    let j = styleAt + STYLE.length;
    for (; j < source.length; j++) {
      const ch = source[j];
      if (quote) {
        if (ch === '\\') { body += ch + (source[j + 1] || ''); j++; continue; }
        body += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '\\') { body += ch + (source[j + 1] || ''); j++; continue; }
      if (ch === '"' || ch === "'") { quote = ch; body += ch; continue; }
      if (ch === '(') { depth++; body += ch; continue; }
      if (ch === ')') {
        depth--;
        if (depth === 0) { closed = true; break; }
        body += ch;
        continue;
      }
      body += ch;
    }
    if (!closed) return null;
    styles.push(body);
    i = j + 1;
  }
  return { selector: out, styles, removed };
}

/** Build the CSS rule for a `:style(...)` filter, forcing !important. */
function styleFilterCss(selector, styleTexts) {
  let decls = [];
  for (const text of styleTexts) decls = decls.concat(splitDeclarations(text));
  const root = cosmeticTargetsPageRoot(selector);
  decls = decls
    .map((d) => (/!\s*important\s*$/i.test(d) ? d : d + ' !important'))
    .filter((d) => !(root && isHidingDeclaration(d)));
  if (!decls.length) return '';
  return selector + '{' + decls.join(';') + '}';
}

function parseCosmetic(parsed, raw) {
  const c = parsed.cosmetic;
  for (const m of ['#@#', '#$#', '#?#', '#%#', '##']) {
    const i = raw.indexOf(m);
    if (i === -1) continue;
    const marker = m;
    const selector = raw.slice(i + m.length).trim();
    const left = raw.slice(0, i).trim();
    const domains = { include: [], exclude: [] };
    if (left) {
      for (const part of left.split(',')) {
        const s = part.trim();
        if (!s) continue;
        if (s.startsWith('~')) {
          const d = normDomain(s.slice(1));
          if (validDomain(d)) domains.exclude.push(d);
        } else {
          const d = normDomain(s);
          if (validDomain(d)) domains.include.push(d);
        }
      }
    }

    if (marker === '#@#' || marker === '##') {
      const cleaned = extractStylePseudo(selector);
      if (!cleaned) return;
      const plain = cleaned.selector.trim();
      if (marker === '#@#') {
        // Cosmetic exception.
        if (!plain) return;
        if (!domains.include.length && !domains.exclude.length) {
          pushUnique(c.genericExceptions, '*', plain);
          return;
        }
        if (!domains.include.length) {
          for (const d of domains.exclude) pushUnique(c.genericExceptions, d, plain);
          return;
        }
        for (const d of domains.include) pushUnique(c.specificExceptions, d, plain);
        return;
      }

      // "##"
      if (!plain) return;
      if (plain.startsWith('^')) return; // HTML filter
      if (plain.startsWith('+js(') && plain.endsWith(')')) {
        const inner = plain.slice(4, -1);
        const parts = splitScriptletArgs(inner);
        if (parts.length) addScriptlet(c, domains, parts[0], parts.slice(1));
        return;
      }
      if (UNSUPPORTED_PROCEDURAL.some((p) => plain.includes(p))) return;
      if (cleaned.styles.length) {
        // `:style(...)` changes properties, it never hides the element.
        const css = styleFilterCss(plain, cleaned.styles);
        if (css) addRawCss(c, domains, css);
      }
      if (cleaned.removed) {
        // `:remove()` really removes the node, so display:none is correct.
        if (!cosmeticTargetsPageRoot(plain)) addSelector(c, domains, plain);
      } else if (!cleaned.styles.length) {
        if (cosmeticTargetsPageRoot(plain)) return;
        addSelector(c, domains, plain);
      }
      return;
    }
    if (marker === '#?#') return; // extended CSS: unsupported
    if (marker === '#%#') return; // script injection: unsupported by design
    if (marker === '#$#') {
      addRawCss(c, domains, selector);
      return;
    }
  }
}

function parseHostsLine(parsed, raw) {
  const m = raw.match(/^(?:0\.0\.0\.0|127\.0\.0\.1|::1|::)\s+([^\s#]+)/);
  if (!m) return false;
  const host = m[1].trim();
  if (!host || host === 'localhost' || !/[a-z]/i.test(host)) return false;
  parseNetwork(parsed, '||' + host + '^');
  return true;
}

export function parseFilters(text, source = 'input') {
  const parsed = emptyParsed();
  parsed._badfilter = new Set();
  if (!text) {
    parsed._badfilter = undefined;
    return parsed;
  }
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('!') || line.startsWith('[')) continue;
    if (line.startsWith('#') &&
        !['##', '#@#', '#$#', '#?#', '#%#'].some((m) => line.startsWith(m))) continue;
    if (parseHostsLine(parsed, line)) continue;
    if (line.includes('##') || line.includes('#@#') || line.includes('#$#') || line.includes('#?#') || line.includes('#%#')) {
      parseCosmetic(parsed, line);
      continue;
    }
    parseNetwork(parsed, line);
  }

  if (parsed._badfilter && parsed._badfilter.size) {
    parsed.network = parsed.network.filter((r) => !parsed._badfilter.has(normalizeBadfilter(r.raw)));
  }
  delete parsed._badfilter;
  parsed.source = source;
  return parsed;
}

export function mergeParsed(target, source) {
  for (const r of source.network) target.network.push(r);
  mergeCosmetic(target.cosmetic, source.cosmetic);
  for (const e of source.errors || []) target.errors.push(e);
  for (const w of source.warnings || []) target.warnings.push(w);
  return target;
}

export function mergeCosmetic(target, source) {
  if (!source) return target;
  const tc = target;
  for (const s of source.generic || []) pushUnique(tc, 'generic', s);
  for (const [k, v] of Object.entries(source.specific || {})) for (const s of v) pushUnique(tc.specific, k, s);
  for (const [k, v] of Object.entries(source.genericExceptions || {})) for (const s of v) pushUnique(tc.genericExceptions, k, s);
  for (const [k, v] of Object.entries(source.specificExceptions || {})) for (const s of v) pushUnique(tc.specificExceptions, k, s);
  for (const e of source.scriptletsGeneric || []) {
    if (!tc.scriptletsGeneric.some((x) => sameScriptlet(x, e))) pushUnique(tc, 'scriptletsGeneric', e);
  }
  for (const [k, v] of Object.entries(source.scriptletsSpecific || {})) {
    for (const e of v) {
      if (!(tc.scriptletsSpecific[k] || []).some((x) => sameScriptlet(x, e))) pushUnique(tc.scriptletsSpecific, k, e);
    }
  }
  for (const css of source.rawCssGeneric || []) pushUnique(tc, 'rawCssGeneric', css);
  for (const [k, v] of Object.entries(source.rawCssSpecific || {})) for (const css of v) pushUnique(tc.rawCssSpecific, k, css);
  for (const d of source.disableAll || []) pushUnique(tc, 'disableAll', d);
  for (const d of source.disableGeneric || []) pushUnique(tc, 'disableGeneric', d);
  for (const d of source.disableSpecific || []) pushUnique(tc, 'disableSpecific', d);
  return target;
}

function sameScriptlet(a, b) {
  return a && b && a.name === b.name && JSON.stringify(a.args) === JSON.stringify(b.args);
}

/**
 * Restrict generic cosmetic filters and scriptlets to a set of domains.
 * Used for plugins that declare `matches`: an unscoped selector should never
 * leak into every website.
 */
export function scopeCosmetic(cosmetic, domains) {
  const out = emptyCosmetic();
  const list = (domains || []).filter((d) => validDomain(normDomain(d))).map(normDomain);
  if (!list.length) {
    mergeCosmetic(out, cosmetic);
    return out;
  }
  for (const [k, v] of Object.entries(cosmetic.specific || {})) for (const s of v) pushUnique(out.specific, k, s);
  for (const [k, v] of Object.entries(cosmetic.genericExceptions || {})) for (const s of v) pushUnique(out.genericExceptions, k, s);
  for (const [k, v] of Object.entries(cosmetic.specificExceptions || {})) for (const s of v) pushUnique(out.specificExceptions, k, s);
  for (const [k, v] of Object.entries(cosmetic.scriptletsSpecific || {})) {
    for (const e of v) pushUnique(out.scriptletsSpecific, k, e);
  }
  for (const [k, v] of Object.entries(cosmetic.rawCssSpecific || {})) for (const css of v) pushUnique(out.rawCssSpecific, k, css);
  for (const d of cosmetic.disableAll || []) pushUnique(out, 'disableAll', d);
  for (const d of cosmetic.disableGeneric || []) pushUnique(out, 'disableGeneric', d);
  for (const d of cosmetic.disableSpecific || []) pushUnique(out, 'disableSpecific', d);
  for (const d of list) {
    for (const s of cosmetic.generic || []) pushUnique(out.specific, d, s);
    for (const e of cosmetic.scriptletsGeneric || []) pushUnique(out.scriptletsSpecific, d, e);
    for (const css of cosmetic.rawCssGeneric || []) pushUnique(out.rawCssSpecific, d, css);
  }
  return out;
}

export function dedupeNetwork(rules) {
  const seen = new Set();
  const out = [];
  for (const r of rules) {
    const key = r.action + '|' + (r.priority || 0) + '|' + JSON.stringify(r.condition);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

/**
 * Convert `||example.com^` into a requestDomains condition. It is smaller,
 * faster, and lets Chrome use its domain index instead of URL matching.
 */
export function optimizeCondition(condition) {
  const c = { ...condition };
  if (c.isUrlFilterCaseSensitive) return c;
  if (c.requestDomains && c.requestDomains.length) return c;
  const f = c.urlFilter;
  if (!f || !f.startsWith('||') || !f.endsWith('^')) return c;
  const domain = f.slice(2, -1);
  if (!/^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+$/i.test(domain)) return c;
  delete c.urlFilter;
  c.requestDomains = [domain.toLowerCase()];
  return c;
}

/**
 * Enforce the DNR ruleset budget. Regex rules are capped separately because
 * Chrome allows at most 1,000 per ruleset.
 */
export function limitRules(rules, max = MAX_DYNAMIC_RULES, maxRegex = MAX_REGEX_RULES) {
  const out = [];
  let regex = 0;
  for (const r of rules) {
    if (out.length >= max) break;
    if (r.condition && r.condition.regexFilter) {
      if (regex >= maxRegex) continue;
      regex++;
    }
    out.push(r);
  }
  return out;
}

function toRules(parsed, startId, max, maxRegex, optimize) {
  const network = limitRules(dedupeNetwork(parsed.network), max, maxRegex);
  const rules = [];
  let id = startId;
  for (const r of network) {
    rules.push({
      id: id++,
      priority: r.priority,
      action: { type: r.action },
      condition: optimize ? optimizeCondition(r.condition) : r.condition
    });
  }
  return rules;
}

export function toStaticRules(parsed, startId = 1) {
  return toRules(parsed, startId, 300000, MAX_REGEX_RULES, true);
}

export function toDynamicRules(parsed, startId = 1, max = MAX_DYNAMIC_RULES, maxRegex = MAX_REGEX_RULES) {
  return toRules(parsed, startId, max, maxRegex, true);
}

export function domainSuffixes(host) {
  const out = [];
  const h = String(host || '').toLowerCase();
  if (!h) return out;
  if (/^(?:\d{1,3}\.){3}\d{1,3}$/.test(h) || h.includes(':')) return [h];
  const parts = h.split('.').filter(Boolean);
  if (parts.length === 1) return [h];
  for (let i = 0; i < parts.length; i++) {
    if (i === parts.length - 1) break;
    out.push(parts.slice(i).join('.'));
  }
  return out;
}

function hasAny(list, suffixes) {
  for (const s of suffixes) if (list.includes(s)) return true;
  return false;
}

/** Split a selector list on top-level commas (ignores commas inside (), [] and quotes). */
function splitSelectorList(selector) {
  const parts = [];
  let cur = '';
  let depth = 0;
  let quote = null;
  const s = String(selector || '');
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      cur += ch;
      if (ch === '\\') { cur += s[++i] || ''; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') { cur += ch + (s[++i] || ''); continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === '(' || ch === '[') { depth++; cur += ch; continue; }
    if (ch === ')' || ch === ']') { if (depth > 0) depth--; cur += ch; continue; }
    if (ch === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** The subject (last compound) of one complex selector. */
function selectorSubject(part) {
  const s = String(part || '');
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\') { i++; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '\\') { i++; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '(' || ch === '[') { depth++; continue; }
    if (ch === ')' || ch === ']') { if (depth > 0) depth--; continue; }
    if (depth === 0 && /[\s>+~]/.test(ch)) start = i + 1;
  }
  return s.slice(start).trim();
}

/**
 * A selector whose subject is the page root hides the whole document.
 * Reddit ships `body:not([style^="overflow:"])`-style filters that must never
 * become `display:none`, otherwise the page turns into a dark rectangle.
 */
export function cosmeticTargetsPageRoot(selector) {
  for (const part of splitSelectorList(selector)) {
    const subject = selectorSubject(part);
    if (!subject) continue;
    // Pseudo-elements (::before, ::backdrop, ...) are not the element itself.
    if (/:{1,2}(?:before|after|backdrop|marker|selection|first-line|first-letter)(?![a-z0-9_-])/i.test(subject)) continue;
    if (/^:root(?![a-z0-9_-])/i.test(subject)) return true;
    const m = /^([a-z][\w-]*)/i.exec(subject);
    if (!m) continue;
    const tag = m[1].toLowerCase();
    if (tag === 'html' || tag === 'body') return true;
    if (subject === '*') return true;
  }
  return false;
}

export function unsafeCosmeticSelector(selector) {
  const s = String(selector || '').trim();
  if (!s) return true;
  return cosmeticTargetsPageRoot(s);
}

function splitDeclarations(styleText) {
  return String(styleText || '')
    .split(';')
    .map((d) => d.trim())
    .filter(Boolean)
    .filter((d) => !/[{}]/.test(d));
}

function isHidingDeclaration(decl) {
  return /^display\s*:\s*none\b/i.test(decl) ||
    /^visibility\s*:\s*hidden\b/i.test(decl) ||
    /^opacity\s*:\s*0(?:\.0+)?(?:[^\d.]|$)/i.test(decl);
}

/** A raw CSS rule that would hide the page root is refused as well. */
export function unsafeRawCss(css) {
  const s = String(css || '');
  const open = s.indexOf('{');
  if (open === -1) return false;
  const sel = s.slice(0, open).trim();
  if (!sel || !cosmeticTargetsPageRoot(sel)) return false;
  const close = s.lastIndexOf('}');
  const body = close > open ? s.slice(open + 1, close) : s.slice(open + 1);
  return splitDeclarations(body).some(isHidingDeclaration);
}

export function cosmeticForHost(cosmetic, host) {
  const suffixes = domainSuffixes(host);
  const disableAll = hasAny(cosmetic.disableAll || [], suffixes);
  if (disableAll) {
    return { selectors: [], scriptlets: [], rawCss: [], disabled: true };
  }

  const disableGeneric = hasAny(cosmetic.disableGeneric || [], suffixes);
  const disableSpecific = hasAny(cosmetic.disableSpecific || [], suffixes);

  const selectors = new Set(disableGeneric ? [] : cosmetic.generic || []);
  if (!disableSpecific) {
    for (const s of suffixes) {
      for (const sel of cosmetic.specific?.[s] || []) selectors.add(sel);
    }
  }
  const excluded = new Set();
  if (!disableGeneric) {
    for (const ex of cosmetic.genericExceptions?.['*'] || []) {
      selectors.delete(ex);
      excluded.add(ex);
    }
    for (const s of suffixes) {
      for (const ex of cosmetic.genericExceptions?.[s] || []) {
        selectors.delete(ex);
        excluded.add(ex);
      }
    }
  }
  if (!disableSpecific) {
    for (const s of suffixes) {
      for (const ex of cosmetic.specificExceptions?.[s] || []) {
        selectors.delete(ex);
        excluded.add(ex);
      }
    }
  }

  const scriptlets = [];
  for (const e of cosmetic.scriptletsGeneric || []) scriptlets.push(e);
  if (!disableSpecific) {
    for (const s of suffixes) for (const e of cosmetic.scriptletsSpecific?.[s] || []) scriptlets.push(e);
  }

  const rawCss = [];
  if (!disableGeneric) for (const css of cosmetic.rawCssGeneric || []) rawCss.push(css);
  if (!disableSpecific) {
    for (const s of suffixes) for (const css of cosmetic.rawCssSpecific?.[s] || []) rawCss.push(css);
  }
  const safeRawCss = rawCss.filter((css) => {
    if (unsafeRawCss(css)) return false;
    const open = String(css).indexOf('{');
    if (open === -1) return true;
    return !excluded.has(String(css).slice(0, open).trim());
  });

  let arr = [...selectors].filter((sel) => !unsafeCosmeticSelector(sel));
  if (arr.length > MAX_COSMETIC_PER_PAGE) arr = arr.slice(0, MAX_COSMETIC_PER_PAGE);
  return { selectors: arr, scriptlets, rawCss: safeRawCss, disabled: false };
}

export function cosmeticCss(selectors, rawCss = []) {
  const parts = [];
  for (const css of rawCss) if (!unsafeRawCss(css)) parts.push(css);
  for (const sel of selectors) {
    if (unsafeCosmeticSelector(sel)) continue;
    parts.push(sel + '{display:none!important}');
  }
  return parts.join('\n');
}

export function serializeCosmetic(cosmetic) {
  return {
    generic: cosmetic.generic,
    specific: cosmetic.specific,
    genericExceptions: cosmetic.genericExceptions,
    specificExceptions: cosmetic.specificExceptions,
    scriptletsGeneric: cosmetic.scriptletsGeneric,
    scriptletsSpecific: cosmetic.scriptletsSpecific,
    rawCssGeneric: cosmetic.rawCssGeneric,
    rawCssSpecific: cosmetic.rawCssSpecific,
    disableAll: cosmetic.disableAll,
    disableGeneric: cosmetic.disableGeneric,
    disableSpecific: cosmetic.disableSpecific
  };
}

export function countNetwork(parsed) {
  return dedupeNetwork(parsed.network).length;
}

export function parseMatches(match) {
  // "*://*.example.com/*" -> "example.com"; "*://example.com/*" -> "example.com"
  const m = String(match || '').match(/^[^:]+:\/\/([^/]+)\//);
  if (!m) return null;
  let host = m[1].toLowerCase();
  if (host === '*') return null;
  host = host.replace(/^\*\./, '');
  return validDomain(host) ? host : null;
}

/** Small deterministic hash used to skip unnecessary rule rebuilds. */
export function hashString(input) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const s = String(input || '');
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 16777619) >>> 0;
    h2 = (Math.imul(h2 ^ c, 2246822519) + i) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}
