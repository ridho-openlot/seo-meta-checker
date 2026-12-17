/* global extractSeoData */
const LIMITS = { titleMin: 30, titleMax: 60, descMin: 70, descMax: 160 };

// Recommended properties per schema.org type (a pragmatic subset of Google's
// rich-result requirements, not a full validator).
const SCHEMA_RULES = {
  Organization: ['name', 'url', 'logo'],
  LocalBusiness: ['name', 'address'],
  RealEstateAgent: ['name', 'address'],
  WebSite: ['name', 'url'],
  WebPage: ['name'],
  Article: ['headline', 'image', 'datePublished', 'author'],
  NewsArticle: ['headline', 'image', 'datePublished', 'author'],
  BlogPosting: ['headline', 'image', 'datePublished', 'author'],
  Product: ['name', 'image', ['offers', 'review', 'aggregateRating']],
  Offer: ['price', 'priceCurrency'],
  BreadcrumbList: ['itemListElement'],
  FAQPage: ['mainEntity'],
  Event: ['name', 'startDate', 'location'],
  Person: ['name'],
  Residence: ['name', 'address'],
  SingleFamilyResidence: ['address'],
  Place: ['name'],
  VideoObject: ['name', 'thumbnailUrl', 'uploadDate'],
};

const tally = { ok: 0, warn: 0, err: 0 };

// ---------- DOM helpers (textContent only — page data is untrusted) ----------
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function copyBtn(text) {
  return h('button', {
    class: 'copy',
    onclick: async (e) => {
      await navigator.clipboard.writeText(text);
      e.target.textContent = 'Copied';
      setTimeout(() => (e.target.textContent = 'Copy'), 1000);
    },
  }, 'Copy');
}

function worst(msgs) {
  if (msgs.some((m) => m[0] === 'err')) return 'err';
  if (msgs.some((m) => m[0] === 'warn')) return 'warn';
  return 'ok';
}

function card({ title, meta, value, msgs = [], extra, copy, neutral }) {
  const status = worst(msgs);
  if (!neutral) tally[status]++;
  const empty = value == null || value === '';
  return h('div', { class: 'item' },
    h('div', { class: 'item-head' },
      h('span', { class: 'dot ' + status }),
      h('h3', {}, title),
      meta ? h('span', { class: 'meta' }, meta) : null,
      copy && !empty ? copyBtn(copy) : null),
    value !== undefined ? h('div', { class: 'value' + (empty ? ' empty' : '') }, empty ? 'Not found' : value) : null,
    msgs.length ? h('ul', { class: 'msgs' }, msgs.map(([t, m]) => h('li', { class: t }, m))) : null,
    extra || null);
}

function kvTable(rows) {
  return h('table', {}, rows.map(([k, v]) =>
    h('tr', {}, h('td', {}, k), v == null ? h('td', { class: 'missing' }, 'missing') : h('td', {}, v))));
}

const normUrl = (u) => {
  try {
    const x = new URL(u);
    x.hash = '';
    return x.href.replace(/\/$/, '');
  } catch { return u; }
};
const isAbsolute = (u) => /^https?:\/\//i.test(u || '');

// ---------- Redirects ----------
const isInternal = (hp) => /internal redirect/i.test(hp.statusLine || '') || (hp.status === 307 && !hp.headers?.server && !hp.headers?.location);
const statusClass = (n) => (n >= 200 && n < 300 ? 'ok' : n >= 300 && n < 400 ? 'warn' : 'err');
const HEADER_LABELS = { 'x-reason': 'X-Reason', 'x-redirect-by': 'X-Redirect-By', 'x-robots-tag': 'X-Robots-Tag' };

