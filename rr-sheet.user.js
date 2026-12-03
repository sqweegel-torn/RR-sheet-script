// ==UserScript==
// @name         Ravens Reach → Sheet (manual, read-only)
// @namespace    rr-tracker
// @version      3.23
// @description  One click: reads what is ALREADY on your screen (activities, sparring stats, recipes, inventory, sidebar profile) and sends it to your own Google Sheet. Never contacts the game, never clicks or acts for you. New in 3.20+: it can also keep a copy of the game's own responses that already reach your browser (passive, read-only) so details no longer need to be expanded. 3.22: page report + automatic upload (rides on the Auto tick); chat and private messages are never stored.
// @match        https://ravensreach.online/*
// @updateURL    https://raw.githubusercontent.com/sqweegel-torn/RR-sheet-script/main/rr-sheet.user.js
// @downloadURL  https://raw.githubusercontent.com/sqweegel-torn/RR-sheet-script/main/rr-sheet.user.js
// @noframes
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-start
// @connect      script.google.com
// @connect      script.googleusercontent.com
// ==/UserScript==

/*  HOW IT WORKS
 *  - By default nothing runs by itself: no requests to ravensreach.online, ever. If you tick "Auto" on the little bar, the script re-reads the text on your screen when it changes and sends what is new to YOUR sheet; it still never clicks or acts in the game.
 *  - You open a page (Activities, Sparring, a crafting skill, Inventory…), expand/“Load more” whatever you want
 *    included, then click "Scan page". The script reads the text on screen, works out which page it is, and shows
 *    a preview. Only when you press "Send to sheet" does anything leave the page — to YOUR Apps Script URL.
 *  - It never clicks buttons in the game. Your game login/cookies are never read or sent.
 *  - 3.23: a slow upload (more than a minute) is no longer reported as a failure; the script asks the receiver whether the save finished.
 *  - 3.22: a page report (what is on each page you open: headings, tables, buttons, text) is kept the same way, and with "Auto" ticked the API copy + page report are uploaded by themselves every few minutes (only when new). Chat, messages, settings and account areas are never stored: only their shape.
 *  - API recorder (3.20/3.21): from page load it only LISTENS to what the game's own page already receives from its own server
 *    (fetch / XHR / WebSocket replies). It adds no request, clicks nothing, and changes nothing the page sees. Tokens, cookies and
 *    e-mails are blanked. The copy stays in your browser until you press "Send API" (to YOUR sheet, tab ApiRaw).
 */
/* ===== PASSIVE API RECORDER (v3.20) =====
 * Runs at document-start. It only LISTENS to responses the game page already receives (fetch, XHR, WebSocket messages):
 * it adds no requests, clicks nothing and never changes what the page gets. Same-origin only. Nothing leaves the page
 * until you press "Send API" on the panel. Secrets (tokens, cookies, e-mails…) are blanked before anything is stored. */
