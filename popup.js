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

// ---------- Robots ----------
const VALUE_DIRECTIVES = ['max-snippet', 'max-image-preview', 'max-video-preview', 'unavailable_after'];
const GOOGLE_AGENTS = ['*', 'googlebot'];

// Parse a robots directive string into [{agent, directive, value}].
// Header values may carry a user-agent prefix: "googlebot: noindex, otherbot: nofollow".
function parseRobots(content, agent = '*') {
  const out = [];
  for (let tok of (content || '').split(',')) {
    tok = tok.trim();
    if (!tok) continue;
    const m = tok.match(/^([^:]+):\s*(.*)$/);
    if (m && !VALUE_DIRECTIVES.includes(m[1].trim().toLowerCase())) {
      agent = m[1].trim().toLowerCase();
      tok = m[2].trim();
      if (!tok) continue;
    }
    const [dir, ...rest] = tok.split(':');
    out.push({ agent, directive: dir.trim().toLowerCase(), value: rest.join(':').trim() || null });
  }
  return out;
}

function robotsBadges(list) {
  const cls = (d) => (['noindex', 'nofollow', 'none'].includes(d) ? 'b-err'
    : ['index', 'follow', 'all'].includes(d) ? 'b-ok' : '');
  return h('div', {}, list.map((r) => h('span', { class: 'badge ' + cls(r.directive) },
    (r.agent !== '*' ? r.agent + ': ' : '') + r.directive + (r.value ? ':' + r.value : ''))));
}