function chainView(rec) {
  const rows = [...rec.hops.map((hp) => ({ ...hp, isHop: true })), rec.final].filter(Boolean);
  return h('div', { class: 'chain' }, rows.map((r) => {
    const label = r.error ? 'ERR' : r.isHop && isInternal(r) ? 'HSTS' : String(r.status);
    const cls = r.error ? 'err' : r.isHop && isInternal(r) ? 'muted' : statusClass(r.status);
    const extras = Object.entries(HEADER_LABELS).filter(([k]) => r.headers?.[k]).map(([k, l]) =>
      h('div', { class: 'hdr' + (k === 'x-reason' ? ' xr' : '') }, h('b', {}, l + ': '), r.headers[k]));
    return h('div', { class: 'hop' },
      h('span', { class: 'status s-' + cls }, label),
      h('div', { class: 'hop-body' },
        h('div', { class: 'hop-url' }, r.url),
        r.isHop ? h('div', { class: 'meta' }, '→ ' + r.redirectUrl) : null,
        r.error ? h('div', { class: 'meta c-err' }, r.error) : null,
        extras));
  }));
}

function reloadBtn(tabId) {
  return h('button', {
    class: 'copy', onclick: (e) => {
      e.target.textContent = 'Reloading…';
      chrome.tabs.onUpdated.addListener((id, info) => { if (id === tabId && info.status === 'complete') location.reload(); });
      chrome.tabs.reload(tabId, { bypassCache: true });
    },
  }, 'Reload page & re-check');
}

function redirectMsgs(rec) {
  const msgs = [];
  const real = rec.hops.filter((hp) => !isInternal(hp));
  rec.hops.forEach((hp) => {
    if (isInternal(hp)) msgs.push(['ok', 'Browser upgraded http → https internally (HSTS)']);
    else if (hp.status === 301 || hp.status === 308) msgs.push(['warn', `${hp.status} permanent redirect from ${hp.url}`]);
    else msgs.push(['warn', `${hp.status} temporary redirect from ${hp.url} — use 301 if the move is permanent`]);
  });
  if (real.length > 1) msgs.push(['warn', `Redirect chain of ${real.length} hops — link straight to the final URL`]);
  const f = rec.final;
  if (f?.error) msgs.push(['err', `Request failed: ${f.error}`]);
  else if (f && f.status >= 400) msgs.push(['err', `Final response is ${f.status}`]);
  else if (f && !real.length) msgs.push(['ok', `${f.status} — no redirects`]);
  return msgs;
}

function renderRedirects(d, { nav, tabId }) {
  const out = [];
  if (!nav || !nav.final) {
    out.push(card({
      title: 'Redirects & status',
      msgs: [['warn', 'No navigation data for this tab yet (page loaded before the extension, or from back/forward cache)']],
      extra: h('div', { style: 'margin-top:6px' }, reloadBtn(tabId)),
    }));
  } else {
    const msgs = redirectMsgs(nav);
    if (normUrl(nav.final.url) !== normUrl(d.url)) msgs.push(['warn', 'URL changed since load (client-side navigation) — reload to re-check']);
    if (nav.final.fromCache) msgs.push(['warn', 'Served from browser cache — reload to see live headers']);
    d.metaRefresh.forEach((c) => msgs.push(['warn', `Meta refresh redirect: ${c}`]));
    const real = nav.hops.filter((hp) => !isInternal(hp)).length;
    out.push(card({
      title: 'Redirects & status',
      meta: real ? `${real} redirect${real > 1 ? 's' : ''}` : `${nav.final.status || 'ERR'}`,
      msgs, extra: h('div', {}, chainView(nav), h('div', { style: 'margin-top:6px' }, reloadBtn(tabId))),
    }));
  }

  // X-Reason summary — only when at least one response carries the header
  const xr = nav ? [...nav.hops, nav.final].filter((r) => r?.headers?.['x-reason']) : [];
  if (xr.length) {
    out.push(card({
      title: 'X-Reason header', neutral: true,
      meta: `${xr.length} response${xr.length > 1 ? 's' : ''}`,
      value: xr.map((r) => (xr.length > 1 || nav.hops.length ? `[${r.status}] ` : '') + r.headers['x-reason']).join('\n'),
      copy: xr.map((r) => r.headers['x-reason']).join('\n'),
    }));
  }
  return out;
}

