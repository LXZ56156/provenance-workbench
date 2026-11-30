/* Runs inside the Edge page through agent-browser eval --stdin.
 * window.__CATALOG_CONFIG__:
 *   { site, startUrl, pageUrlTemplate, pageParam, maxPages,
 *     linkIncludes, cardSelector, titleSelector, modelsSelector,
 *     dateSelector, runtimeSelector, descriptionSelector }
 * All selectors except cardSelector are comma-separated fallbacks.
 * Returns a JSON string with deduplicated scene entries.
 */
(async () => {
  const config = window.__CATALOG_CONFIG__ || {};
  const maxPages = Math.min(Number(config.maxPages) || 120, 600);
  const startPage = Math.max(1, Number(config.startPage) || 1);
  const endPage = Math.min(maxPages, Number(config.endPage) || maxPages);
  const pageParam = config.pageParam || 'page';
  const linkIncludes = config.linkIncludes || '/scenes/';
  const cardSelector = config.cardSelector || '.content-item-large, .content-border';
  const titleSelector = config.titleSelector || '.content-title, h1.title, h3.title, .title a, h1, h3, h2 a';
  const modelsSelector = config.modelsSelector || '.content-models a, h4.models a';
  const dateSelector = config.dateSelector || '.date';
  const runtimeSelector = config.runtimeSelector || '.total-time, .runtime';
  const descriptionSelector = config.descriptionSelector || '.content-description, .videoContent p';
  const origin = location.origin;

  const absolute = value => {
    try { return new URL(value, origin).href; } catch { return null; }
  };
  const clean = value => (value || '').replace(/\s+/g, ' ').trim();
  const textFrom = (node, selector) => {
    for (const part of selector.split(',').map(value => value.trim()).filter(Boolean)) {
      const found = node.querySelector(part);
      if (found?.textContent) return clean(found.textContent);
    }
    return null;
  };
  const textsFrom = (node, selector) => [...(node.querySelectorAll(selector) || [])]
    .map(item => clean(item.textContent)).filter(Boolean);
  const runtimeFrom = values => {
    for (const value of values) {
      const match = /(?:^|[^\d])(\d{1,3}:\d{2}(?::\d{2})?)(?:[^\d]|$)/.exec(value || '');
      if (match) return match[1];
    }
    return null;
  };

  function parseCard(card, pageNumber) {
    const anchor = card.querySelector(`a[href*="${linkIncludes}"]:not([href$="${linkIncludes.replace(/\/$/, '')}"])`);
    const href = absolute(anchor?.getAttribute('href'));
    if (!href) return null;
    const title = textFrom(card, titleSelector) || clean(anchor?.getAttribute('alt')) || null;
    const models = textsFrom(card, modelsSelector).map(name => name.replace(/[,\s]+$/, '')).filter(Boolean);
    const runtime = runtimeFrom([textFrom(card, runtimeSelector), ...textsFrom(card, runtimeSelector)]);
    const images = [...new Set([...(card.querySelectorAll('img') || [])]
      .map(img => img.currentSrc || img.src)
      .filter(src => src && !src.startsWith('data:') && !/logo|favicon/i.test(src)))];
    const slug = href.split(linkIncludes)[1]?.replace(/[?#].*$/, '') || null;
    return {
      url: href,
      slug,
      title,
      models,
      date: textFrom(card, dateSelector),
      runtime,
      description: textFrom(card, descriptionSelector),
      preview_images: images,
      catalog_page: pageNumber,
    };
  }

  function parseBangbrosPage(doc, pageNumber) {
    const out = [];
    const seen = new Set();
    for (const anchor of doc.querySelectorAll('a[href*="/video/"]')) {
      const href = absolute(anchor.getAttribute('href'));
      if (!href || seen.has(href)) continue;
      seen.add(href);
      let container = anchor;
      let dateText = null;
      let models = [];
      for (let depth = 0; depth < 6 && container?.parentElement; depth++) {
        container = container.parentElement;
        const dateEl = [...container.querySelectorAll('*')].find(el =>
          el.children.length === 0 && /^[A-Z][a-z]{2} \d{1,2}, \d{4}$/.test(clean(el.textContent)));
        const modelLinks = [...container.querySelectorAll('a[href*="/model/"]')];
        if (dateEl && modelLinks.length) {
          dateText = clean(dateEl.textContent);
          models = [...new Set(modelLinks.map(link => clean(link.textContent)).filter(Boolean))];
          break;
        }
      }
      if (!dateText) continue;
      const title = clean(anchor.getAttribute('title'))
        || clean(anchor.querySelector('img')?.getAttribute('alt'))
        || clean(anchor.textContent) || null;
      const images = [...new Set([...container.querySelectorAll('img')]
        .map(img => img.currentSrc || img.src)
        .filter(src => src && !src.startsWith('data:') && !/logo|favicon/i.test(src)))];
      const slug = href.includes('/video/')
        ? href.split('/video/')[1].replace(/[?#].*$/, '').replace(/\/$/, '') : null;
      out.push({ url: href, slug, title, models, date: dateText, runtime: null,
        description: null, preview_images: images, catalog_page: pageNumber });
    }
    return out;
  }

  function parsePage(html, pageNumber) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    if ((config.profile || '') === 'bangbros') return parseBangbrosPage(doc, pageNumber);
    const cards = [...doc.querySelectorAll(cardSelector)];
    const fromCards = cards.map(card => parseCard(card, pageNumber)).filter(Boolean);
    if (fromCards.length) return fromCards;
    return [];
  }

  function pageUrl(pageNumber) {
    if (pageNumber === 1) return config.startUrl || location.href;
    if (config.pageUrlTemplate) return config.pageUrlTemplate.replace('{page}', String(pageNumber));
    const url = new URL(config.startUrl || location.href);
    url.searchParams.set(pageParam, String(pageNumber));
    return url.href;
  }

  async function fetchPage(url) {
    let lastError = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      try {
        const response = await fetch(url, { credentials: 'include', signal: controller.signal });
        return { response, html: await response.text() };
      } catch (error) {
        lastError = error;
        await new Promise(resolve => setTimeout(resolve, 500));
      } finally {
        clearTimeout(timer);
      }
    }
    return { error: String(lastError?.message || lastError) };
  }

  const scenes = new Map();
  const pages = [];
  let emptyStreak = 0;
  let errorStreak = 0;
  let repeatedPage = false;
  for (let pageNumber = startPage; pageNumber <= endPage; pageNumber++) {
    const fetched = await fetchPage(pageUrl(pageNumber));
    if (fetched.error) {
      errorStreak++;
      pages.push({ page: pageNumber, error: fetched.error, scenes: 0, added: 0 });
      if (errorStreak >= 3) break;
      continue;
    }
    errorStreak = 0;
    const { response, html } = fetched;
    const entries = response.ok ? parsePage(html, pageNumber) : [];
    let added = 0;
    for (const entry of entries) {
      if (!scenes.has(entry.url)) { scenes.set(entry.url, entry); added++; }
    }
    pages.push({ page: pageNumber, status: response.status, bytes: html.length, scenes: entries.length, added });
    if (!entries.length) emptyStreak++; else emptyStreak = 0;
    if (pageNumber > startPage && added === 0) { repeatedPage = true; break; }
    if (emptyStreak >= 2) break;
  }

  const result = {
    site: config.site || null,
    source_url: config.startUrl || location.href,
    page_param: pageParam,
    page_url_template: config.pageUrlTemplate || null,
    pages_fetched: pages.length,
    pages,
    pagination_supported: pages.some(page => page.page > 1 && page.added > 0),
    repeated_page: repeatedPage,
    scene_count: scenes.size,
    scenes: [...scenes.values()],
    crawled_at_utc: new Date().toISOString(),
  };
  return JSON.stringify(result);
})()
