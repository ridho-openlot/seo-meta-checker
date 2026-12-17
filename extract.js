// Injected into the active tab. Must be self-contained: it is serialised by
// chrome.scripting.executeScript and runs in the page's isolated world.
function extractSeoData() {
  const attr = (el, name) => (el && el.getAttribute(name) != null ? el.getAttribute(name).trim() : null);
  const abs = (href) => {
    try { return new URL(href, document.baseURI).href; } catch { return href; }
  };

  // Canonical
  const canonicalEls = [...document.querySelectorAll('link[rel~="canonical" i]')];
  const canonicals = canonicalEls.map((el) => ({
    raw: attr(el, 'href'),
    resolved: attr(el, 'href') ? abs(attr(el, 'href')) : null,
    inHead: !!el.closest('head'),
  }));

  // Title
  const titleEls = [...document.querySelectorAll('title')];
  const titles = titleEls.map((el) => ({ text: el.textContent.trim(), inHead: !!el.closest('head') }));

  // Meta description
  const descEls = [...document.querySelectorAll('meta[name="description" i]')];
  const descriptions = descEls.map((el) => attr(el, 'content'));

  // Robots
  const ROBOT_NAMES = /^(robots|googlebot(-news|-image|-video)?|google-extended|bingbot|msnbot|slurp|yandex|duckduckbot|baiduspider|applebot|gptbot)$/i;
  const robots = [...document.querySelectorAll('meta[name]')]
    .filter((el) => ROBOT_NAMES.test(attr(el, 'name') || ''))
    .map((el) => ({ name: attr(el, 'name').toLowerCase(), content: attr(el, 'content'), inHead: !!el.closest('head') }));

  // Open Graph (property="og:*", also tolerate name="og:*")
  const og = [];
  document.querySelectorAll('meta[property^="og:" i], meta[name^="og:" i]').forEach((el) => {
    og.push({ key: (attr(el, 'property') || attr(el, 'name')).toLowerCase(), value: attr(el, 'content') });
  });

  // Twitter cards
  const twitter = [];
  document.querySelectorAll('meta[name^="twitter:" i], meta[property^="twitter:" i]').forEach((el) => {
    twitter.push({ key: (attr(el, 'name') || attr(el, 'property')).toLowerCase(), value: attr(el, 'content') });
  });

  // JSON-LD
  const jsonld = [...document.querySelectorAll('script[type="application/ld+json" i]')].map((el, i) => {
    const raw = el.textContent;
    try {
      return { index: i, ok: true, data: JSON.parse(raw) };
    } catch (e) {
      return { index: i, ok: false, error: e.message, raw: raw.slice(0, 2000) };
    }
  });

  // Microdata (top-level itemscopes only)
  const microdata = [...document.querySelectorAll('[itemscope]:not([itemprop])')].map((el) => {
    const props = {};
    el.querySelectorAll('[itemprop]').forEach((p) => {
      const name = p.getAttribute('itemprop');
      const val = p.getAttribute('content') || p.getAttribute('href') || p.getAttribute('src') ||
        (p.hasAttribute('itemscope') ? '[item: ' + (p.getAttribute('itemtype') || '?') + ']' : p.textContent.trim().slice(0, 120));
      (props[name] = props[name] || []).push(val);
    });
    return { type: el.getAttribute('itemtype') || '(no itemtype)', props };
  });

  // RDFa (just types)
  const rdfa = [...document.querySelectorAll('[typeof]')].map((el) => el.getAttribute('typeof'));

  const h1s = [...document.querySelectorAll('h1')].map((h) => h.textContent.trim().replace(/\s+/g, ' ').slice(0, 200));

  const metaRefresh = [...document.querySelectorAll('meta[http-equiv="refresh" i]')].map((el) => attr(el, 'content'));

  return {
    url: location.href,
    metaRefresh,
    lang: document.documentElement.getAttribute('lang'),
    canonicals,
    titles,
    descriptions,
    robots,
    og,
    twitter,
    jsonld,
    microdata,
    rdfa,
    h1s,
  };
}