// ---------- Overview ----------
function renderOverview(d, ctx) {
  const out = [];

  // Canonical
  {
    const cs = d.canonicals;
    const c = cs[0];
    const msgs = [];
    if (!cs.length) msgs.push(['err', 'Missing <link rel="canonical">']);
    else {
      if (cs.length > 1) {
        const distinct = new Set(cs.map((x) => x.resolved));
        msgs.push(['err', `${cs.length} canonical tags${distinct.size > 1 ? ' pointing to different URLs' : ''} — Google may ignore them all`]);
      }
      if (!c.raw) msgs.push(['err', 'Canonical href is empty']);
      else {
        if (!isAbsolute(c.raw)) msgs.push(['warn', 'Relative URL — use an absolute URL']);
        if (!c.inHead) msgs.push(['err', 'Canonical is outside <head>']);
        let can = null;
        try { can = new URL(c.resolved); } catch { msgs.push(['err', 'Canonical is not a valid URL']); }
        if (can) {
          const page = new URL(d.url);
          if (page.protocol !== can.protocol) msgs.push(['warn', `Protocol mismatch (page ${page.protocol}, canonical ${can.protocol})`]);
          if (page.host !== can.host) msgs.push(['warn', `Different host: ${can.host}`]);
          if (normUrl(c.resolved) === normUrl(d.url)) msgs.push(['ok', 'Self-referencing canonical']);
          else msgs.push(['warn', 'Canonicalised to a different URL — this page may not be indexed']);
        }
        const t = ctx.canonTrace;
        if (t) {
          const real = t.hops.filter((hp) => !isInternal(hp));
          if (t.final.error) msgs.push(['warn', `Could not fetch canonical: ${t.final.error}`]);
          else if (real.length) msgs.push(['err', `Canonical URL redirects (${real.map((hp) => hp.status).join(' → ')}) to ${t.final.url}`]);
          else if (t.final.status === 401 || t.final.status === 403) msgs.push(['warn', `Canonical URL returned ${t.final.status} — needs authentication (log in to the site or basic auth, then reload)`]);
          else if (t.final.status !== 200) msgs.push(['err', `Canonical URL returns ${t.final.status}`]);
          else msgs.push(['ok', t.reused ? 'Canonical URL returns 200 (same as this page load)' : 'Canonical URL returns 200']);
          if (t.final.headers['x-reason']) msgs.push(['warn', `Canonical X-Reason: ${t.final.headers['x-reason']}`]);
        }
      }
    }
    const t = ctx.canonTrace;
    const showChain = t && (t.final.error || t.hops.length || t.final.status !== 200 || t.final.headers['x-reason']);
    out.push(card({ title: 'Canonical', value: c?.resolved ?? null, msgs, copy: c?.resolved, extra: showChain ? chainView(t) : null }));
  }

  out.push(...renderRedirects(d, ctx));


  // Title
  {
    const t = d.titles.filter((x) => x.inHead);
    const text = t[0]?.text ?? null;
    const msgs = [];
    if (!t.length) msgs.push(['err', 'Missing <title> in <head>']);
    else {
      if (t.length > 1) msgs.push(['err', `${t.length} <title> tags in <head> — keep only one`]);
      if (!text) msgs.push(['err', 'Title is empty']);
      else if (text.length < LIMITS.titleMin) msgs.push(['warn', `Short: ${text.length} chars (aim ${LIMITS.titleMin}–${LIMITS.titleMax})`]);
      else if (text.length > LIMITS.titleMax) msgs.push(['warn', `Long: ${text.length} chars — may be truncated (aim ≤${LIMITS.titleMax})`]);
      else msgs.push(['ok', `Good length (${text.length} chars)`]);
    }
    out.push(card({ title: 'Title', meta: text ? `${text.length} chars` : '', value: text, msgs, copy: text }));
  }

  // Meta description
  {
    const ds = d.descriptions;
    const text = ds[0] ?? null;
    const msgs = [];
    if (!ds.length) msgs.push(['err', 'Missing <meta name="description">']);
    else {
      if (ds.length > 1) msgs.push(['err', `${ds.length} meta descriptions — keep only one`]);
      if (!text) msgs.push(['err', 'Description is empty']);
      else if (text.length < LIMITS.descMin) msgs.push(['warn', `Short: ${text.length} chars (aim ${LIMITS.descMin}–${LIMITS.descMax})`]);
      else if (text.length > LIMITS.descMax) msgs.push(['warn', `Long: ${text.length} chars — may be truncated (aim ≤${LIMITS.descMax})`]);
      else msgs.push(['ok', `Good length (${text.length} chars)`]);
    }
    out.push(card({ title: 'Meta description', meta: text ? `${text.length} chars` : '', value: text, msgs, copy: text }));
  }

  // Robots
  {
    const msgs = [];
    const text = d.robots.map((r) => `${r.name}: ${r.content}`).join('\n');
    const all = d.robots.map((r) => (r.content || '').toLowerCase()).join(',');
    if (/noindex/.test(all)) msgs.push(['err', 'Page is set to noindex']);
    if (/nofollow/.test(all)) msgs.push(['warn', 'Links are nofollow']);
    if (!d.robots.length) msgs.push(['ok', 'No robots meta (defaults to index, follow)']);
    else if (!msgs.length) msgs.push(['ok', 'Indexable']);
    out.push(card({ title: 'Robots', value: text || undefined, msgs }));
  }

  // H1
  {
    const msgs = [];
    if (!d.h1s.length) msgs.push(['warn', 'No <h1> on the page']);
    else if (d.h1s.length > 1) msgs.push(['warn', `${d.h1s.length} <h1> tags`]);
    else msgs.push(['ok', 'One <h1>']);
    out.push(card({ title: 'H1', meta: `${d.h1s.length} found`, value: d.h1s.join('\n') || null, msgs }));
  }

  // Lang
  out.push(card({
    title: 'HTML lang', value: d.lang,
    msgs: d.lang ? [] : [['warn', 'Missing lang attribute on <html>']],
  }));

  return out;
}