function robotsCard(d, ctx) {
  const msgs = [];
  const rows = [];
  const all = [];

  d.robots.forEach((m) => {
    const parsed = parseRobots(m.content, m.name === 'robots' ? '*' : m.name);
    all.push(...parsed);
    rows.push([`<meta name="${m.name}">`, h('div', {}, m.content || '(empty)', robotsBadges(parsed))]);
    if (!m.inHead) msgs.push(['warn', `<meta name="${m.name}"> is outside <head> — may be ignored`]);
    if (!m.content) msgs.push(['warn', `<meta name="${m.name}"> has no content`]);
  });

  const headerVal = ctx.nav?.final?.headers?.['x-robots-tag'];
  const headerParsed = headerVal ? parseRobots(headerVal) : [];
  if (headerVal) {
    all.push(...headerParsed);
    rows.push(['X-Robots-Tag header', h('div', {}, headerVal, robotsBadges(headerParsed))]);
  }

  // Effective result for Google: the most restrictive directive wins.
  const g = all.filter((r) => GOOGLE_AGENTS.includes(r.agent));
  const has = (x) => g.some((r) => r.directive === x);
  const noindex = has('noindex') || has('none');
  const nofollow = has('nofollow') || has('none');
  const effective = `${noindex ? 'noindex' : 'index'}, ${nofollow ? 'nofollow' : 'follow'}`;

  if (noindex) {
    const fromHeader = headerParsed.some((r) => GOOGLE_AGENTS.includes(r.agent) && ['noindex', 'none'].includes(r.directive));
    msgs.push(['err', `noindex — Google will drop this page from search${fromHeader ? ' (set by X-Robots-Tag header)' : ''}`]);
  }
  if (nofollow) msgs.push(['warn', 'nofollow — Google won\'t follow links on this page']);
  if (has('index') && noindex) msgs.push(['warn', 'Conflicting index and noindex — noindex wins']);
  if (has('follow') && nofollow) msgs.push(['warn', 'Conflicting follow and nofollow — nofollow wins']);
  if (has('nosnippet')) msgs.push(['warn', 'nosnippet — no text snippet in search results']);
  if (g.some((r) => r.directive === 'max-snippet' && r.value === '0')) msgs.push(['warn', 'max-snippet:0 — no text snippet in search results']);
  if (has('noimageindex')) msgs.push(['warn', 'noimageindex — images won\'t be indexed']);
  const ua = g.find((r) => r.directive === 'unavailable_after');
  if (ua) msgs.push(['warn', `unavailable_after: ${ua.value} — removed from search after this date`]);

  const others = [...new Set(all.filter((r) => !GOOGLE_AGENTS.includes(r.agent) && ['noindex', 'none'].includes(r.directive)).map((r) => r.agent))];
  if (others.length) msgs.push(['warn', `noindex for other crawlers: ${others.join(', ')}`]);

  if (!all.length) msgs.push(['ok', 'No robots meta or X-Robots-Tag — defaults to index, follow']);
  else if (!noindex && !nofollow) msgs.push(['ok', 'Indexable and followable']);
  if (!ctx.nav?.final) msgs.push(['warn', 'X-Robots-Tag header not checked — reload the page to capture headers']);

  return card({
    title: 'Robots',
    meta: 'Google: ' + effective,
    value: effective,
    msgs,
    extra: rows.length ? kvTable(rows) : null,
  });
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
  out.push(robotsCard(d, ctx));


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

// ---------- Cache / CloudFront ----------
const CF_POPS = {
  SYD: 'Sydney', MEL: 'Melbourne', BNE: 'Brisbane', PER: 'Perth', ADL: 'Adelaide', AKL: 'Auckland',
  SIN: 'Singapore', NRT: 'Tokyo', HND: 'Tokyo', KIX: 'Osaka', HKG: 'Hong Kong', ICN: 'Seoul', TPE: 'Taipei',
  CGK: 'Jakarta', KUL: 'Kuala Lumpur', BKK: 'Bangkok', MNL: 'Manila', BOM: 'Mumbai', DEL: 'Delhi',
  LAX: 'Los Angeles', SFO: 'San Francisco', SEA: 'Seattle', IAD: 'Washington DC', JFK: 'New York',
  EWR: 'Newark', ORD: 'Chicago', DFW: 'Dallas', ATL: 'Atlanta', MIA: 'Miami', YVR: 'Vancouver', YTO: 'Toronto',
  LHR: 'London', FRA: 'Frankfurt', AMS: 'Amsterdam', CDG: 'Paris', DUB: 'Dublin', ARN: 'Stockholm', GRU: 'São Paulo',
};
const CACHE_HEADERS = ['age', 'cache-control', 'expires', 'date', 'last-modified', 'etag', 'vary', 'pragma', 'surrogate-control', 'cdn-cache-control'];
const ORIGIN_CACHE_HEADERS = ['x-drupal-cache', 'x-drupal-dynamic-cache', 'x-varnish', 'x-cache-hits', 'cf-cache-status', 'x-proxy-cache', 'x-fastcgi-cache', 'x-nginx-cache'];

function parseCacheControl(v) {
  const out = {};
  (v || '').split(',').forEach((p) => {
    const [k, ...rest] = p.trim().split('=');
    if (k) out[k.trim().toLowerCase()] = rest.length ? rest.join('=').trim().replace(/^"|"$/g, '') : true;
  });
  return out;
}

function fmtSecs(s) {
  s = Math.round(Math.abs(s));
  if (s < 60) return `${s}s`;
  const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return [d && `${d}d`, hr && `${hr}h`, m && `${m}m`, !d && sec && `${sec}s`].filter(Boolean).join(' ');
}

function renderCache(d, { nav, tabId }) {
  const out = [];
  const f = nav?.final;
  if (!f || f.error) {
    out.push(card({
      title: 'Response headers', neutral: true,
      msgs: [['warn', f?.error ? `Request failed: ${f.error}` : 'No response captured for this tab yet — reload the page']],
      extra: h('div', { style: 'margin-top:6px' }, reloadBtn(tabId)),
    }));
    return out;
  }
  const H = f.headers || {};
  const reloadRow = h('div', { class: 'meta', style: 'margin-top:6px' },
    f.time ? `Captured ${fmtSecs((Date.now() - f.time) / 1000)} ago · ` : '', reloadBtn(tabId));

  // CloudFront
  {
    const xc = H['x-cache'] || '';
    const isCF = /cloudfront/i.test(xc) || /cloudfront/i.test(H.via || '') || H['x-amz-cf-id'] || H['x-amz-cf-pop'];
    const msgs = [];
    const rows = [];
    if (!isCF) {
      msgs.push(['warn', 'No CloudFront headers on this response (x-cache, via, x-amz-cf-*)']);
    } else {
      const res = (xc.match(/^\s*(\w+)/) || [])[1] || '';
      const map = {
        hit: ['ok', 'Hit — served from the CloudFront edge cache'],
        refreshhit: ['ok', 'RefreshHit — edge copy was stale, origin revalidated it (304)'],
        miss: ['warn', 'Miss — fetched from origin (reload to see if the next request hits)'],
        error: ['err', 'Error — CloudFront or the origin returned an error'],
        limitexceeded: ['err', 'LimitExceeded — request blocked by a CloudFront limit'],
        redirect: ['ok', 'Redirect — CloudFront issued the redirect itself'],
        capacityexceeded: ['err', 'CapacityExceeded'],
      };
      msgs.push(map[res.toLowerCase()] || ['warn', `x-cache: ${xc || 'missing'}`]);
      const pop = H['x-amz-cf-pop'];
      const city = pop && CF_POPS[pop.slice(0, 3).toUpperCase()];
      rows.push(['x-cache', xc || null]);
      rows.push(['x-amz-cf-pop', pop ? pop + (city ? ` (${city})` : '') : null]);
      rows.push(['x-amz-cf-id', H['x-amz-cf-id'] || '—']);
      rows.push(['via', H.via || '—']);
      if (H['server-timing']) rows.push(['server-timing', H['server-timing']]);
    }
    if (f.fromCache) msgs.push(['warn', 'This response came from the browser cache — headers (and Age) may be old. Reload to fetch fresh.']);
    out.push(card({
      title: 'CloudFront', meta: isCF ? (H['x-cache'] || '').replace(/ from cloudfront/i, '') : 'not detected',
      msgs, extra: h('div', {}, rows.length ? kvTable(rows) : null, reloadRow),
    }));
  }

  // Age & TTL
  {
    const msgs = [];
    const cc = parseCacheControl(H['cache-control']);
    const age = H.age != null ? parseInt(H.age, 10) : null;
    const sMax = cc['s-maxage'] != null ? parseInt(cc['s-maxage'], 10) : null;
    const max = cc['max-age'] != null ? parseInt(cc['max-age'], 10) : null;
    const ttl = sMax ?? max;
    const rows = [
      ['Age', age != null ? `${age}s (${fmtSecs(age)})` : '— (not cached at edge, or first request)'],
      ['Shared TTL', ttl != null ? `${ttl}s (${fmtSecs(ttl)}) from ${sMax != null ? 's-maxage' : 'max-age'}` : '—'],
      ['Browser TTL', max != null ? `${max}s (${fmtSecs(max)})` : '—'],
    ];
    if (ttl != null && age != null) {
      const left = ttl - age;
      rows.push(['Edge TTL left', left >= 0 ? `${fmtSecs(left)}` : `expired ${fmtSecs(left)} ago`]);
      if (left < 0) msgs.push(['warn', 'Age exceeds TTL — copy is stale (stale-while-revalidate, or CloudFront min TTL overrides)']);
      else msgs.push(['ok', `Cached at edge for ${fmtSecs(age)}, ${fmtSecs(left)} remaining`]);
    } else if (age != null) {
      msgs.push(['ok', `Cached at edge for ${fmtSecs(age)} (TTL set by CloudFront policy)`]);
    } else {
      msgs.push(['warn', 'No Age header — response was not served from a shared cache']);
    }
    if (H.date) {
      const skew = (f.time - Date.parse(H.date)) / 1000;
      if (Math.abs(skew) > 120) rows.push(['Date', `${H.date} (${fmtSecs(skew)} ${skew > 0 ? 'old' : 'ahead'})`]);
    }
    out.push(card({ title: 'Age & TTL', meta: age != null ? `Age ${fmtSecs(age)}` : 'no Age', msgs, extra: kvTable(rows) }));
  }

  // Cache-Control & friends
  {
    const msgs = [];
    const raw = H['cache-control'];
    const cc = parseCacheControl(raw);
    if (!raw) msgs.push(['warn', 'No Cache-Control — CloudFront falls back to the distribution default TTL']);
    if (cc['no-store']) msgs.push(['warn', 'no-store — CloudFront will not cache this (unless min TTL > 0)']);
    if (cc.private) msgs.push(['warn', 'private — shared caches like CloudFront should not store this']);
    if (cc['no-cache']) msgs.push(['warn', 'no-cache — every request is revalidated with origin']);
    if (cc['max-age'] === '0' && !cc['s-maxage']) msgs.push(['warn', 'max-age=0 with no s-maxage — not cached at the edge']);
    if (cc['stale-while-revalidate']) msgs.push(['ok', `stale-while-revalidate=${cc['stale-while-revalidate']}s`]);
    if (cc['stale-if-error']) msgs.push(['ok', `stale-if-error=${cc['stale-if-error']}s`]);
    const vary = (H.vary || '').toLowerCase();
    if (/\*|cookie|user-agent/.test(vary)) msgs.push(['warn', `Vary: ${H.vary} — splits the cache and lowers the hit ratio`]);
    if (H['set-cookie']) msgs.push(['warn', 'Response sets a cookie']);
    if (raw && !msgs.length) msgs.push(['ok', 'Cacheable']);

    const ccRow = raw ? h('div', {}, raw, h('div', {}, Object.entries(cc).map(([k, v]) =>
      h('span', { class: 'badge ' + (['no-store', 'private', 'no-cache'].includes(k) ? 'b-err' : ['public', 's-maxage', 'max-age'].includes(k) ? 'b-ok' : '') },
        v === true ? k : `${k}=${v}`)))) : null;
    const rows = [['cache-control', ccRow]];
    CACHE_HEADERS.filter((k) => !['cache-control', 'age'].includes(k) && H[k]).forEach((k) => rows.push([k, H[k]]));
    out.push(card({ title: 'Cache headers', msgs, extra: kvTable(rows), copy: CACHE_HEADERS.filter((k) => H[k]).map((k) => `${k}: ${H[k]}`).join('\n') }));
  }

  // Origin cache (Drupal, Varnish, etc.)
  {
    const present = ORIGIN_CACHE_HEADERS.filter((k) => H[k]);
    if (present.length) {
      out.push(card({
        title: 'Origin cache', neutral: true,
        msgs: present.map((k) => [/miss|uncacheable|bypass/i.test(H[k]) ? 'warn' : 'ok', `${k}: ${H[k]}`]),
      }));
    }
  }

  // All headers
  {
    const entries = Object.entries(H).sort(([a], [b]) => a.localeCompare(b));
    out.push(card({
      title: 'All response headers', neutral: true, meta: `${entries.length} · ${f.status} ${f.url}`,
      copy: entries.map(([k, v]) => `${k}: ${v}`).join('\n'),
      extra: h('details', {}, h('summary', {}, 'Show all'), kvTable(entries)),
    }));
  }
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

  const panels = { overview: renderOverview, social: renderSocial, schema: renderSchema, cache: renderCache };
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
