#!/usr/bin/env node
/**
 * Snoop Blocker — AI bridge.
 *
 * A tiny loopback HTTP server that stores the filter state an AI may edit.
 * The extension polls GET /snoop.json and applies it (options → IA / Ponte).
 *
 *   node ai/bridge-server.js [--port 8765] [--state ai/state.json]
 *
 * Endpoints
 *   GET  /health
 *   GET  /schema
 *   GET  /snoop.json
 *   PUT  /snoop.json            replace the whole state
 *   POST /snoop.json            merge arrays
 *   POST /filters               { add: [], remove: [] }
 *   POST /cosmetic              { add: [], remove: [] }
 *   POST /rulesets              { enable: [], disable: [] }
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const PORT = Number(argValue('port', process.env.SNOOP_BRIDGE_PORT || 8765));
const HOST = '127.0.0.1';
const STATE = path.resolve(argValue('state', path.join(import.meta.dirname, 'state.json')));
const MAX_BODY = 2 * 1024 * 1024;

const KNOWN_RULESETS = ['snoop'];

function emptyState() {
  return {
    filters: [],
    cosmetic: [],
    allowlist: [],
    enableRulesets: [],
    disableRulesets: [],
    updatedAt: new Date().toISOString()
  };
}

function sanitize(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('state must be an object');
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.length > 0 && x.length < 4000) : []);
  return {
    filters: list(data.filters),
    cosmetic: list(data.cosmetic),
    allowlist: list(data.allowlist).map((h) => h.toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h)),
    enableRulesets: list(data.enableRulesets).filter((id) => KNOWN_RULESETS.includes(id)),
    disableRulesets: list(data.disableRulesets).filter((id) => KNOWN_RULESETS.includes(id)),
    updatedAt: new Date().toISOString()
  };
}

let state = emptyState();
try {
  state = sanitize(JSON.parse(fs.readFileSync(STATE, 'utf8')));
} catch {
  state = emptyState();
}

async function persist() {
  const tmp = STATE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
  await fsp.rename(tmp, STATE);
}

function send(res, status, value) {
  const body = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  res.writeHead(status, {
    'Content-Type': typeof value === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    ...(res.snoopCors || {}),
    'Access-Control-Allow-Methods': 'GET,PUT,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function mergeUnique(base, add, remove) {
  const set = new Set(base);
  for (const item of remove || []) set.delete(item);
  for (const item of add || []) if (typeof item === 'string' && item) set.add(item);
  return [...set];
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';

  // Only extension pages (and origin-less local tools such as curl) may edit
  // state. A random website cannot use the bridge as a CSRF target.
  const origin = req.headers.origin;
  const originOk = !origin || origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
  if (!originOk) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('origin not allowed');
  }
  res.snoopCors = origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...res.snoopCors,
      'Access-Control-Allow-Methods': 'GET,PUT,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Max-Age': '600'
    });
    return res.end();
  }

  try {
    if (req.method === 'GET' && pathname === '/health') {
      return send(res, 200, { ok: true, service: 'snoop-bridge', updatedAt: state.updatedAt });
    }

    if (req.method === 'GET' && pathname === '/schema') {
      return send(res, 200, {
        filters: ['||ads.exemplo.com^', '@@||meusite.com^$script'],
        cosmetic: ['exemplo.com##.promo'],
        allowlist: ['banco.com.br'],
        enableRulesets: ['snoop'],
        disableRulesets: [],
        notes: 'All arrays are strings. enableRulesets/disableRulesets accept snoop.'
      });
    }

    if (pathname === '/snoop.json' && req.method === 'GET') {
      return send(res, 200, state);
    }

    if (pathname === '/snoop.json' && (req.method === 'PUT' || req.method === 'POST')) {
      const data = JSON.parse(await readBody(req));
      if (req.method === 'PUT') {
        state = sanitize(data);
      } else {
        const patch = sanitize(data);
        state = sanitize({
          filters: mergeUnique(state.filters, patch.filters),
          cosmetic: mergeUnique(state.cosmetic, patch.cosmetic),
          allowlist: mergeUnique(state.allowlist, patch.allowlist),
          enableRulesets: mergeUnique(state.enableRulesets, patch.enableRulesets),
          disableRulesets: mergeUnique(state.disableRulesets, patch.disableRulesets)
        });
      }
      await persist();
      return send(res, 200, { ok: true, state });
    }

    if (pathname === '/filters' && req.method === 'POST') {
      const data = JSON.parse(await readBody(req));
      state = sanitize({ ...state, filters: mergeUnique(state.filters, data.add, data.remove) });
      await persist();
      return send(res, 200, { ok: true, count: state.filters.length, state });
    }

    if (pathname === '/cosmetic' && req.method === 'POST') {
      const data = JSON.parse(await readBody(req));
      state = sanitize({ ...state, cosmetic: mergeUnique(state.cosmetic, data.add, data.remove) });
      await persist();
      return send(res, 200, { ok: true, count: state.cosmetic.length, state });
    }

    if (pathname === '/rulesets' && req.method === 'POST') {
      const data = JSON.parse(await readBody(req));
      state = sanitize({
        ...state,
        enableRulesets: mergeUnique(state.enableRulesets, data.enable),
        disableRulesets: mergeUnique(state.disableRulesets, data.disable)
      });
      await persist();
      return send(res, 200, { ok: true, state });
    }

    return send(res, 404, { ok: false, error: 'not found' });
  } catch (e) {
    return send(res, 400, { ok: false, error: String(e.message || e) });
  }
});

server.listen(PORT, HOST, () => {
  console.log('snoop bridge listening on http://' + HOST + ':' + PORT);
  console.log('state file: ' + STATE);
  console.log('extension URL: http://' + HOST + ':' + PORT + '/snoop.json');
});