// ---------- Social ----------
function renderSocial(d) {
  const out = [];
  const og = Object.create(null);
  d.og.forEach(({ key, value }) => { (og[key] = og[key] || []).push(value); });
  const tw = Object.create(null);
  d.twitter.forEach(({ key, value }) => { (tw[key] = tw[key] || []).push(value); });

  // Open Graph
  {
    const required = ['og:title', 'og:type', 'og:image', 'og:url'];
    const recommended = ['og:description', 'og:site_name', 'og:locale', 'og:image:width', 'og:image:height', 'og:image:alt'];
    const msgs = [];
    required.forEach((k) => { if (!og[k]?.[0]) msgs.push(['err', `Missing ${k}`]); });
    ['og:description', 'og:site_name'].forEach((k) => { if (!og[k]?.[0]) msgs.push(['warn', `Missing ${k}`]); });
    const img = og['og:image']?.[0];
    if (img && !isAbsolute(img)) msgs.push(['err', 'og:image must be an absolute URL']);
    const ogUrl = og['og:url']?.[0];
    const can = d.canonicals[0]?.resolved;
    if (ogUrl && can && normUrl(ogUrl) !== normUrl(can)) msgs.push(['warn', 'og:url differs from canonical']);
    if (!msgs.length) msgs.push(['ok', 'All required Open Graph tags present']);

    const keys = [...new Set([...required, ...recommended, ...Object.keys(og)])];
    const rows = keys.map((k) => [k, og[k] ? og[k].join('\n') : (required.includes(k) ? null : '—')]);
    const preview = img && isAbsolute(img) ? h('img', { class: 'preview', src: img, alt: 'og:image preview' }) : null;
    if (preview) preview.addEventListener('error', () => preview.replaceWith(h('div', { class: 'meta c-err' }, 'og:image failed to load')));
    out.push(card({ title: 'Open Graph', meta: `${d.og.length} tags`, msgs, extra: h('div', {}, kvTable(rows), preview) }));
  }

  // Twitter
  {
    const msgs = [];
    const cardType = tw['twitter:card']?.[0];
    if (!cardType) msgs.push(['warn', 'Missing twitter:card (X falls back to Open Graph, defaults to summary)']);
    else if (!['summary', 'summary_large_image', 'app', 'player'].includes(cardType)) msgs.push(['warn', `Unknown twitter:card "${cardType}"`]);
    if (!tw['twitter:title'] && !og['og:title']) msgs.push(['err', 'No twitter:title or og:title']);
    if (!tw['twitter:image'] && !og['og:image']) msgs.push(['warn', 'No twitter:image or og:image']);
    if (!msgs.length) msgs.push(['ok', 'Twitter card OK']);
    const keys = [...new Set(['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:site', ...Object.keys(tw)])];
    const rows = keys.map((k) => [k, tw[k] ? tw[k].join('\n') : '—']);
    out.push(card({ title: 'Twitter / X card', meta: `${d.twitter.length} tags`, msgs, extra: kvTable(rows) }));
  }
  return out;
}