const RRAPI = (function () {
  const MAXN = 200, MAXBODY = 44000, MAXTOTAL = 900000, MAXWS = 40;
  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;
  const BADKEY = /token|secret|passw|auth|session|cookie|csrf|xsrf|jwt|api[_-]?key|e-?mail|^ip$/i;
  // Private areas (chat, messages, account…): only the SHAPE is recorded (key names, counts), never the content. WebSocket messages likewise.
  const PRIVATE = /chat|messag|inbox|conversation|notif|(^|[./])dm([./]|$)|auth|account|billing|payment|mail|invite|friend|block|passw|setting/i;
  function meta(v) {
    try {
      let d = v; if (d && d.result) d = d.result.data; if (d && d.json !== undefined) d = d.json;
      if (Array.isArray(d)) return { private: true, kind: 'array', n: d.length, itemKeys: d[0] && typeof d[0] === 'object' ? Object.keys(d[0]).slice(0, 25) : [] };
      if (d && typeof d === 'object') return { private: true, kind: 'object', keys: Object.keys(d).slice(0, 40) };
      return { private: true, kind: typeof d };
    } catch (e) { return { private: true }; }
  }
  let buf = [], saveT = 0, wsCount = 0, cb = null; const early = [];
  try { buf = JSON.parse(GM_getValue('rr_api', '[]')) || []; } catch (e) { buf = []; }
  // anything kept by 3.20 / 3.21 in the old whole-batch format, or from private areas, is dropped on load
  buf = buf.filter(x => String(x.p).indexOf(',') < 0 && !PRIVATE.test(String(x.p)) && (x.m !== 'WS' || /"private":true/.test(x.b || '')));
  function note(label) { if (cb) { try { cb(label); } catch (e) { } } else if (early.length < 200) early.push(label); }
  const enabled = () => GM_getValue('rr_api_on', true);
  const total = () => buf.reduce((a, x) => a + (x.b ? x.b.length : 0), 0);
  const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { GM_setValue('rr_api', JSON.stringify(buf)); } catch (e) { } }, 1200); };
  function hash(s) { let a = 5381; for (let i = 0; i < s.length; i++) a = ((a << 5) + a + s.charCodeAt(i)) | 0; return (a >>> 0).toString(36); }
  function scrub(v, d) {
    if (d > 10) return '…';
    if (Array.isArray(v)) return v.slice(0, 500).map(x => scrub(x, d + 1));
    if (v && typeof v === 'object') { const o = {}; Object.keys(v).forEach(k => { o[k] = BADKEY.test(k) ? '[redacted]' : scrub(v[k], d + 1); }); return o; }
    return v;
  }
  function scrubText(t) { return t.replace(/(csrf|xsrf|token|authenticity|session|secret|password)([^<>\n]{0,40}?)([A-Za-z0-9_\-.=+\/]{20,})/gi, '$1$2[redacted]'); }
  // tRPC batches (/trpc/a,b,c?batch=1) are split into one entry per procedure, and big bodies into parts, so each stays inside one sheet cell.
  function push(m, path, s, ct, b) {
    const sig = m + ' ' + path.replace(/ \[part \d+\/\d+\]$/, '');
    const rid = hash(m + ' ' + path + ' ' + b);
    const parts = []; for (let o = 0; o < Math.max(1, b.length) && parts.length < 8; o += MAXBODY) parts.push(b.slice(o, o + MAXBODY));
    parts.forEach((chunk, i) => {
      const pp = parts.length > 1 ? path + ' [part ' + (i + 1) + '/' + parts.length + ']' : path;
      const k = hash(m + ' ' + pp + ' ' + chunk);
      if (buf.some(x => x.k === k)) return;                                     // exact same reply already held
      buf.push({ k: k, t: new Date().toISOString(), m: m, p: pp, s: s || 0, ct: String(ct || '').split(';')[0], n: b.length, b: chunk, g: sig, r: rid });
    });
    // keep only the 2 newest different replies per endpoint (ticks repeat every few seconds); all parts of a reply go together
    const reps = []; buf.forEach(x => { if (x.g === sig && reps.indexOf(x.r) < 0) reps.push(x.r); });
    while (reps.length > 2) { const old = reps.shift(); buf = buf.filter(x => !(x.g === sig && x.r === old)); }
    while (buf.length > MAXN || total() > MAXTOTAL) buf.shift();
  }
  function add(m, u, s, ct, body) {
    try {
      if (!enabled()) return;
      let url; try { url = new URL(u, location.href); } catch (e) { return; }
      if (url.host !== location.host) return;                                   // the game's own server only
      if (/\.(js|mjs|css|map|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|mp3|ogg|mp4|webm)$/i.test(url.pathname)) return;
      if (/^\/cdn-cgi\//.test(url.pathname)) return;                            // Cloudflare analytics beacon, not the game
      if (m !== 'WS' && !/json|text|xml|html/i.test(ct || '')) return;
      let b = String(body == null ? '' : body), parsed = null;
      if (/json/i.test(ct || '') || /^\s*[\[{]/.test(b)) { try { parsed = scrub(JSON.parse(b), 0); } catch (e) { parsed = null; } }
      const trpc = /^\/trpc\//.test(url.pathname) ? url.pathname.slice(6).split(',') : null;
      if (m === 'WS') {
        note('ws'); push(m, url.pathname, s, ct, JSON.stringify(meta(parsed)));
      } else if (trpc && Array.isArray(parsed) && parsed.length === trpc.length) {
        let inp = {}; try { inp = scrub(JSON.parse(url.searchParams.get('input') || '{}'), 0) || {}; } catch (e) { inp = {}; }
        trpc.forEach((name, i) => {
          note(name);
          let a = ''; try { a = inp[i] !== undefined ? JSON.stringify(inp[i]) : ''; } catch (e) { a = ''; }
          if (a === '{"json":null}' || a === '{}') a = '';
          push(m, '/trpc/' + name + (a ? '?input=' + a.slice(0, 300) : ''), s, ct, JSON.stringify(PRIVATE.test(name) ? meta(parsed[i]) : parsed[i]));
        });
      } else {
        note(trpc ? trpc.join(',') : url.pathname);
        const q = []; url.searchParams.forEach((v, k) => q.push(k + '=' + (BADKEY.test(k) ? '[redacted]' : String(v).slice(0, k === 'input' ? 300 : 40))));
        const path = url.pathname + (q.length ? '?' + q.join('&') : '');
        if (PRIVATE.test(url.pathname)) b = JSON.stringify(meta(parsed)); else if (parsed !== null) b = JSON.stringify(parsed); else b = scrubText(b);
        push(m, path, s, ct, b);
      }
      persist();
      try { document.dispatchEvent(new Event('rr-api')); } catch (e) { }
    } catch (e) { }
  }
  function hook() {
    try {
      const of = W.fetch;
      if (typeof of === 'function' && !of.__rr) {
        const nf = function (input, init) {
          const p = of.apply(this, arguments);
          try {
            const m = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
            const u = typeof input === 'string' ? input : (input && input.url) || String(input);
            p.then(r => { try { const ct = r.headers.get('content-type') || ''; if (!/json|text|xml|html/i.test(ct)) return; r.clone().text().then(t => add(m, u, r.status, ct, t), () => { }); } catch (e) { } }, () => { });
          } catch (e) { }
          return p;
        };
        nf.__rr = true;
        W.fetch = (typeof exportFunction === 'function') ? exportFunction(nf, W) : nf;
      }
    } catch (e) { }
    try {
      const XO = W.XMLHttpRequest && W.XMLHttpRequest.prototype;
      if (XO && !XO.open.__rr) {
        const oo = XO.open, os = XO.send;
        XO.open = function (m, u) { try { this.__rr = { m: String(m || 'GET').toUpperCase(), u: String(u) }; } catch (e) { } return oo.apply(this, arguments); };
        XO.send = function () {
          try {
            const x = this;
            x.addEventListener('load', function () {
              try {
                const i = x.__rr; if (!i) return;
                const rt = x.responseType; if (rt && rt !== 'text' && rt !== 'json') return;
                add(i.m, i.u, x.status, x.getResponseHeader('content-type') || '', rt === 'json' ? JSON.stringify(x.response) : x.responseText);
              } catch (e) { }
            });
          } catch (e) { }
          return os.apply(this, arguments);
        };
        XO.open.__rr = true;
      }
    } catch (e) { }
    try {
      const OW = W.WebSocket;
      if (typeof OW === 'function' && !OW.__rr) {
        const NW = function (url, protocols) {
          const ws = protocols === undefined ? new OW(url) : new OW(url, protocols);
          try {
            ws.addEventListener('message', ev => { try { if (typeof ev.data === 'string' && wsCount < MAXWS * 50) { wsCount++; add('WS', String(url).replace(/^ws/i, 'http'), 0, 'application/json', ev.data); } } catch (e) { } });
          } catch (e) { }
          return ws;
        };
        NW.prototype = OW.prototype; NW.__rr = true;
        ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach(k => { try { NW[k] = OW[k]; } catch (e) { } });
        W.WebSocket = (typeof exportFunction === 'function') ? exportFunction(NW, W) : NW;
      }
    } catch (e) { }
  }
  if (enabled()) hook();                                                         // paused = the page is not even touched after a reload
  return {
    list: () => buf.map(x => ({ k: x.k, t: x.t, m: x.m, p: x.p, s: x.s, ct: x.ct, n: x.n, b: x.b })),
    count: () => buf.length,
    bytes: total,
    clear: () => { buf = []; try { GM_setValue('rr_api', '[]'); } catch (e) { } try { document.dispatchEvent(new Event('rr-api')); } catch (e) { } },
    on: () => enabled(),
    hash: hash,
    drop: keys => { const k = new Set(keys); buf = buf.filter(x => !k.has(x.k)); persist(); try { document.dispatchEvent(new Event('rr-api')); } catch (e) { } },
    onCall: f => { cb = f; early.splice(0).forEach(l => { try { f(l); } catch (e) { } }); },
    setOn: v => { GM_setValue('rr_api_on', !!v); if (v) hook(); },
  };
})();

function rrMain() {
  'use strict';
  const K = { url: 'rr_url', token: 'rr_token', player: 'rr_player', auto: 'rr_auto', hide: 'rr_hide' };
  const get = (k, d = '') => GM_getValue(k, d);
  const set = (k, v) => GM_setValue(k, v);

  // <parser>
  const SK = ['forage', 'fishing', 'hunting', 'logging', 'mining', 'toolsmithing', 'cooking', 'smelting',
    'armorcraft', 'armorcrafting', 'weaponcraft', 'weaponcrafting', 'farming'];
  const NAV = ['notifications', 'profile', 'fjord', 'inventory', 'sparring', 'activities', 'my saga', 'my clan',
    'the wilds', 'homestead', 'scouting', 'hunts', 'notice', 'forums', 'roadmap'];
  const STOP = new Set(NAV.concat(['equip', 'unequip', 'equipped', 'items', 'item', 'workshop', 'craft', 'load more', 'all', 'tools',
    'weapons', 'components', 'materials', 'recipes', 'crafting', 'back to activities', 'back to fjord', 'skill', 'chat',
    'feedback', 'everything', 'sell', 'use', 'drop', 'consume', 'eat', 'repair', 'stash', 'search', 'sort', 'filter',
    'tool equipped', 'train', 'train your stats', 'gathering', 'sparring', 'activities', 'quality', 'name', 'qty', 'quantity',
    'clans', 'players', 'equipment', 'toolset', 'armour', 'armor',
    'description', 'drink', 'effect', 'give', 'in circulation', 'last sold for', 'sanity', 'send', 'value', 'appetite', 'close', 'cancel', 'confirm', 'quantity']));

  const num = s => Number(String(s).replace(/[,\s]/g, ''));
  const isNum = s => /^[\d,]+(\.\d+)?$/.test(String(s).trim());

  // How many nav labels does this line contain? (the menu can arrive as one long line if its links are inline)
  function navCount(low) { let n = 0; for (const l of NAV) if (low.indexOf(l) >= 0) n++; return n; }
  const isNavBlob = s => s.length > 20 && navCount(s.toLowerCase()) >= 6;

  // Splits the whole-page lines into the sidebar block (profile) and the rest, using the nav labels as landmarks.
  function splitSidebar(lines) {
    const low = lines.map(s => s.toLowerCase());
    const iLevel = low.findIndex((s, i) => /^level:?\s*\d+/.test(s) || (/^level:?$/.test(s) && isNum(lines[i + 1] || '')));
    let iNote = low.indexOf('notifications');
    let iRoad = iNote >= 0 ? low.indexOf('roadmap', iNote) : -1;
    const blob = lines.findIndex(isNavBlob);                       // whole menu on a single line
    if (blob >= 0) iNote = iRoad = blob;
    if (iLevel < 0 && iNote < 0) return { side: [], main: lines.filter(s => !isNavBlob(s)) };
    const start = iLevel >= 0 ? Math.max(0, iLevel - 3) : iNote;
    let end;
    if (iRoad >= 0 && iRoad >= start) end = iRoad + 1;
    else {                                                          // no menu landmarks: stop right after the resource bars
      end = (iLevel >= 0 ? iLevel : iNote) + 1;
      for (let j = end; j < Math.min(lines.length, end + 20); j++) {
        if (/^courage/i.test(lines[j])) { end = /\d+\s*\/\s*\d+/.test(lines[j]) ? j + 1 : j + 2; break; }
      }
      end = Math.min(lines.length, end);
    }
    return { side: lines.slice(start, end), main: lines.slice(0, start).concat(lines.slice(end)).filter(s => !isNavBlob(s)) };
  }

  function parseProfile(lines) {
    const out = {};
    const iL = lines.findIndex((s, i) => /^level:?\s*\d+/i.test(s) || (/^level:?$/i.test(s) && isNum(lines[i + 1] || '')));
    if (iL >= 0) {
      const m = (lines[iL] + ' ' + (lines[iL + 1] || '')).match(/level:?\s*(\d+)/i);
      if (m) out.level = +m[1];
      for (let j = iL - 1; j >= Math.max(0, iL - 3); j--) {        // player name = nearest sensible line above "Level"
        if (/^[\p{L}\p{N}_ .'\-]{2,30}$/u.test(lines[j]) && !/^[\d:]+$/.test(lines[j]) && !/^level/i.test(lines[j])) { out.name = lines[j]; break; }
      }
      const nums = [];
      for (let j = iL + 1; j < lines.length && nums.length < 2; j++) {
        if (/^[\d,]+$/.test(lines[j])) nums.push(num(lines[j]));
        else if (/^(health|stamina|morale|courage)/i.test(lines[j])) break;
      }
      if (nums[0] != null) out.silver = nums[0];
      if (nums[1] != null) out.runes = nums[1];
    }
    const joined = lines.join(' ');
    ['health', 'stamina', 'morale', 'courage'].forEach(key => {
      const m = joined.match(new RegExp(key + '\\s*[:\\-]?\\s*([\\d,]+)\\s*/\\s*([\\d,]+)', 'i'));
      if (m) out[key] = { cur: num(m[1]), max: num(m[2]) };
    });
    return out;
  }

  // Sparring page: STRENGTH / DEFENSE / SPEED / AGILITY, each followed by its number.
  function parseStats(lines) {
    const keys = ['strength', 'defense', 'speed', 'agility'], out = {};
    lines.forEach((raw, i) => {
      const s = raw.trim().toLowerCase();
      let m;
      if ((m = s.match(/^(strength|defense|speed|agility)\W+([\d,]+)$/))) { out[m[1]] = num(m[2]); return; }
      if (keys.indexOf(s) >= 0 && out[s] == null) {
        for (let j = i + 1; j <= i + 3 && j < lines.length; j++) if (/^[\d,]+$/.test(lines[j].trim())) { out[s] = num(lines[j]); break; }
      }
    });
    return out;
  }

  // Activities overview: one card per skill → name, "Lv. N", "TOOL EQUIPPED" + tool, courage cost.
  function parseSkills(lines) {
    const out = []; let cur = null, expectTool = false, afterTool = false;
    for (const raw of lines) {
      const s = raw.trim(); if (!s) continue;
      const low = s.toLowerCase(); let m;
      if (SK.indexOf(low) >= 0) { cur = { name: s, level: null, tool: '', noTool: false, cost: null, recipes: null }; out.push(cur); expectTool = afterTool = false; continue; }
      if (!cur) continue;
      if ((m = s.match(/^(?:skill\s+)?lv\.?\s*(\d+)$/i))) { cur.level = +m[1]; afterTool = false; continue; }
      if (/^tool equipped$/i.test(s)) { expectTool = true; afterTool = false; continue; }
      if (/^no tool (needed|required)/i.test(s)) { cur.noTool = true; afterTool = false; continue; }
      if ((m = s.match(/^([\d,]+)\s+recipes?\s+available$/i))) { cur.recipes = num(m[1]); afterTool = false; continue; }
      if (expectTool && !/^[\d,]+$/.test(s)) { cur.tool = s; expectTool = false; afterTool = true; continue; }
      if (afterTool && /^[\d,]+$/.test(s)) { cur.cost = num(s); afterTool = false; continue; }
      afterTool = false;
    }
    const byName = new Map();
    out.filter(x => x.level != null).forEach(x => byName.set(x.name.toLowerCase(), x));
    return [...byName.values()];
  }

  // Crafting page: header "<Skill> / Skill / Lv. N", then per recipe: name, owned, cost, [Skill N], Craft.
  function parseRecipes(lines) {
    const L = lines.map(s => s.trim()).filter(Boolean);
    let skill = null, skillLevel = null;
    for (let i = 0; i < L.length - 1; i++) {
      const m1 = SK.indexOf(L[i].toLowerCase()) >= 0 && L[i + 1].match(/^skill(?:\s+lv\.?\s*(\d+))?$/i);
      if (m1) {
        skill = L[i];
        const m = m1[1] ? [0, m1[1]] : (L[i + 2] || '').match(/^lv\.?\s*(\d+)/i);
        if (m) skillLevel = +m[1];
        break;
      }
    }
    const recipes = [];
    for (let i = 0; i < L.length; i++) {
      if (L[i].toLowerCase() !== 'craft') continue;
      let k = i - 1, req = 0, m;
      if (L[k] && (m = L[k].match(/^skill\s+(\d+)$/i))) { req = +m[1]; k--; }
      if (k < 2 || !isNum(L[k]) || !isNum(L[k - 1])) continue;
      const name = L[k - 2];
      if (!name || isNum(name) || /^skill\s+\d+$/i.test(name) || STOP.has(name.toLowerCase())) continue;
      recipes.push({ name, owned: num(L[k - 1]), cost: num(L[k]), req, ci: i, ingredients: [] });
    }
    // Opened recipes list their ingredients as "Flax (152/1)" = (you have / one craft needs), between this Craft and the next recipe.
    const ING = /^(.+?)\s*\((\d[\d,]*)\s*\/\s*(\d[\d,]*)\)$/;
    recipes.forEach((r, n) => {
      const end = n + 1 < recipes.length ? recipes[n + 1].ci : L.length;
      for (let j = r.ci + 1; j < end; j++) { const m = L[j].match(ING); if (m) r.ingredients.push({ name: m[1].trim(), have: num(m[2]), need: num(m[3]) }); }
    });
    return { skill, skillLevel, recipes, hasMore: L.some(s => /^load more$/i.test(s)) };
  }

  // Inventory: counts duplicate rows ("Padded Headguard" ×5) and understands "Name x5", "5x Name", "Name (5)", "Name 5".
  function normalize(s) { return s.replace(/[^\p{L}\p{N}\s'’\-.×()]/gu, ' ').replace(/\s+/g, ' ').trim(); }
  function junkLine(s) {
    const low = s.toLowerCase();
    return !s || STOP.has(low) || /^[^a-z]{3,}$/.test(s) && /[A-Z]{2}/.test(s) ||            // ALL-CAPS labels (MAIN HAND, RING L…)
      /^\d+\s+(?!x\b|×)[A-Za-z]/i.test(s) ||                                           // "2 Defense from Sparring", "3 Armour" (stat lines)
       /^\d{1,2}:\d{2}(:\d{2})?$/.test(s) || /^lv\.?\s*\d+/i.test(s) || /^skill\s+\d+$/i.test(s) ||
      /\d+\s*(seconds?|minutes?|hours?|days?)\s+ago$/i.test(s) || /just now$/i.test(s) || /\b(health|morale|stamina|courage)\b.*\d+\s*[mhd]$/i.test(s) || /^\d+\s*[dhm]$/i.test(s) ||           // chat time stamps, "10d" age tags of the item pop-up
      /[.!?]$/.test(s) || s.split(/\s+/).length > 6 || s.length > 45 ||                                // sentences (chat, item descriptions) are never item names
      /\bavailable$/i.test(s) || /^level:?\s*\d+/i.test(s) || /^\d+\s*\/\s*\d+$/.test(s) || /^search\b/i.test(s) || /^(health|stamina|morale|courage)$/i.test(s);
  }
  function parseInventory(lines) {
    const map = new Map(); let last = null;
    const add = (n, q) => { if (!n) return; map.set(n, (map.get(n) || 0) + q); last = n; };
    for (const raw of lines) {
      let s = normalize(raw); if (!s || junkLine(s)) continue;
      if (/^\d+\.\d+$/.test(s)) continue;                                         // quality only
      if (/^(?:x|×)?\s*\d+\s*(?:x|×)?$/i.test(s)) {                               // quantity alone on its own line
        const q = parseInt(s.replace(/\D/g, ''), 10);
        if (last) map.set(last, Math.max(0, (map.get(last) || 1) - 1) + q);
        continue;
      }
      s = s.replace(/\s\d+\.\d+$/, '').trim();                                    // trailing quality like 8.47
      if (!s || junkLine(s)) continue;
      let m, name, qty = 1;
      if ((m = s.match(/^(.+?)(?:\s+x|\s*×)\s*(\d+)$/i))) { name = m[1]; qty = +m[2]; }
      else if ((m = s.match(/^(\d+)\s*(?:x|×)\s+(.+)$/i))) { name = m[2]; qty = +m[1]; }
      else if ((m = s.match(/^(.+?)\s*\((\d+)\)$/))) { name = m[1]; qty = +m[2]; }
      else if ((m = s.match(/^(.+?)\s+(\d+)$/))) { name = m[1]; qty = +m[2]; }
      else name = s;
      name = name.replace(/[()×]/g, '').replace(/\s+/g, ' ').trim();
      if (!name || junkLine(name)) continue;
      add(name, qty);
    }
    return [...map.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => a.name.localeCompare(b.name));
  }

  // Inventory page = EQUIPMENT (worn gear) + TOOLSET (tool tier per skill) + ITEMS (the bag).
  const SLOT_KEYS = { 'main hand': 'weapon', 'off-hand': 'offhand', 'offhand': 'offhand', 'helmet': 'helmet', 'body armor': 'chest', 'body armour': 'chest', 'arms': 'arms', 'boots': 'pants' };
  function parseEquipment(lines, statsOut) {
    const out = {};
    for (let i = 0; i < lines.length - 1; i++) {
      const k = SLOT_KEYS[normalize(lines[i]).toLowerCase()];
      if (!k || out[k]) continue;
      const nm = normalize(lines[i + 1]);
      if (!nm || isNum(nm) || /^(empty|none|nothing)$/i.test(nm) || SLOT_KEYS[nm.toLowerCase()]) continue;
      out[k] = nm;
      if (statsOut) {                                   // the numbers shown under the item (quality / stats)
        const st = [];
        for (let j = i + 2; j < lines.length && st.length < 4; j++) {
          const t = lines[j].trim();
          if (/^\d+(\.\d+)?$/.test(t)) st.push(t); else break;
        }
        if (st.length) statsOut[k] = st.join(' · ');
      }
    }
    return out;
  }
  const TOOLSET_SKILLS = ['forage', 'fishing', 'hunting', 'logging', 'mining', 'toolsmithing', 'cooking', 'smelting', 'armorcraft', 'weaponcraft', 'farming'];
  function parseToolset(lines) {
    const a = lines.findIndex(l => /^toolset$/i.test(l.trim()));
    if (a < 0) return {};
    let b = lines.findIndex((l, i) => i > a && /^items$/i.test(l.trim())); if (b < 0) b = lines.length;
    const seg = lines.slice(a + 1, b).map(l => l.trim()).filter(Boolean);
    const isLabel = l => TOOLSET_SKILLS.includes(l.toLowerCase());
    const isTier = l => /^[1-9]$/.test(l);
    const first = seg.find(l => isLabel(l) || isTier(l));
    const numberFirst = first ? isTier(first) : true;
    const out = {};
    seg.forEach((l, i) => {
      if (!isLabel(l)) return;
      const t = numberFirst ? seg[i - 1] : seg[i + 1];
      if (t && isTier(t)) out[l[0].toUpperCase() + l.slice(1).toLowerCase()] = +t;
    });
    return out;
  }
  function itemsSection(lines) {
    const i = lines.findIndex(l => /^items$/i.test(l.trim()));
    const rest = i >= 0 ? lines.slice(i + 1) : lines, c = rest.findIndex(l => /^chat$/i.test(l.trim()));
    return c >= 0 ? rest.slice(0, c) : rest;                          // whatever follows the "Chat" label is chat messages, not items
  }

  // Homestead page: "UPGRADES — 17 OF 17 BUILT", then per upgrade: name, (+25 Morale), and a Remove button when it is built.
  function parseHomestead(lines) {
    const L = lines.map(x => x.trim()).filter(Boolean);
    if (!L.some(x => /upgrades\W+\d+\s+of\s+\d+\s+built/i.test(x))) return [];
    const out = [];
    for (let i = 0; i < L.length; i++) {
      let m = L[i].match(/^(.+?)\s*\(\+\s*(\d+)\)$/), name, j = i + 1;
      if (m) name = m[1];
      else if (/^[A-Z]/.test(L[i]) && L[i + 1] && (m = L[i + 1].match(/^\(\+\s*(\d+)\)$/))) { name = L[i]; m = [0, 0, m[1]]; j = i + 2; }
      else continue;
      name = name.trim();
      out.push({ name, morale: +m[2], built: /^remove$/i.test(L[j] || '') || /^personal stash$/i.test(name) });
    }
    return out;
  }

  // An OPEN upgrade shows its requirements as "Adhesive" / "0 / 3" (name, then have / need). Returns [{name, ingredients}] for the open ones.
  function parseOpenUpgrades(lines) {
    const L = lines.map(x => x.trim()).filter(Boolean), reqs = [];
    for (let i = 1; i < L.length; i++) {
      const m = L[i].match(/^([\d,]+)\s*\/\s*([\d,]+)$/);
      if (m && /^\p{L}/u.test(L[i - 1]) && !/^(health|stamina|morale|courage)$/i.test(L[i - 1]) && !/\d\s*\/\s*\d/.test(L[i - 1])) reqs.push({ i, name: L[i - 1], have: num(m[1]), need: num(m[2]) });
    }
    const groups = [];
    reqs.forEach(r => { const g = groups[groups.length - 1]; if (g && r.i - g.last <= 2) { g.items.push(r); g.last = r.i; } else groups.push({ items: [r], last: r.i, first: r.i - 1 }); });
    return groups.map(g => {
      let name = '';
      for (let j = g.first - 1; j >= 0 && !name; j--) {
        let m = L[j].match(/^(.+?)\s*\(\+\s*\d+\)$/);
        if (m) name = m[1]; else if (/^\(\+\s*\d+\)$/.test(L[j]) && L[j - 1]) name = L[j - 1];
      }
      let lvl = null;
      for (let j = g.last + 1; j < Math.min(L.length, g.last + 4) && !lvl; j++) { const m = L[j].match(/^upgrade to level (\d+)$/i); if (m) lvl = m[1]; }
      if (!name) return null;
      return { kind: 'upgrade', skill: 'Homestead', name: name.trim() + (lvl ? ' Lv ' + lvl : ''), ingredients: g.items.map(r => ({ name: r.name, have: r.have, need: r.need })) };
    }).filter(Boolean);
  }

  // Works out what the page is and parses it. force: '' (auto) | 'inventory' | 'activities' | 'sparring' | 'recipes'.
  // Crafting page, next to the skill card: "Flint Paring Knife / TIER 1 / Skill cap 19" = the tool in use and the highest skill level it allows.
  function parseToolCap(lines) {
    for (let i = 2; i < lines.length; i++) {
      const m = /^skill cap\s*(\d+)/i.exec(lines[i]); if (!m) continue;
      const t = /^tier\s*(\d+)/i.exec(lines[i - 1]);
      if (t) return { tool: lines[i - 2], tier: Number(t[1]), cap: Number(m[1]) };
    }
    return null;
  }
  // Notifications page: "dd/mm/yyyy", "hh:mm:ss" (game clock = UTC), message lines, "View".
  function parseItemList(t) {
    const out = [];
    String(t || '').replace(/\.$/, '').split(/,\s*|\s+and\s+/).forEach(p => {
      const m = p.trim().match(/^(\d+)\s*[×x]\s*(.+)$/);
      if (m) out.push({ name: m[2].trim(), qty: Number(m[1]) });
    });
    return out;
  }
  function parseEvents(lines0) {
    // newer notices put it all on one line: "02/12/26 - 20:25The raid on …"; bring them to the usual date / time / message lines
    const lines = [];
    lines0.forEach(l => {
      const q = /^(\d{2})\/(\d{2})\/(\d{2}|\d{4})\s*[-–]\s*(\d{2}):(\d{2})(?::(\d{2}))?\s*(.*)$/.exec(l);
      if (!q) { lines.push(l); return; }
      lines.push(q[1] + '/' + q[2] + '/' + (q[3].length === 2 ? '20' + q[3] : q[3]), q[4] + ':' + q[5] + ':' + (q[6] || '00'));
      if (q[7]) lines.push(q[7]);
    });
    const out = [], seen = {};
    for (let i = 0; i + 2 < lines.length; i++) {
      const d = lines[i].match(/^(\d{2})\/(\d{2})\/(\d{4}|\d{2})$/), t = d && lines[i + 1].match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
      if (!t) continue;
      const msg = []; let j = i + 2;
      while (j < lines.length && lines[j] !== 'View' && !/^\d{2}\/\d{2}\/(\d{4}|\d{2})$/.test(lines[j]) && msg.length < 6) msg.push(lines[j++]);
      const m = msg.join(' ').replace(/\s+/g, ' ').trim(), at = new Date(Date.UTC(d[3].length === 2 ? 2000 + +d[3] : +d[3], +d[2] - 1, +d[1], +t[1], +t[2], +(t[3] || 0))).toISOString();
      let e = null, x;
      if ((x = m.match(/^You have returned from (.+?) with (?:Silver )?([\d,]+)(?:\s*,\s*|\s+and\s+)?(.*)$/))) e = { type: 'scout', what: x[1], silver: num(x[2]), items: parseItemList(x[3]) };
      else if ((x = m.match(/^The (.+?) fell\. Your share of the purse is (?:Silver )?([\d,]+)\.?$/))) e = { type: 'hunt_win', what: x[1], silver: num(x[2]), items: [] };
      else if ((x = m.match(/^The (.+?) fell\. You drew (.+?)\.?$/))) e = { type: 'hunt_win', what: x[1], silver: 0, items: [{ name: x[2].replace(/^\d+\s*[×x]\s*/, ''), qty: (x[2].match(/^(\d+)\s*[×x]/) || [0, 1])[1] * 1 }] };
      else if ((x = m.match(/^The (.+?) broke away and escaped/))) e = { type: 'hunt_escape', what: x[1], silver: 0, items: [] };
      else if ((x = m.match(/^The (.+?) beat the hunting party/))) e = { type: 'hunt_loss', what: x[1], silver: 0, items: [] };
      else if ((x = m.match(/^(\S+) sent you (\d+)x (.+?)\.?$/))) e = { type: 'transfer', what: x[3], silver: 0, from: x[1], items: [{ name: x[3], qty: Number(x[2]) }] };
      else if (/brought back/i.test(m) && /raid/i.test(m)) {   // "The raid on the Spoils Chest from X brought back 4,996 Silver, 18× Cloudsylt, …"
        const sp = /from (.+?) brought back (.+?)\.?$/i.exec(m), parts = sp ? sp[2].split(/,\s+/) : [], items = [];
        let silver = 0;
        parts.forEach(x => { const q = /^([\d,]+)\s*(?:×|x)?\s+(.+)$/.exec(x.trim()); if (!q) return; if (/^silver$/i.test(q[2])) silver = num(q[1]); else items.push({ name: q[2], qty: num(q[1]) }); });
        e = { type: 'raid', what: 'Raid spoils · ' + (sp ? sp[1] : '?'), silver, items };
      }
      else if (/raid/i.test(m)) e = { type: 'raid', what: m.slice(0, 160), silver: 0, items: [] };   // raid notices: format not known yet, stored as text
      if (!e) continue;
      e.at = at; const k = at + e.type + e.what + (e.from || '') + e.silver + JSON.stringify(e.items);
      if (!seen[k]) { seen[k] = 1; out.push(e); }
    }
    return out;
  }
  // Hunts page: "PAST HUNTS", then Boss / Victory|Defeat|Escape pairs; an open one is followed by PARTY n, SILVER PAID OUT n and name/reward pairs.
  function parseHunts(lines) {
    const iP = lines.findIndex(l => /^past hunts$/i.test(l));
    if (iP < 0) return null;
    const RES = { victory: 'Victory', defeat: 'Defeat', escape: 'Escape' }, isRes = l => RES[String(l || '').toLowerCase()];
    const list = [], open = [];
    let i = iP + 1;
    while (i + 1 < lines.length) {
      if (!isRes(lines[i + 1]) || isRes(lines[i])) { i++; continue; }
      const h = { boss: lines[i], result: RES[lines[i + 1].toLowerCase()] }; list.push(h); i += 2;
      if (/^party$/i.test(lines[i] || '') && isNum(lines[i + 1] || '')) {
        const party = num(lines[i + 1]); i += 2; let paid = 0;
        if (/^silver paid out$/i.test(lines[i] || '')) { paid = num(lines[i + 1]); i += 2; }
        const rw = [];
        while (i + 1 < lines.length && !isRes(lines[i + 1]) && !/^chat$/i.test(lines[i])) { rw.push([lines[i], lines[i + 1]]); i += 2; }
        const items = {};
        rw.forEach(r => { if (isNum(r[1])) return; const m = r[1].match(/^(\d+)\s*[×x]\s*(.+)$/), n = m ? m[2] : r[1]; items[n] = (items[n] || 0) + (m ? +m[1] : 1); });
        h.party = party; h.paid = paid; h.rows = rw.length;
        if (rw.length === party) open.push({ boss: h.boss, result: h.result, party, paid, items: Object.keys(items).map(n => ({ name: n, qty: items[n] })) });
      }
    }
    return { list: list.map(h => ({ boss: h.boss, result: h.result })), open };
  }
  // Activity Log: only rows that are EXPANDED show items (and "Courage spent"); collapsed rows are skipped so rates are not biased.
  const GATHER = { fished: 'Fishing', foraged: 'Forage', logged: 'Logging', hunted: 'Hunting', mined: 'Mining' };
  const MON = { JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5, JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11 };
  function parseActivityLog(lines, now) {
    if (!lines.some(l => /^activity log$/i.test(l))) return null;
    now = now || new Date();
    let day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const out = [], isT = l => /^\d{2}:\d{2}$/.test(l || '');
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], d = l.match(/^(\d{1,2}) ([A-Z]{3}) (\d{4})$/);
      if (/^today$/i.test(l)) day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      else if (/^yesterday$/i.test(l)) day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
      else if (d && d[2] in MON) day = Date.UTC(+d[3], MON[d[2]], +d[1]);
      if (!isT(l)) continue;
      const skill = GATHER[(lines[i + 1] || '').toLowerCase()], sum = lines[i + 2] || '';
      if (!skill) continue;
      let j = i + 3; const items = []; let courage = null;
      const nothing = /^nothing found$/i.test(sum);
      while (j + 1 < lines.length && !isT(lines[j]) && !/^courage spent$/i.test(lines[j]) && !(/^\d{1,2} [A-Z]{3} \d{4}$/.test(lines[j]))) { if (isNum(lines[j + 1])) items.push({ name: lines[j], qty: num(lines[j + 1]) }); else break; j += 2; }
      if (/^courage spent$/i.test(lines[j] || '') && isNum(lines[j + 1] || '')) courage = num(lines[j + 1]);
      const m = sum.match(/^(\d+) items?$/i), total = items.reduce((a, x) => a + x.qty, 0);
      if (courage == null) continue;                                   // collapsed row: no courage, no list
      if (!nothing && !(m && +m[1] === total)) continue;               // the list does not add up: skip
      const hm = l.split(':'), at = new Date(day + (+hm[0]) * 3600000 + (+hm[1]) * 60000).toISOString();
      out.push({ at, skill, courage, items });
    }
    return out;
  }
  // Activity Log, scouting rows: "17:42 / Returned from scouting Strandvik / 2 Rewards / Silver / 193 / Brisling / 2". Only rows that are open and whose list adds up are read.
  // Times are minute-level (the Notifications page has seconds); the receiver skips a trip it already has within 3 minutes.
  function parseActivityScouts(lines, now) {
    if (!lines.some(l => /^activity log$/i.test(l))) return null;
    now = now || new Date();
    let day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const out = [], isT = l => /^\d{2}:\d{2}$/.test(l || ''), isDay = l => /^\d{1,2} [A-Z]{3} \d{4}$/.test(l || '');
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], d = l.match(/^(\d{1,2}) ([A-Z]{3}) (\d{4})$/);
      if (/^today$/i.test(l)) day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      else if (/^yesterday$/i.test(l)) day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
      else if (d && d[2] in MON) day = Date.UTC(+d[3], MON[d[2]], +d[1]);
      if (!isT(l)) continue;
      const pl = (lines[i + 1] || '').match(/^Returned from scouting (.+)$/i), sum = (lines[i + 2] || '').match(/^(\d+) rewards?$/i);
      if (!pl || !sum) continue;
      let j = i + 3, silver = 0; const items = []; let rows = 0;
      while (j + 1 < lines.length && !isT(lines[j]) && !isDay(lines[j]) && isNum(String(lines[j + 1]).replace(/^\+/, ''))) {
        const q = num(String(lines[j + 1]).replace(/^\+/, ''));
        if (/^silver$/i.test(lines[j])) silver = q; else items.push({ name: lines[j], qty: q });
        rows++; j += 2;
      }
      if (rows !== +sum[1] || !rows) continue;                         // collapsed or partial row: skip
      const hm = l.split(':');
      out.push({ type: 'scout', what: pl[1].trim(), silver, items, approx: true, at: new Date(day + (+hm[0]) * 3600000 + (+hm[1]) * 60000).toISOString() });
    }
    return out;
  }
  // Activity Log, sparring rows: "03:15 / Sparred against Unseasoned Thrall / 41 Sessions", and when EXPANDED one block per stat: "Agility / 41 sessions / +191.50".
  function parseSparringLog(lines, now) {
    if (!lines.some(l => /^activity log$/i.test(l))) return null;
    now = now || new Date();
    let day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const out = [], isT = l => /^\d{2}:\d{2}$/.test(l || ''), STAT = /^(strength|defense|speed|agility)$/i;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i], d = l.match(/^(\d{1,2}) ([A-Z]{3}) (\d{4})$/);
      if (/^today$/i.test(l)) day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      else if (/^yesterday$/i.test(l)) day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 1);
      else if (d && d[2] in MON) day = Date.UTC(+d[3], MON[d[2]], +d[1]);
      if (!isT(l)) continue;
      const m = /^sparred against (.+)$/i.exec(lines[i + 1] || ''); if (!m) continue;
      let j = i + 2, total = null;
      const t = /^(\d+) sessions?$/i.exec(lines[j] || ''); if (t) { total = +t[1]; j++; }
      const gains = [];
      while (j + 2 < lines.length && STAT.test(lines[j]) && /^(\d+) sessions?$/i.test(lines[j + 1]) && /^[+-]?[\d.,]+$/.test(lines[j + 2])) {
        gains.push({ stat: lines[j][0].toUpperCase() + lines[j].slice(1).toLowerCase(), sessions: +/^(\d+)/.exec(lines[j + 1])[1], gain: Number(lines[j + 2].replace(/[+,]/g, '')) });
        j += 3;
      }
      if (!gains.length) continue;                                   // collapsed row: nothing to read
      const hm = l.split(':');
      out.push({ at: new Date(day + (+hm[0]) * 3600000 + (+hm[1]) * 60000).toISOString(), opponent: m[1].trim(), sessions: total != null ? total : gains.reduce((a, g) => a + g.sessions, 0), gains });
    }
    return out;
  }
  // Clan → Raids tab: "RAID LOCATIONS", then per location: name, duration ("30 minutes"), description.
  function parseRaidLocations(lines) {
    const a = lines.findIndex(l => /^raid locations$/i.test(l.trim()));
    if (a < 0) return null;
    const out = [];
    for (let i = a + 1; i + 2 < lines.length; i++) {
      const d = /^(\d+)\s*(minutes?|mins?|hours?|hrs?|h)$/i.exec(lines[i + 1] || '');
      if (!d || /^chat$/i.test(lines[i])) continue;
      out.push({ name: lines[i], minutes: +d[1] * (/^h/i.test(d[2]) ? 60 : 1), description: lines[i + 2] });
      i += 2;
    }
    return out.length ? out : null;
  }
  // Clan → Raids tab while a raid is on: "<Location> / 1:27:15 / PREPARING", "Favor Earned in 33 Attacks", then the nodes (name, rewards, and "Attack 0/3" when it can be attacked), then "FEED".
  function parseRaid(lines) {
    const L = lines.map(x => x.trim()).filter(Boolean);
    const iF = L.findIndex(l => /^feed$/i.test(l));
    let iS = L.findIndex((l, i) => i < iF && /^\d+:\d{2}(:\d{2})?$/.test(L[i - 1] || '') && /^[A-Za-z ]{4,20}$/.test(l) && l === l.toUpperCase());
    const iL = L.findIndex(l => /^last raid$/i.test(l));    // after the raid: "LAST RAID / Location / Victory / MEDIUM / Favor Earned / nodes … FEED" and no timer
    if (iF < 0 || (iS < 2 && !(iL >= 0 && iL + 3 < iF))) return null;
    const out = iS >= 2 ? { location: L[iS - 2], status: L[iS], timeLeft: L[iS - 1], favorAttacks: null, nodes: [], feed: [] }
      : { location: L[iL + 1], status: L[iL + 3], outcome: L[iL + 2], finished: true, timeLeft: '', favorAttacks: null, nodes: [], feed: [] };
    if (iS < 2) iS = iL + 3;
    let i = iS + 1;
    const fa = /^favor earned(?: in (\d+) attacks?)?$/i.exec(L[i] || ''); if (fa) { if (fa[1]) out.favorAttacks = +fa[1]; i++; }
    const FR = /^(\d+)\s*\/\s*(\d+)$/;
    while (i + 1 < iF) {
      const node = { name: L[i], rewards: L[i + 1].split(/\s*,\s*/).filter(Boolean), attacks: null, state: '' };
      i += 2;
      // a node shows "Attack 2/5" (defenders left), "Pillage 32/50" (looting), "Pillaged", or nothing at all (still locked)
      if (/^attack$/i.test(L[i] || '') && FR.test(L[i + 1] || '')) { const m = FR.exec(L[i + 1]); node.attacks = { done: +m[1], need: +m[2] }; node.state = 'Attack ' + m[1] + '/' + m[2]; i += 2; }
      else if (/^pillage$/i.test(L[i] || '') && FR.test(L[i + 1] || '')) { node.state = 'Pillage ' + L[i + 1].replace(/\s+/g, ''); i += 2; }
      else if (/^pillaged$/i.test(L[i] || '')) { node.state = 'Pillaged'; i++; }
      else if (FR.test(L[i] || '')) { node.state = L[i].replace(/\s+/g, ''); i++; }
      out.nodes.push(node);
    }
    if (out.nodes.length) out.nodes[out.nodes.length - 1].champion = true;
    for (let j = iF + 1; j + 1 < L.length; j++) {
      if (/^chat$/i.test(L[j])) break;
      const age = /^(\d+)\s*([smhd])$/i.exec(L[j + 1] || '');
      if (!age) continue;
      const mult = { s: 1 / 60, m: 1, h: 60, d: 1440 }[age[2].toLowerCase()];
      out.feed.push({ text: L[j], minutesAgo: Math.round(+age[1] * mult) });
      j++;
    }
    const en = parseRaidEnemies(L, iF);
    if (en.length) out.enemies = en;
    if (en.pillage) out.pillage = en.pillage;
    if (en.defenders) out.defenders = en.defenders;
    const c = out.feed.filter(x => /called the raid/i.test(x.text)).pop();
    if (c) { out.calledBy = c.text.replace(/\s+called the raid.*$/i, ''); out.calledMinutesAgo = c.minutesAgo; }
    return out.nodes.length ? out : null;
  }
  // Opened node under the feed ("Load more" then node name, rewards, Defenders 0 / 3, "Farmhand 1 / 466 / 466 / Attack / 25" …): the defenders' health and attack, which are fixed numbers worth knowing.
  function parseRaidEnemies(L, from) {
    const out = [], lm = L.findIndex((l, i) => i > from && /^load more$/i.test(l));
    if (lm < 0 || !L[lm + 1]) return out;
    const node = L[lm + 1], HP = /^([\d,]+)\s*\/\s*([\d,]+)$/;
    let champ = false;
    for (let i = lm + 2; i < L.length; i++) {
      if (/^(chat|pillaged?)$/i.test(L[i])) { const pm = /^pillaged?$/i.test(L[i]) ? HP.exec(L[i + 1] || '') : null; if (pm) out.pillage = { node, done: num(pm[1]), need: num(pm[2]) }; break; }
      if (/^(defenders|champion)$/i.test(L[i])) { champ = /^champion$/i.test(L[i]); const dm = HP.exec(L[i + 1] || ''); if (dm) { out.defenders = { node, done: num(dm[1]), need: num(dm[2]) }; i++; } continue; }
      const m = HP.exec(L[i + 1] || '');
      if (m && !HP.test(L[i]) && !/^attack$/i.test(L[i])) {
        const atk = /^attack$/i.test(L[i + 2] || '') && /^[\d,]+$/.test(L[i + 3] || '') ? num(L[i + 3]) : null;
        out.push({ node, name: L[i], hp: num(m[2]), attack: atk, champion: champ });
      }
    }
    return out;
  }
  // Clan → Raids → RECENT RAIDS: per finished raid "Location / 02/12/26 / Victory / DURATION 13:52 / FAVOR 150 / CHAMPION SLAIN BY x / SPOILS … / Attacks Assists Courage" then one row per clan member (name + 3 numbers).
  function parseRecentRaids(lines) {
    const L = lines.map(x => x.trim()).filter(Boolean), D = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/, a = L.findIndex(l => /^recent raids$/i.test(l));
    if (a < 0) return null;
    const out = [], p2 = n => ('0' + n).slice(-2);
    for (let i = a + 1; i < L.length; i++) {
      if (/^chat$/i.test(L[i])) break;
      const m = D.exec(L[i + 1] || '');
      if (!m || D.test(L[i])) continue;
      const r = { location: L[i], date: '20' + m[3] + '-' + p2(m[2]) + '-' + p2(m[1]), outcome: L[i + 2] || '', players: [] };
      let j = i + 3;
      for (; j < L.length; j++) {
        const t = L[j];
        if (/^chat$/i.test(t)) break;
        if (/^duration$/i.test(t)) { r.duration = L[++j]; continue; }
        if (/^favor$/i.test(t)) { r.favor = num(L[++j]); continue; }
        if (/^champion slain by$/i.test(t)) { r.champion = L[++j]; continue; }
        if (/^spoils$/i.test(t)) { const sp = []; while (j + 1 < L.length && !/^attacks$/i.test(L[j + 1]) && !/^chat$/i.test(L[j + 1]) && !D.test(L[j + 2] || '')) sp.push(L[++j]); const it = []; for (let k = 0; k < sp.length; k++) { const one = /^(.+?)\s*[×x]\s*([\d,]+)$/.exec(sp[k]), two = /^[×x]?\s*([\d,]+)$/.exec(sp[k + 1] || ''); if (one && !/^[\d,]+$/.test(one[1])) it.push(/^silver$/i.test(one[1].trim()) ? one[2] + ' Silver' : one[2] + '× ' + one[1].trim()); else if (two && !/^[×x]?\s*[\d,]+$/.test(sp[k])) { it.push(/^silver$/i.test(sp[k]) ? two[1] + ' Silver' : two[1] + '× ' + sp[k]); k++; } } r.spoils = it.length ? it.join(', ') : sp.join(' '); continue; }
        if (/^attacks$/i.test(t) && /^assists$/i.test(L[j + 1] || '') && /^courage$/i.test(L[j + 2] || '')) {
          j += 3;
          while (j + 3 < L.length + 0 && !isNum(L[j]) && isNum(L[j + 1]) && isNum(L[j + 2]) && isNum(L[j + 3])) { r.players.push({ name: L[j], attacks: num(L[j + 1]), assists: num(L[j + 2]), courage: num(L[j + 3]) }); j += 4; }
          j--; break;
        }
        if (D.test(L[j + 1] || '') && !D.test(t)) { j--; break; }   // next raid starts here
      }
      out.push(r); i = j;
    }
    return out.length ? out : null;
  }
  // Market (Buy tab): "Name qty price View" for stackable items; equipment is "Name stat stat price Buy Sold by X" (stats ignored, seller never kept).
  function parseMarket(lines) {
    const i0 = lines.findIndex(l => /^player listings$/i.test(l));
    if (i0 < 0) return null;
    const out = [];
    for (let i = i0 + 1; i < lines.length; i++) {
      if (lines[i] === 'View' && i >= 3 && isNum(lines[i - 1]) && isNum(lines[i - 2]) && !isNum(lines[i - 3])) out.push({ name: lines[i - 3], qty: num(lines[i - 2]), price: num(lines[i - 1]) });
      else if (lines[i] === 'Buy') {
        if (/^sold by/i.test(lines[i + 1] || '') && isNum(lines[i - 1]) && !isNum(lines[i - 4] || '1') ) out.push({ name: lines[i - 4], qty: 1, price: num(lines[i - 1]) });
        else if (/^sold by/i.test(lines[i + 2] || '') && isNum(lines[i - 1]) && !isNum(lines[i - 2])) out.push({ name: lines[i - 2], qty: 1, price: num(lines[i - 1]) });
      }
    }
    return out;
  }
  // Player Profile page: BLESSINGS (bonuses from clan perks, gear, etc.) and accessories (worn items that show an effect instead of numbers).
  const NUMLINE = /^\d+(\.\d+)?$/, VALLINE = /^[+-]?[\d.,]+%?$/;
  function parseBlessings(lines) {
    const a = lines.findIndex(l => /^blessings$/i.test(l.trim()));
    if (a < 0) return null;
    let b = lines.findIndex((l, i) => i > a && /^recent activity$/i.test(l.trim())); if (b < 0) b = lines.length;
    const seg = lines.slice(a + 1, b).map(l => l.trim()).filter(Boolean), out = [];
    let group = '';
    for (let i = 0; i < seg.length; i++) {
      const next = seg[i + 1];
      if (/^(sparring|combat|bars)$/i.test(seg[i]) && !(next && VALLINE.test(next))) { group = seg[i][0].toUpperCase() + seg[i].slice(1).toLowerCase(); continue; }
      if (group && next && VALLINE.test(next)) { out.push({ group, name: seg[i].replace(/ sparring gains$/i, ' gains'), value: next }); i++; }
    }
    return out.length >= 5 ? out : null;
  }
  function parseAccessories(lines) {
    const a = lines.findIndex(l => /^equipment$/i.test(l.trim()));
    if (a < 0) return [];
    let b = lines.findIndex((l, i) => i > a && /^personal stats$/i.test(l.trim())); if (b < 0) b = Math.min(lines.length, a + 40);
    const seg = lines.slice(a + 1, b).map(l => l.trim()).filter(Boolean), out = [];
    for (let i = 0; i < seg.length; i++) {
      if (NUMLINE.test(seg[i])) continue;                                   // stat numbers of normal gear
      if (i + 1 < seg.length && NUMLINE.test(seg[i + 1])) continue;         // a normal item: name followed by its numbers
      const eff = seg[i + 1];
      if (eff && !NUMLINE.test(eff)) { out.push({ name: seg[i], effect: eff }); i++; }
    }
    return out;
  }

  function analyze(allLines, path, force) {
    const { side, main } = splitSidebar(allLines);
    const res = { profile: parseProfile(side.length ? side : allLines.slice(0, 40)), kinds: [], warnings: [],
      skills: null, stats: null, recipes: null, items: null, hasMore: false };
    const auto = !force;
    const st = parseStats(main);
    if ((auto || force === 'sparring') && Object.keys(st).length === 4) { res.stats = st; res.kinds.push('Sparring stats'); }
    else if (force === 'sparring') res.warnings.push('Could not find Strength / Defense / Speed / Agility on this page.');
    const rec = parseRecipes(main);
    if ((auto || force === 'recipes') && rec.recipes.length) {
      res.recipes = rec; res.kinds.push('Recipes' + (rec.skill ? ' · ' + rec.skill : ''));
      res.hasMore = rec.hasMore;
      if (rec.recipes.length && !rec.recipes.some(r => r.ingredients.length)) res.warnings.push('No recipe is open, so no ingredients were read. Click one recipe open in the game yourself and scan again — each scan adds the ingredients of the recipe(s) that are open.');
      if (!rec.skill) res.warnings.push('Recipes found, but not which skill they belong to (the page header is missing). They will be ignored.');
    } else if (force === 'recipes') res.warnings.push('No "name · owned · cost · Craft" rows found on this page.');
    const tcap = parseToolCap(main);
    if (tcap && rec.skill) { res.toolCap = Object.assign({ skill: rec.skill }, tcap); res.kinds.push('Tool cap · ' + rec.skill); }
    const sk = parseSkills(main);
    if ((auto && sk.length >= 3 && !rec.recipes.length) || force === 'activities') {
      if (sk.length) { res.skills = sk; res.kinds.push('Activities · ' + sk.length + ' skills'); }
      else res.warnings.push('No skill cards found on this page.');
    }
    const wants = [];
    const openRecipes = rec.recipes.filter(r => r.ingredients.length);
    if (openRecipes.length && openRecipes.length <= 3 && rec.skill) openRecipes.forEach(r => wants.push({ kind: 'recipe', skill: rec.skill, name: r.name, ingredients: r.ingredients }));
    if (!rec.recipes.length) parseOpenUpgrades(main).forEach(u => wants.push(u));
    if (wants.length) res.wants = wants;
    const hs = parseHomestead(main);
    if (hs.length >= 5) { res.homestead = hs; res.kinds.push('Homestead · ' + hs.filter(u => u.built).length + ' of ' + hs.length + ' built'); }
    if (/^notifications$/i.test(main[0] || '') || /notification/i.test(path)) {
      const ev = parseEvents(main);
      if (ev.length) { res.events = ev; res.kinds.push('Notifications · ' + ev.length + ' events'); }
    }
    const cli = main.findIndex(l => /^clan log$/i.test(l.trim()));   // My Clan page: only the raid lines of the Clan Log are kept (spoils)
    if (cli >= 0) {
      const cr = parseEvents(main.slice(cli + 1)).filter(e => e.type === 'raid');
      if (cr.length) { res.events = (res.events || []).concat(cr); res.kinds.push('Clan log · ' + cr.length + ' raid lines'); }
    }
    const gl = parseActivityLog(main);
    if (gl) { if (gl.length) { res.gather = gl; res.kinds.push('Activity Log · ' + gl.length + ' gathering rows with items'); } else res.warnings.push('Activity Log found, but no gathering row is expanded. Click the ▾ on some Fished / Foraged / Logged / Hunted rows (the game only shows items on open rows), then scan again.'); }
    const asc = parseActivityScouts(main);
    if (asc && asc.length) { res.events = (res.events || []).concat(asc); res.kinds.push('Activity Log · ' + asc.length + ' scouting trips'); }
    const sp = parseSparringLog(main);
    if (sp && sp.length) { res.sparring = sp; res.kinds.push('Sparring log · ' + sp.length + ' rows'); }
    const rl = parseRaidLocations(main);
    if (rl) { res.raidLocations = rl; res.kinds.push('Raid locations · ' + rl.length); }
    const rd = parseRaid(main);
    if (rd) { res.raid = rd; res.kinds.push('Raid · ' + rd.location + ' · ' + rd.status + ' · ' + rd.nodes.length + ' nodes'); }
    const rr = parseRecentRaids(main);
    if (rr && res.raid && res.raid.finished && rr[0].location === res.raid.location) {   // the key of that raid, so its timeline can be stored under it
      res.raid.key = ['raid', rr[0].date, rr[0].location, rr[0].duration || '', rr[0].champion || ''].join('|');
      res.raid.outcome = rr[0].outcome || res.raid.outcome;
    }
    if (res.raid && res.raid.finished && main.some(l => /^load more$/i.test(l.trim()))) res.warnings.push('The raid feed has a “Load more” button. Click it (in the game) until the feed is complete (down to “called the raid”), then scan again — the whole timeline of the raid is stored.');
    if (rr) { res.recentRaids = rr; res.kinds.push('Recent raids · ' + rr.length + ' (' + rr.reduce((n, x) => n + x.players.length, 0) + ' player rows)'); }
    const mk = parseMarket(main);
    if (mk && mk.length) { res.market = mk; res.kinds.push('Market · ' + mk.length + ' listings'); }
    const hu = parseHunts(main);
    if (hu && hu.list.length) { res.hunts = hu; res.kinds.push('Hunts · ' + hu.list.length + ' past, ' + hu.open.length + ' with loot'); }
    const bl = parseBlessings(main);
    if (bl) {
      res.blessings = bl; res.kinds.push('Blessings · ' + bl.length);
      const acc = parseAccessories(main);
      if (acc.length) { res.accessories = acc; res.kinds.push('Accessories · ' + acc.length); }
    }
    const slotHits = main.filter(l => SLOT_KEYS[normalize(l).toLowerCase()]).length;
    if (slotHits >= 3) {
      const eqSt = {}, eqp = parseEquipment(main, eqSt);
      if (Object.keys(eqSt).length) res.equipmentStats = eqSt;
      if (Object.keys(eqp).length) { res.equipment = eqp; res.kinds.push('Equipment · ' + Object.keys(eqp).length + ' slots'); }
      const tt = parseToolset(main);
      if (Object.keys(tt).length) { res.toolTiers = tt; res.kinds.push('Tool tiers · ' + Object.keys(tt).length); }
    }
    const invWanted = force === 'inventory' || (auto && /inventory/i.test(path) && !res.stats && !res.recipes && !res.skills);
    if (invWanted) {
      const items = parseInventory(itemsSection(main));
      if (items.length) { res.items = items; res.kinds.push('Inventory · ' + items.length + ' items'); }
      else res.warnings.push('No inventory items found. Use “Copy raw text” and send it to whoever maintains the script.');
    }
    if (!res.kinds.length && !res.warnings.length) res.warnings.push('Page type not recognised — only the sidebar profile will be sent. Use “Page type” below to force one, or “Copy raw text” and send it to whoever maintains the script.');
    if (res.hasMore) res.warnings.push('This list has a “Load more” button. Click it (in the game) until everything is shown, then scan again.');
    return res;
  }

  // Reads the receiver's "last import" record and turns it into a message. nonce === null means plain connection test.
  function interpretCheck(resText, status, nonce) {
    let j = null; try { j = JSON.parse(resText); } catch (e) {}
    if (!j) return { ok: false, msg: 'Could not read the receiver (HTTP ' + status + '). Open the /exec URL in a browser: it must show {"ok":true,...}.' };
    if (!j.ok) return { ok: false, msg: 'Receiver says: ' + j.error + '. Check the secret in ⚙ and SECRET in the Apps Script (they must be identical).' };
    if (!('last' in j)) return { ok: false, msg: 'Your Apps Script is the OLD version. In Apps Script: Deploy → Manage deployments → ✏ Edit → Version: New version → Deploy.' };
    if (j.version != null && j.version < 3) return { ok: false, msg: 'Your Apps Script is version ' + j.version + '. Paste the new apps_script_Code.gs, then Deploy → Manage deployments → ✏ → New version → Deploy.' };
    if (nonce === null) return { ok: true, msg: 'Connected ✔ secret OK.' + (j.last ? ' Last import: ' + j.last.player + ' · ' + j.last.time : ' No import yet.') };
    const L = j.last;
    if (!L || L.nonce !== nonce) return { ok: false, retry: true, msg: 'The sheet did NOT receive this upload (or it is still saving, or a newer upload replaced it — look at the sheet first). Is the Apps Script inside THIS spreadsheet and deployed with access "Anyone"? Look at Apps Script → Executions.' };
    if (!L.result || !L.result.ok) return { ok: false, msg: 'Receiver error: ' + (L.result && L.result.error) + (L.result && L.result.summary ? ' (saved: ' + L.result.summary + ')' : '') };
    return { ok: true, msg: 'Saved ✔ ' + (L.result.summary || '') };
  }

  function buildPayload(res, player) {
    const p = { player, capturedAt: new Date().toISOString(), page: res.kinds.join(' + ') };
    const pr = res.profile || {};
    if (pr.level != null) p.profile = { level: pr.level };   // silver / health / stamina… change every second — only the level is kept
    if (res.skills) p.skills = res.skills.map(s => ({ name: s.name, level: s.level, tool: s.tool, noTool: s.noTool, cost: s.cost }));
    if (res.stats) p.stats = res.stats;
    if (res.recipes && res.recipes.skill) p.recipes = res.recipes.recipes.map(r => ({ skill: res.recipes.skill, name: r.name, owned: r.owned, cost: r.cost, req: r.req, ingredients: (r.ingredients || []).map(i => ({ name: i.name, qty: i.need })) }));
    if (res.homestead) p.homestead = res.homestead.map(u => ({ name: u.name, built: u.built }));
    if (res.equipment) p.equipment = res.equipment;
    if (res.equipmentStats) p.equipmentStats = res.equipmentStats;
    if (res.toolTiers) p.toolTiers = res.toolTiers;
    if (res.toolCap) p.toolCap = res.toolCap;
    if (res.items) p.items = res.items;
    if (res.events) p.events = res.events;
    if (res.hunts) p.hunts = res.hunts;
    if (res.gather) p.gather = res.gather;
    if (res.market) p.market = res.market;
    if (res.blessings) p.blessings = res.blessings;
    if (res.accessories) p.accessories = res.accessories;
    if (res.sparring) p.sparring = res.sparring;
    if (res.raidLocations) p.raidLocations = res.raidLocations;
    if (res.raid) p.raid = res.raid;
    if (res.recentRaids) p.recentRaids = res.recentRaids;
    return p;
  }
  // </parser>

  // ---------------------------------------------------------------- UI
  const S = {
    btn: 'font:12px Arial;padding:4px 8px;margin:2px;border:1px solid #4a5568;border-radius:4px;background:#2d3748;color:#fff;cursor:pointer',
    main: 'font:12px Arial;padding:5px 10px;margin:2px;border:1px solid #dd6b20;border-radius:4px;background:#c05621;color:#fff;cursor:pointer;font-weight:bold',
    box: 'position:fixed;z-index:2147483647;font:12px Arial;color:#fff;background:#1a202c;border:1px solid #4a5568;border-radius:6px;padding:6px;',
  };
  function h(tag, style, text, kids) {
    const e = document.createElement(tag); if (style) e.style.cssText = style; if (text != null) e.textContent = text;
    (kids || []).forEach(k => e.appendChild(k)); return e;
  }
  function toast(msg, ms) {
    const t = h('div', S.box + 'bottom:60px;left:12px;max-width:380px;', msg); t.id = 'rr-toast';
    document.body.appendChild(t); setTimeout(() => t.remove(), ms || 9000);
  }

  function settings() {
    const url = prompt('Your Google Apps Script Web App URL (ends with /exec):', get(K.url));
    if (url === null) return; set(K.url, url.trim());
    const tok = prompt('Shared secret (same value as SECRET in the Apps Script):', get(K.token)); if (tok !== null) set(K.token, tok.trim());
    const pl = prompt('Your player name as in the sheet (optional — the script reads it from the game sidebar; used only if it cannot):', get(K.player)); if (pl !== null) set(K.player, pl.trim());
    toast('Saved.');
  }

  function readPage() {
    const panel = document.getElementById('rr-panel'), modal = document.getElementById('rr-modal');
    const old = [panel, modal].map(e => e && e.style.display);
    [panel, modal].forEach(e => { if (e) e.style.display = 'none'; });
    let text = '';
    try { text = document.body.innerText; }
    finally { [panel, modal].forEach((e, i) => { if (e) e.style.display = old[i]; }); }
    // collapse spaces and drop leading icon / icon-font glyphs ("🔥 3" → "3") so numbers and labels stay readable
    const lines = text.split('\n').map(s => s.replace(/\s+/g, ' ').trim().replace(/^[^\p{L}\p{N}]+/u, '')).filter(Boolean);
    return lines;
  }
  function checkUrl() { const u = get(K.url); return u + (u.indexOf('?') > -1 ? '&' : '?') + 'check=1&token=' + encodeURIComponent(get(K.token)); }
  let inflight = false;
  function check(nonce, onDone, quiet, tries) {
    tries = tries || 0;
    GM_xmlhttpRequest({
      method: 'GET', url: checkUrl(), timeout: 30000,
      onload: r => {
        const x = interpretCheck(r.responseText, r.status, nonce);
        if (x.retry && tries < 4) { setTimeout(() => check(nonce, onDone, quiet, tries + 1), 5000); return; }   // the receiver may still be busy saving
        inflight = false; toast(x.msg, quiet ? 4000 : 14000); if (x.ok && onDone) onDone();
      },
      onerror: () => { inflight = false; toast('Could not reach the sheet URL.'); }, ontimeout: () => { inflight = false; toast('Sheet timed out.'); },
    });
  }
  function testConnection() { if (!get(K.url)) { toast('Set the Sheet URL first (⚙).'); return; } check(null); }
  function send(payload, onDone, quiet) {
    if (!get(K.url)) { toast('Set the Sheet URL first (⚙).'); return; }
    payload.token = get(K.token);
    payload.nonce = Math.random().toString(36).slice(2) + Date.now().toString(36);
    inflight = true;
    GM_xmlhttpRequest({
      method: 'POST', url: get(K.url), headers: { 'Content-Type': 'text/plain;charset=utf-8' }, data: JSON.stringify(payload), timeout: 60000,
      // Whatever the POST answers (often a confusing 405 after Google's redirect), ask the receiver what really happened.
      onload: () => check(payload.nonce, onDone, quiet),
      onerror: () => { inflight = false; toast('Could not reach the sheet URL.'); },
      // A slow save keeps running on Google's side: ask the receiver (by nonce) instead of reporting a failure.
      ontimeout: () => check(payload.nonce, onDone, quiet),
    });
  }

  function fmtN(n) { return n == null ? '?' : Number(n).toLocaleString('en-US'); }
  function previewText(res) {
    const out = [], pr = res.profile || {};
    out.push('PROFILE  ' + (pr.level != null ? 'Lv ' + pr.level : '— not found —'));
    if (res.skills) { out.push('', 'SKILLS'); res.skills.forEach(s => out.push((s.name + '            ').slice(0, 15) + ('Lv ' + s.level + '   ').slice(0, 7) + (s.tool || (s.noTool ? '(no tool needed)' : '—')) + (s.cost != null ? '  · cost ' + s.cost : ''))); }
    if (res.stats) { out.push('', 'COMBAT STATS'); Object.keys(res.stats).forEach(k => out.push((k + '          ').slice(0, 11) + fmtN(res.stats[k]))); }
    if (res.recipes) { out.push('', 'RECIPES · ' + (res.recipes.skill || '?') + ' (' + res.recipes.recipes.length + ')  name · owned · cost · req'); res.recipes.recipes.slice(0, 120).forEach(r => out.push(r.name + ' · ' + r.owned + ' · ' + r.cost + (r.req ? ' · Skill ' + r.req : '') + (r.ingredients && r.ingredients.length ? '  ← ' + r.ingredients.map(i => i.need + ' ' + i.name).join(', ') : ''))); }
    if (res.wants) { out.push('', 'OPEN — can be added to Needs'); res.wants.forEach(w => out.push(w.name + ': ' + w.ingredients.map(i => i.name + ' ' + i.have + '/' + i.need).join(', '))); }
    if (res.toolCap) out.push('', 'TOOL CAP  ' + res.toolCap.skill + ': ' + res.toolCap.tool + ' (T' + res.toolCap.tier + ') — skill level up to ' + res.toolCap.cap);
    if (res.homestead) { out.push('', 'HOMESTEAD'); res.homestead.forEach(u => out.push((u.built ? '✔ ' : '✗ ') + u.name + '  (+' + u.morale + ')')); }
    if (res.equipment) { out.push('', 'EQUIPMENT'); Object.keys(res.equipment).forEach(k => out.push((k + '        ').slice(0, 9) + res.equipment[k] + (res.equipmentStats && res.equipmentStats[k] ? '   [' + res.equipmentStats[k] + ']' : ''))); }
    if (res.accessories) { out.push('', 'ACCESSORIES'); res.accessories.forEach(a => out.push(a.name + '   [' + a.effect + ']')); }
    if (res.blessings) { out.push('', 'BLESSINGS'); res.blessings.forEach(b => out.push((b.group + ' — ' + b.name + '                        ').slice(0, 34) + b.value)); }
    if (res.sparring) { out.push('', 'SPARRING LOG (' + res.sparring.length + ' rows)'); res.sparring.forEach(x => out.push(x.at.slice(5, 16).replace('T', ' ') + '  vs ' + x.opponent + '  ' + x.sessions + ' sessions  ' + x.gains.map(g => g.stat + ' +' + g.gain).join(', '))); }
    if (res.raidLocations) { out.push('', 'RAID LOCATIONS'); res.raidLocations.forEach(r => out.push(r.name + '  ' + r.minutes + ' min  ' + r.description)); }
    if (res.recentRaids) { out.push('', 'RECENT RAIDS'); res.recentRaids.forEach(r => out.push(r.date + '  ' + r.location + ' · ' + r.outcome + (r.duration ? ' · ' + r.duration : '') + (r.favor != null ? ' · favor ' + r.favor : '') + ' · ' + r.players.length + ' players')); }
    if (res.raid) { const r = res.raid; out.push('', 'RAID  ' + r.location + ' · ' + r.status + ' · ' + r.timeLeft + (r.favorAttacks != null ? ' · favor in ' + r.favorAttacks + ' attacks' : '')); r.nodes.forEach(n => out.push((n.champion ? '★ ' : '  ') + n.name + (n.state ? '  ' + n.state : '') + '  → ' + n.rewards.join(', '))); (r.enemies || []).forEach(e => out.push('   open node ' + e.node + ': ' + (e.champion ? 'champion ' : '') + e.name + ' health ' + e.hp + (e.attack != null ? ', attack ' + e.attack : ''))); if (r.defenders) out.push('   open node ' + r.defenders.node + ': defenders ' + r.defenders.done + '/' + r.defenders.need); if (r.pillage) out.push('   open node ' + r.pillage.node + ': pillaged ' + r.pillage.done + '/' + r.pillage.need); r.feed.slice(0, 8).forEach(x => out.push('   feed: ' + x.text + ' (' + x.minutesAgo + ' min ago)')); }
    if (res.toolTiers) { out.push('', 'TOOL TIERS (from the Toolset panel)'); Object.keys(res.toolTiers).forEach(k => out.push((k + '              ').slice(0, 15) + 'T' + res.toolTiers[k])); }
    if (res.events) { out.push('', 'EVENTS (' + res.events.length + ')'); res.events.slice(0, 60).forEach(e => out.push(e.at.slice(5, 16).replace('T', ' ') + '  ' + e.type + '  ' + e.what + (e.silver ? '  ' + e.silver + ' silver' : '') + (e.items.length ? '  ' + e.items.map(i => i.qty + '× ' + i.name).join(', ') : ''))); }
    if (res.gather) { out.push('', 'GATHERING (' + res.gather.length + ' rows)'); res.gather.slice(0, 60).forEach(g => out.push(g.at.slice(5, 16).replace('T', ' ') + '  ' + g.skill + '  courage ' + g.courage + '  ' + (g.items.length ? g.items.map(i => i.qty + '× ' + i.name).join(', ') : 'nothing found'))); }
    if (res.market) { out.push('', 'MARKET (' + res.market.length + ' listings)  qty × price each'); res.market.slice(0, 80).forEach(m => out.push(m.name + '  ' + m.qty + ' × ' + fmtN(m.price))); }
    if (res.hunts) { out.push('', 'HUNTS'); res.hunts.list.forEach(h => out.push(h.boss + ' — ' + h.result)); res.hunts.open.forEach(h => out.push('loot: ' + h.boss + ' (party ' + h.party + '): ' + h.items.map(i => i.qty + '× ' + i.name).join(', '))); }
    if (res.items) { out.push('', 'INVENTORY (' + res.items.length + ' items)'); res.items.slice(0, 200).forEach(i => out.push(i.count + '  ' + i.name)); }
    return out.join('\n');
  }

  // ---- API recorder window (3.20): preview what the recorder holds, send it to YOUR sheet (tab ApiRaw) or copy it ----
  function openApi() {
    const old = document.getElementById('rr-modal'); if (old) old.remove();
    const modal = h('div', S.box + 'top:5%;left:50%;transform:translateX(-50%);width:520px;max-height:88%;overflow:auto;'); modal.id = 'rr-modal';
    document.body.appendChild(modal);
    function paint() {
      modal.textContent = '';
      const list = RRAPI.list();
      modal.appendChild(h('div', 'font-weight:bold;font-size:13px;margin-bottom:4px', 'Game replies kept in this browser · ' + list.length + ' (' + Math.round(RRAPI.bytes() / 1024) + ' KB)'));
      modal.appendChild(h('div', 'color:#a0aec0;margin-bottom:4px', 'A read-only copy of what the game page already received. Nothing is sent until you press “Send API”. Tokens, cookies and e-mails are blanked.'));
      const pre = h('div', 'font:11px monospace;white-space:pre;max-height:300px;overflow:auto;background:#111;padding:4px;border-radius:4px;margin-top:4px');
      pre.textContent = list.length
        ? list.slice().reverse().map(x => x.t.slice(11, 19) + ' ' + x.m + ' ' + x.s + ' ' + x.p.slice(0, 70) + '  ' + Math.round(x.n / 102.4) / 10 + ' KB').join('\n')
        : 'Nothing yet. Open Activities, Inventory or a skill page and let it load; the replies show up here.';
      modal.appendChild(pre);
      PG.snap();
      const pgl = PG.list(true);
      modal.appendChild(h('div', 'font-weight:bold;font-size:13px;margin:8px 0 2px', 'Pages seen · ' + pgl.length));
      const pre2 = h('div', 'font:11px monospace;white-space:pre;max-height:140px;overflow:auto;background:#111;padding:4px;border-radius:4px');
      pre2.textContent = pgl.length ? pgl.map(x => x.key + '  ' + (x.kinds.length ? '[' + x.kinds.join('+') + '] ' : '') + Math.round(x.n / 100) / 10 + ' KB · ' + x.apis.length + ' calls').join('\n') : 'Nothing yet.';
      modal.appendChild(pre2);
      const row = h('div', 'margin-top:6px');
      const b = (t, fn, st) => { const x = h('button', st || S.btn, t); x.onclick = fn; row.appendChild(x); return x; };
      const sb = b('Send API + pages', () => {
        const api = RRAPI.list(), pgs = PG.list(true);
        const pl = { type: 'api', player: lastPlayer || get(K.player) || '', capturedAt: new Date().toISOString(), api: api, pages: pgs.map(sendable) };
        if (!pl.player) { toast('Set the player name first (⚙).'); return; }
        sb.disabled = true; send(pl, () => { RRAPI.drop(api.map(x => x.k)); PG.sent(pgs); modal.remove(); });
      }, S.main);
      if (!list.length && !pgl.length) { sb.disabled = true; sb.style.opacity = '.5'; }
      b('Copy JSON', () => { GM_setClipboard(JSON.stringify({ api: RRAPI.list(), pages: PG.list(true).map(sendable) })); toast('Copied ' + list.length + ' replies + ' + pgl.length + ' pages.'); });
      b('Clear', () => { RRAPI.clear(); PG.clear(); paint(); });
      b(RRAPI.on() ? 'Pause recording (reload to unhook)' : 'Resume recording', () => { RRAPI.setOn(!RRAPI.on()); paint(); updateApiBtn(); });
      b('Close', () => modal.remove());
      modal.appendChild(row);
    }
    paint();
  }
  function updateApiBtn() { const e = document.getElementById('rr-apibtn'); if (e) e.textContent = 'API ' + RRAPI.count() + (RRAPI.on() ? '' : ' ⏸'); }
  document.addEventListener('rr-api', updateApiBtn);

  // ---- PAGE REPORT (3.22): which pages you open, what is on each, and which game calls each page made. It only reads the screen. ----
  // Per page it keeps the fullest view seen (text, headings, table headers, tabs, buttons, links, counts) so we can study what is worth storing.
  // Input values are never read; e-mails are blanked; chat / messages / settings / account pages keep structure only, no text.
  const PG = (function () {
    const KEY = 'rr_pages', MAXP = 60;
    const NOISE = /^(session\.|server\.info|gate\.status|auth\.|chat\.|ws$)/;
    const NOTEXT = /chat|messag|inbox|setting|account|billing|login|logout|auth|passw|mail|notif|invite/i;
    const SKIP = '#rr-panel,#rr-modal,#rr-toast,[class*="chat" i],[id*="chat" i],[class*="conversation" i],[class*="inbox" i]';
    let pages = {}, saveT = 0, actK = '', lastKey = '';
    try { pages = JSON.parse(GM_getValue(KEY, '{}')) || {}; } catch (e) { pages = {}; }
    const save = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { GM_setValue(KEY, JSON.stringify(pages)); } catch (e) { } }, 4000); };
    const clean = t => String(t || '').replace(/\s+/g, ' ').trim();
    const nseg = t => (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t) || /^\d{3,}$/.test(t) || /^[0-9a-f]{16,}$/i.test(t)) ? ':id' : t.toLowerCase();
    const npath = p0 => '/' + String(p0).split('/').filter(Boolean).map(nseg).join('/');
    function pageKey() {
      const q = []; try { new URLSearchParams(location.search).forEach((v, k) => q.push(k + '=' + ((/^\d{4,}$/.test(v) || v.length > 24) ? ':v' : v))); } catch (e) { }
      const hs = location.hash.length > 1 ? '#' + nseg(location.hash.slice(1, 40)) : '';
      return npath(location.pathname) + (q.length ? '?' + q.sort().join('&') : '') + hs;
    }
    function activeTab() { try { const t = document.querySelector('[role="tab"][aria-selected="true"]'); return t ? clean(t.textContent).slice(0, 30) : ''; } catch (e) { return ''; } }
    const ensure = k => pages[k] || (pages[k] = { key: k, path: k, visits: 0, apis: [], n: 0, txt: '', h: '', sentH: '', sentAt: 0, t: '' });
    const uniq = a => Array.from(new Set(a.filter(Boolean)));
    function structure(root) {
      const ok = e => !e.closest(SKIP), all = sel => Array.from(root.querySelectorAll(sel)).filter(ok);
      const links = []; all('a[href]').forEach(a => { try { const u = new URL(a.getAttribute('href'), location.href); if (u.host === location.host) links.push(npath(u.pathname)); } catch (e) { } });
      return {
        heads: uniq(all('h1,h2,h3,h4').map(e => clean(e.textContent).slice(0, 80))).slice(0, 40),
        tables: all('table').slice(0, 12).map(t => ({ h: Array.from(t.querySelectorAll('th')).map(x => clean(x.textContent).slice(0, 30)).slice(0, 20), rows: t.querySelectorAll('tbody tr').length || t.querySelectorAll('tr').length })),
        tabs: uniq(all('[role="tab"]').map(e => clean(e.textContent).slice(0, 30))).slice(0, 20),
        btns: uniq(all('button,[role="button"]').map(e => clean(e.textContent).slice(0, 40))).slice(0, 50),
        links: uniq(links).slice(0, 60),
        counts: { li: all('li').length, img: all('img').length, inputs: all('input,select,textarea').length },
      };
    }
    function snap() {
      try {
        if (!document.body || document.hidden) return;
        const path = pageKey(), tab = activeTab(), k = path + (tab ? ' ‹' + tab + '›' : '');
        actK = k;
        const mn = document.querySelector('main');
        const root = mn && (mn.innerText || '').length > 300 ? mn : document.body;
        const hide = Array.from(document.querySelectorAll(SKIP)).filter(e => e !== root && !e.contains(root));
        const old = hide.map(e => e.style.display); hide.forEach(e => { e.style.display = 'none'; });
        const priv = NOTEXT.test(location.pathname);
        let raw = '', info = null;
        try { if (!priv) raw = root.innerText || ''; info = structure(root); }
        finally { hide.forEach((e, i) => { e.style.display = old[i]; }); }
        const lines = raw.split('\n').map(clean).filter(Boolean);
        const text = lines.filter((l, i) => l !== lines[i - 1]).join('\n').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[email]').slice(0, 24000);
        let kinds = []; if (!priv) { try { kinds = analyze(readPage(), location.pathname, '').kinds || []; } catch (e) { kinds = []; } }
        const e = ensure(k);
        const pe = pages[path]; if (pe && pe !== e) pe.apis.forEach(a => { if (e.apis.indexOf(a) < 0 && e.apis.length < 40) e.apis.push(a); });   // calls seen before the tab was known
        e.path = path; e.title = clean(document.title).slice(0, 80); e.scope = root === document.body ? 'body' : 'main';
        e.t = new Date().toISOString(); e.kinds = kinds; e.struct = info; e.priv = priv;
        if (!e.txt || text.length >= e.n * 0.85) { e.txt = text; e.n = text.length; }   // keep the fullest (most expanded) view
        e.h = RRAPI.hash(e.txt.replace(/\d+/g, '#') + JSON.stringify([info.heads, info.tabs, info.btns, info.tables]));   // numbers/timers alone do not count as a change
        const ks = Object.keys(pages); if (ks.length > MAXP) ks.sort((a, b) => String(pages[a].t).localeCompare(pages[b].t)).slice(0, ks.length - MAXP).forEach(x => delete pages[x]);
        save();
      } catch (e) { }
    }
    function tick() {
      const k = pageKey(); if (k === lastKey) return; lastKey = k; actK = '';   // calls made from now on belong to the new page
      ensure(k).visits++; save();
      [1500, 4000, 9000].forEach(ms => setTimeout(() => { if (pageKey() === k) snap(); }, ms));   // let the page finish loading
    }
    RRAPI.onCall(label => {
      if (NOISE.test(label)) return;
      const e = ensure(actK || pageKey()); if (e.apis.indexOf(label) < 0 && e.apis.length < 40) { e.apis.push(label); save(); }
    });
    setInterval(tick, 700);          // only reads the address bar
    setInterval(snap, 30000);        // refresh the view of the current page
    setTimeout(tick, 300);
    return {
      count: () => Object.keys(pages).filter(k => pages[k].n || pages[k].struct).length,
      list: all => { const now = Date.now(); return Object.keys(pages).map(k => pages[k]).filter(e => (e.n || e.struct) && (all || e.h !== e.sentH || now - e.sentAt > 6 * 3600e3)).map(e => ({ k: RRAPI.hash(e.key + '|' + e.h), t: e.t, key: e.key, path: e.path, title: e.title, scope: e.scope, kinds: e.kinds || [], visits: e.visits, apis: e.apis, struct: e.struct, n: e.n, txt: e.txt, _h: e.h })); },
      sent: list => { list.forEach(x => { const e = pages[x.key]; if (e) { e.sentH = x._h; e.sentAt = Date.now(); } }); save(); },
      clear: () => { pages = {}; try { GM_setValue(KEY, '{}'); } catch (e) { } },
      snap: snap,
    };
  })();
  const sendable = x => ({ k: x.k, t: x.t, key: x.key, path: x.path, title: x.title, scope: x.scope, kinds: x.kinds, visits: x.visits, apis: x.apis, struct: x.struct, n: x.n, txt: x.txt });

  function scan() {
    const old = document.getElementById('rr-modal'); if (old) old.remove();
    let force = '';
    const modal = h('div', S.box + 'top:5%;left:50%;transform:translateX(-50%);width:480px;max-height:88%;overflow:auto;'); modal.id = 'rr-modal';
    document.body.appendChild(modal);
    let lines = [], res = null, player = '';
    const pick = {};   // open items ticked for the Needs list: name → { on, qty }
    function run() {
      lines = readPage();
      res = analyze(lines, location.pathname, force);
      const detected = (res.profile && res.profile.name) || '';
      player = detected || get(K.player);
      paint();
    }
    function paint() {
      modal.textContent = '';
      modal.appendChild(h('div', 'font-weight:bold;font-size:13px;margin-bottom:4px', 'Scan · ' + (player || 'player unknown')));
      modal.appendChild(h('div', 'color:#9ae6b4;margin-bottom:4px', res.kinds.length ? 'Detected: ' + res.kinds.join(' + ') : 'Detected: nothing recognised'));
      if (!player) modal.appendChild(h('div', 'color:#feb2b2', 'Player name not found — set it in ⚙.'));
      res.warnings.forEach(w => modal.appendChild(h('div', 'color:#fbd38d;margin-bottom:3px', '⚠ ' + w)));
      const pre = h('div', 'font:11px monospace;white-space:pre;max-height:300px;overflow:auto;background:#111;padding:4px;border-radius:4px;margin-top:4px'); pre.textContent = previewText(res);
      modal.appendChild(pre);
      if (res.wants && res.wants.length) {
        const box = h('div', 'margin-top:6px;padding:5px;border:1px solid #dd6b20;border-radius:4px');
        box.appendChild(h('div', 'font-weight:bold;margin-bottom:3px', 'Open item — add it to your Needs list?'));
        res.wants.forEach(w => {
          const st = pick[w.name] || (pick[w.name] = { on: false, qty: 1, ing: {} });
          const missOf = i => Math.max(0, i.need * st.qty - i.have);
          const miss = w.ingredients.filter(i => i.have < i.need * 1 || missOf(i) > 0);
          const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = st.on;
          cb.onchange = () => { st.on = cb.checked; w.ingredients.forEach(i => { st.ing[i.name] = st.on; }); paint(); };
          const q = document.createElement('input'); q.type = 'number'; q.min = 1; q.value = st.qty; q.style.cssText = 'width:44px;font:12px Arial';
          q.onchange = () => { st.qty = Math.max(1, parseInt(q.value, 10) || 1); paint(); };
          box.appendChild(h('label', 'display:flex;align-items:center;gap:6px;margin:3px 0 1px;font-weight:bold', null, [cb, h('span', null, w.name + ' ×'), q]));
          if (!miss.length) box.appendChild(h('div', 'color:#a0aec0;margin-left:22px', 'you have everything'));
          miss.forEach(i => {
            const c2 = document.createElement('input'); c2.type = 'checkbox'; c2.checked = !!st.ing[i.name]; c2.onchange = () => { st.ing[i.name] = c2.checked; };
            box.appendChild(h('label', 'display:flex;align-items:center;gap:6px;margin:1px 0 1px 22px', null, [c2, h('span', null, i.name + ' ×' + missOf(i)), h('span', 'color:#a0aec0', '(have ' + i.have + ', need ' + i.need * st.qty + ')')]));
          });
        });
        box.appendChild(h('div', 'color:#a0aec0;font-size:11px;margin-top:2px', 'Ticked items and the ingredients you are missing go to the Needs tab when you press “Send to sheet”.'));
        modal.appendChild(box);
      }
      const row = h('div', 'margin-top:6px');
      const b = (t, fn, st) => { const x = h('button', st || S.btn, t); x.onclick = fn; row.appendChild(x); return x; };
      const canSend = player && (res.skills || res.stats || res.recipes || res.items || res.equipment || res.toolTiers || res.toolCap || res.homestead || res.blessings || res.sparring || res.raidLocations || res.raid || res.recentRaids || res.events || res.hunts || res.gather || res.market || (res.profile && res.profile.level != null));
      const sb = b('Send to sheet', () => {
        sb.disabled = true;
        const pl = buildPayload(res, player);
        const needs = [];
        (res.wants || []).forEach(w => {
          const st = pick[w.name]; if (!st) return;
          if (st.on) needs.push({ name: w.name, kind: w.kind, skill: w.skill, qty: st.qty, ingredients: w.ingredients.map(i => ({ name: i.name, qty: i.need })) });
          w.ingredients.forEach(i => { const m = Math.max(0, i.need * st.qty - i.have); if (st.ing[i.name] && m > 0) needs.push({ name: i.name, kind: 'item', qty: m, have: i.have, forItem: w.name }); });
        });
        if (needs.length) pl.needs = needs;
        send(pl, () => modal.remove());
      }, S.main);
      if (!canSend) { sb.disabled = true; sb.style.opacity = '.5'; }
      b('Copy raw text', () => { GM_setClipboard(lines.join('\n')); toast('Raw page text copied (' + lines.length + ' lines).'); });
      b('Close', () => modal.remove());
      modal.appendChild(row);
    }
    run();
  }


  // Auto mode (tick "Auto" on the panel): when the page text changes, read it again by itself and send only if something new was read.
  // It only reads what is on screen: no clicks, no extra requests to the game. Open-item → Needs still needs the Scan window and a tick.
  let autoT = 0, lastSig = '', lastAt = 0, autoMsg = '', lastPlayer = '', lastApiAt = Date.now() - 60000;
  function autoScan() {
    if (!get(K.auto, false) || !get(K.url)) return;
    if (inflight) { autoSoon(5000); return; }                          // never start a new upload while the last one is still being saved
    const res = analyze(readPage(false), location.pathname, '');
    const player = (res.profile && res.profile.name) || get(K.player);
    if (res.profile && res.profile.name) lastPlayer = res.profile.name;
    if (!player || !(res.skills || res.stats || res.recipes || res.items || res.equipment || res.toolTiers || res.toolCap || res.homestead || res.blessings || res.sparring || res.raidLocations || res.raid || res.recentRaids || res.events || res.hunts || res.gather || res.market)) { setMsg(player ? 'Auto: nothing to read on this page' : 'Auto: player name not found (⚙)'); return; }
    const pl = buildPayload(res, player), sig = JSON.stringify(Object.assign({}, pl, { capturedAt: 0, page: 0 }));
    if (sig === lastSig) return;
    const wait = 10000 - (Date.now() - lastAt);
    if (wait > 0) { autoSoon(wait + 200); return; }
    lastSig = sig; lastAt = Date.now(); setMsg('Auto: sent ' + new Date().toTimeString().slice(0, 5) + ' · ' + res.kinds[0]); send(pl, null, true);
  }
  function setMsg(t) { autoMsg = t; const e = document.getElementById('rr-st'); if (e) e.textContent = t; }
  function autoSoon(ms) { clearTimeout(autoT); autoT = setTimeout(autoScan, ms || 3000); }
  new MutationObserver(ms => { if (get(K.auto, false) && ms.some(m => { const e = m.target.parentElement || m.target; return !(e.closest && e.closest('#rr-panel,#rr-modal,#rr-toast')); })) autoSoon(); })
    .observe(document.body, { childList: true, subtree: true, characterData: true });
  setInterval(() => { if (get(K.auto, false)) autoScan(); }, 6000);   // safety net in case the page changes without a visible DOM change
  setTimeout(autoSoon, 2500);

  // Auto-upload of the API copy + page report (rides on the same "Auto" tick). At most once every 3 min, only when something new was captured,
  // heartbeat calls (bars, server time) at most every 30 min. Same road as everything else: to YOUR Apps Script. Nothing is sent to the game.
  const QUIET = /^\/trpc\/(session\.|server\.info|gate\.status)/;
  function autoApi() {
    try {
      if (!get(K.auto, false) || inflight || !get(K.url)) return;
      const player = lastPlayer || get(K.player); if (!player) return;
      if (Date.now() - lastApiAt < +get('rr_api_every', 180000)) return;
      const quietOk = Date.now() - (+get('rr_api_quiet', 0)) > 1800000;
      const api = RRAPI.list().filter(x => quietOk || !QUIET.test(x.p)), pgs = PG.list(false);
      if (!api.length && !pgs.length) return;
      lastApiAt = Date.now(); if (quietOk) set('rr_api_quiet', Date.now());
      const pl = { type: 'api', player: player, capturedAt: new Date().toISOString(), api: api, pages: pgs.map(sendable) };
      setMsg('Auto: API ' + api.length + ' + pages ' + pgs.length + ' sent ' + new Date().toTimeString().slice(0, 5));
      send(pl, () => { RRAPI.drop(api.map(x => x.k)); PG.sent(pgs); }, true);
    } catch (e) { }
  }
  setInterval(autoApi, +get('rr_api_tick', 15000));

  GM_registerMenuCommand('RR → Sheet: settings', settings);

  function rebuildPanel() { const o = document.getElementById('rr-panel'); if (o) o.remove(); ensurePanel(); }
  document.addEventListener('keydown', e => { if (e.altKey && e.shiftKey && e.code === 'KeyR') { set(K.hide, !get(K.hide, false)); rebuildPanel(); } });
  function ensurePanel() {
    if (document.getElementById('rr-panel') || !document.body) return;
    const p = h('div', S.box + 'bottom:12px;left:12px;opacity:.94;'); p.id = 'rr-panel';
    const b = (t, fn, st) => { const x = h('button', st || S.btn, t); x.onclick = fn; return x; };
    const hide = v => () => { set(K.hide, v); rebuildPanel(); };
    if (get(K.hide, false)) {
      p.style.opacity = '.4'; p.style.padding = '2px';
      const x = b('RR' + (get(K.auto, false) ? ' ●' : ''), hide(false)); x.title = 'Show the RR→Sheet panel (Alt+Shift+R)'; p.appendChild(x);
      document.body.appendChild(p); return;
    }
    p.appendChild(h('span', 'font-weight:bold;margin:0 4px', 'RR→Sheet'));
    p.appendChild(b('Scan page', scan, S.main));
    p.appendChild(b('Test', testConnection));
    const ab = b('API ' + RRAPI.count() + (RRAPI.on() ? '' : ' ⏸'), openApi); ab.id = 'rr-apibtn'; ab.title = 'Read-only copy of the replies the game page already received + the page report (3.22). Open it to preview, send to your sheet or copy. With Auto ticked it is uploaded for you every few minutes.'; p.appendChild(ab);
    p.appendChild(b('⚙', settings));
    const ac = document.createElement('input'); ac.type = 'checkbox'; ac.checked = !!get(K.auto, false);
    ac.onchange = () => { set(K.auto, ac.checked); if (ac.checked) autoSoon(500); toast(ac.checked ? 'Auto ON: reads the page when it changes and sends new data; the API copy + page report go out every few minutes.' : 'Auto OFF.'); };
    p.appendChild(h('label', 'display:inline-flex;align-items:center;gap:3px;margin-left:6px;color:#e2e8f0', null, [ac, h('span', null, 'Auto')]));
    const st = h('span', 'margin-left:6px;color:#9ae6b4;font-size:11px', autoMsg); st.id = 'rr-st'; p.appendChild(st);
    const hb = b('–', hide(true)); hb.title = 'Hide the panel (Alt+Shift+R brings it back). Auto keeps working.'; p.appendChild(hb);
    document.body.appendChild(p);
  }
  ensurePanel();
  setInterval(ensurePanel, 2000);   // only re-adds the little panel if the page wipes it; no network, no game interaction
}
if (document.body) rrMain(); else document.addEventListener('DOMContentLoaded', rrMain, { once: true });
