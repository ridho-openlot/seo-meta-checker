// Records the redirect chain + selected response headers of every top-level
// navigation, and can trace an arbitrary URL (e.g. the canonical) on demand.

// Response headers to capture on every hop (lower-case).
const CAPTURE_HEADERS = ['x-reason', 'x-redirect-by', 'location', 'server', 'cache-control', 'x-robots-tag'];

const pickHeaders = (headers = []) => {
  const out = {};
  for (const { name, value } of headers) {
    const k = name.toLowerCase();
    if (CAPTURE_HEADERS.includes(k)) out[k] = out[k] ? out[k] + ', ' + value : value;
  }
  return out;
};

const hop = (d, extra = {}) => ({
  url: d.url,
  status: d.statusCode,
  statusLine: d.statusLine || '',
  headers: pickHeaders(d.responseHeaders),
  ...extra,
});

// ---------- Tab navigations ----------
const navs = {}; // tabId -> record (in memory; persisted to storage.session)
const key = (tabId) => 'nav_' + tabId;
const save = (tabId) => chrome.storage.session.set({ [key(tabId)]: navs[tabId] });

function navFor(d) {
  let n = navs[d.tabId];
  if (!n || n.requestId !== d.requestId) {
    n = navs[d.tabId] = { requestId: d.requestId, startUrl: d.url, hops: [], final: null, ts: Date.now() };
  }
  return n;
}

const tabFilter = { urls: ['<all_urls>'], types: ['main_frame'] };

chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (d.tabId >= 0) navFor(d);
}, tabFilter);

chrome.webRequest.onBeforeRedirect.addListener((d) => {
  if (d.tabId < 0) return;
  navFor(d).hops.push(hop(d, { redirectUrl: d.redirectUrl }));
  save(d.tabId);
}, tabFilter, ['responseHeaders']);

chrome.webRequest.onCompleted.addListener((d) => {
  if (d.tabId < 0) return;
  navFor(d).final = hop(d, { fromCache: d.fromCache });
  save(d.tabId);
}, tabFilter, ['responseHeaders']);

chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (d.tabId < 0 || d.error === 'net::ERR_ABORTED') return;
  navFor(d).final = { url: d.url, status: 0, statusLine: '', headers: {}, error: d.error };
  save(d.tabId);
}, tabFilter);

chrome.tabs.onRemoved.addListener((tabId) => {
  delete navs[tabId];
  chrome.storage.session.remove(key(tabId));
});

// ---------- On-demand trace (requests made by this worker have tabId -1) ----------
const traces = {}; // requestId -> hops[]
const pendingByUrl = {}; // url -> hops[] waiting to be bound to a requestId
const bgFilter = { urls: ['<all_urls>'], tabId: -1 };

chrome.webRequest.onBeforeRequest.addListener((d) => {
  if (!traces[d.requestId] && pendingByUrl[d.url]) {
    traces[d.requestId] = pendingByUrl[d.url];
    delete pendingByUrl[d.url];
  }
}, bgFilter);

chrome.webRequest.onBeforeRedirect.addListener((d) => {
  traces[d.requestId]?.push(hop(d, { redirectUrl: d.redirectUrl }));
}, bgFilter, ['responseHeaders']);

async function trace(url) {
  const hops = [];
  pendingByUrl[url] = hops;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10000);
  try {
    const res = await fetch(url, { cache: 'no-store', credentials: 'include', redirect: 'follow', signal: ctrl.signal });
    const headers = {};
    for (const k of CAPTURE_HEADERS) { const v = res.headers.get(k); if (v != null) headers[k] = v; }
    ctrl.abort(); // headers are all we need
    await new Promise((r) => setTimeout(r, 30)); // let late redirect events land
    return { startUrl: url, hops, final: { url: res.url, status: res.status, statusLine: res.statusText, headers } };
  } catch (e) {
    return { startUrl: url, hops, final: { url, status: 0, headers: {}, error: e.name === 'AbortError' ? 'Timed out' : e.message } };
  } finally {
    clearTimeout(timer);
    delete pendingByUrl[url];
    for (const [id, h] of Object.entries(traces)) if (h === hops) delete traces[id];
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type === 'getNav') {
    const k = key(msg.tabId);
    if (navs[msg.tabId]) reply(navs[msg.tabId]);
    else chrome.storage.session.get(k).then((s) => reply(s[k] || null));
    return true;
  }
  if (msg.type === 'trace') {
    trace(msg.url).then(reply);
    return true;
  }
});