// ---------- Schema ----------
function collectNodes(data, list = []) {
  if (Array.isArray(data)) data.forEach((x) => collectNodes(x, list));
  else if (data && typeof data === 'object') {
    if (data['@graph']) collectNodes(data['@graph'], list);
    if (data['@type']) list.push(data);
  }
  return list;
}

const typesOf = (node) => [].concat(node['@type']).map((t) => String(t).replace(/^https?:\/\/schema\.org\//, ''));

function checkNode(node) {
  const msgs = [];
  for (const t of typesOf(node)) {
    const rule = SCHEMA_RULES[t];
    if (!rule) continue;
    rule.forEach((r) => {
      if (Array.isArray(r)) {
        if (!r.some((k) => node[k] != null)) msgs.push(['warn', `${t}: needs one of ${r.join(' / ')}`]);
      } else if (node[r] == null || node[r] === '') msgs.push(['warn', `${t}: missing ${r}`]);
    });
    if (t === 'Product' && node.offers) {
      [].concat(node.offers).forEach((o) => checkNode({ ...o, '@type': o['@type'] || 'Offer' }).forEach((m) => msgs.push(m)));
    }
  }
  return msgs;
}

function renderSchema(d) {
  const out = [];
  if (!d.jsonld.length && !d.microdata.length && !d.rdfa.length) {
    out.push(card({ title: 'Structured data', value: null, msgs: [['warn', 'No JSON-LD, Microdata or RDFa found']] }));
    return out;
  }

  d.jsonld.forEach((block) => {
    if (!block.ok) {
      out.push(card({
        title: `JSON-LD #${block.index + 1}`, msgs: [['err', `Invalid JSON: ${block.error}`]],
        extra: h('pre', {}, block.raw),
      }));
      return;
    }
    const roots = [].concat(block.data);
    const nodes = collectNodes(block.data);
    const msgs = [];
    if (!roots.some((r) => r && String(r['@context'] || '').includes('schema.org'))) msgs.push(['warn', '@context is not schema.org']);
    if (!nodes.length) msgs.push(['warn', 'No @type found']);
    nodes.forEach((n) => checkNode(n).forEach((m) => msgs.push(m)));
    if (!msgs.length) msgs.push(['ok', 'Valid JSON, recommended properties present']);
    const json = JSON.stringify(block.data, null, 2);
    out.push(card({
      title: `JSON-LD #${block.index + 1}`,
      meta: `${nodes.length} item${nodes.length === 1 ? '' : 's'}`,
      msgs,
      copy: json,
      extra: h('div', {},
        h('div', {}, [...new Set(nodes.flatMap(typesOf))].map((t) => h('span', { class: 'badge' }, t))),
        h('details', {}, h('summary', {}, 'Show JSON'), h('pre', {}, json))),
    }));
  });

  d.microdata.forEach((m, i) => {
    const type = m.type.replace(/^https?:\/\/schema\.org\//, '');
    const node = { '@type': type };
    Object.entries(m.props).forEach(([k, v]) => { node[k] = v; });
    const msgs = checkNode(node);
    if (!msgs.length) msgs.push(['ok', 'Recommended properties present']);
    out.push(card({
      title: `Microdata #${i + 1}`, meta: type, msgs,
      extra: kvTable(Object.entries(m.props).map(([k, v]) => [k, v.join('\n')])),
    }));
  });

  if (d.rdfa.length) {
    out.push(card({
      title: 'RDFa', meta: `${d.rdfa.length} typeof`, msgs: [],
      extra: h('div', {}, [...new Set(d.rdfa)].map((t) => h('span', { class: 'badge' }, t))),
    }));
  }

  // Google Rich Results Test link
  out.push(h('div', { class: 'meta' },
    h('a', { href: 'https://search.google.com/test/rich-results?url=' + encodeURIComponent(d.url), target: '_blank' }, 'Open in Google Rich Results Test ↗'),
    ' · ',
    h('a', { href: 'https://validator.schema.org/#url=' + encodeURIComponent(d.url), target: '_blank' }, 'Schema.org validator ↗')));
  return out;
}

// ---------- Boot ----------
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => {
  document.querySelectorAll('#tabs button, .panel').forEach((x) => x.classList.remove('active'));
  b.classList.add('active');
  document.getElementById(b.dataset.tab).classList.add('active');
}));

(async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  document.getElementById('url').textContent = tab?.url || '';
  let data;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractSeoData });
    data = res.result;
  } catch (e) {
    document.querySelector('main').replaceChildren(
      h('div', { class: 'error-page' }, 'Cannot inspect this page (browser pages, the Web Store and PDFs are restricted).', h('br'), h('small', {}, e.message)));
    return;
  }

  const canon = data.canonicals[0]?.resolved;
  const nav = await chrome.runtime.sendMessage({ type: 'getNav', tabId: tab.id });
  let canonTrace = null;
  if (canon && isAbsolute(canon)) {
    // Self-referencing canonical: reuse what the browser actually got for this page.
    if (nav?.final && !nav.final.error && normUrl(canon) === normUrl(nav.final.url)) {
      canonTrace = { startUrl: canon, hops: [], final: nav.final, reused: true };
    } else {
      canonTrace = await chrome.runtime.sendMessage({ type: 'trace', url: canon.split('#')[0] });
    }
  }
  const ctx = { nav, canonTrace, tabId: tab.id };

  const panels = { overview: renderOverview, social: renderSocial, schema: renderSchema };
  for (const [id, fn] of Object.entries(panels)) {
    const before = { ...tally };
    const panel = document.getElementById(id);
    panel.replaceChildren(...fn(data, ctx));
    const errs = tally.err - before.err, warns = tally.warn - before.warn;
    const btn = document.querySelector(`#tabs button[data-tab="${id}"]`);
    if (errs || warns) btn.append(' ', h('span', { class: errs ? 'c-err' : 'c-warn' }, `(${errs || warns})`));
  }

  document.getElementById('summary').replaceChildren(
    h('span', { class: 'c-ok' }, `✓ ${tally.ok} passed`),
    h('span', { class: 'c-warn' }, `! ${tally.warn} warnings`),
    h('span', { class: 'c-err' }, `✕ ${tally.err} errors`));
})();
