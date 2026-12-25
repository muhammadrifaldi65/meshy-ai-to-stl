const SESSION_KEY = "tabMeshyState";
const ORIGIN_TTL_MS = 30 * 60 * 1000;
const MAX_DETAIL_ENTRIES = 20;
const MAX_ALL_ENTRIES = 50;
const MAX_ORIGIN_ENTRIES = 30;
const ROUTE_RACE_WINDOW_MS = 1500;

const VOLATILE_PARAMS = new Set([
  "expires",
  "signature",
  "policy",
  "key-pair-id",
  "token",
  "auth",
  "sig",
  "se",
  "sp",
  "sv",
  "sr",
  "st",
  "skoid",
  "sktid",
  "skt",
  "ske",
  "sks",
  "skv",
  "t",
  "_",
  "timestamp",
  "cachebust",
]);

function stripHash(url) {
  return String(url || "").split("#")[0];
}

function originOf(url) {
  if (!url || typeof url !== "string") return "";
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

function pathnameOf(url) {
  if (!url || typeof url !== "string") return "";
  try {
    return new URL(url).pathname;
  } catch {
    return "";
  }
}

function isMeshyUrl(url) {
  if (!url || typeof url !== "string") return false;
  const clean = stripHash(url);
  if (/\.(?:meshy|glb)(?:$|[?&])/i.test(clean) || clean.includes("misc/cdn-models")) {
    return true;
  }
  try {
    const decoded = decodeURIComponent(clean);
    return /\.(?:meshy|glb)(?:$|[?&])/i.test(decoded) || decoded.includes("misc/cdn-models");
  } catch {
    return false;
  }
}

function hasModelHeaders(responseHeaders) {
  if (!Array.isArray(responseHeaders)) return false;
  for (const header of responseHeaders) {
    const name = String(header?.name || "").toLowerCase();
    const value = String(header?.value || "");
    if (name === "content-type" && /model\/gltf-binary/i.test(value)) {
      return true;
    }
    if (name === "content-disposition" && /\.(?:meshy|glb)(?:["';\s]|$)/i.test(value)) {
      return true;
    }
  }
  return false;
}

function canonicalModelKey(url) {
  const clean = stripHash(url);
  try {
    const u = new URL(clean);
    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const lower = k.toLowerCase();
      if (VOLATILE_PARAMS.has(lower) || lower.startsWith("x-amz-")) continue;
      kept.push([k, v]);
    }
    kept.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
    const qs = kept.length
      ? `?${kept.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`
      : "";
    return `${u.origin}${u.pathname}${qs}`;
  } catch {
    return clean;
  }
}

function extractModelId(url) {
  if (!url || typeof url !== "string") return "";
  const clean = stripHash(url);
  let target = clean;
  try {
    const u = new URL(clean);
    target = `${u.pathname}${u.search}`;

    const uuidMatch = target.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch) return uuidMatch[0].toLowerCase();

    const pathMatch = u.pathname.match(
      /(?:tasks|models|assets|3d-models|rigging|animations|cdn-models)\/([a-zA-Z0-9_-]{8,})/i
    );
    if (pathMatch) return pathMatch[1].toLowerCase();

    for (const param of ["taskId", "modelId", "assetId", "id"]) {
      const val = u.searchParams.get(param);
      if (val && val.length >= 6) return val.toLowerCase();
    }
  } catch {
    const uuidMatch = clean.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuidMatch) return uuidMatch[0].toLowerCase();
  }
  return "";
}

function createEmptyTabState(pageUrl = "", now = Date.now()) {
  return {
    pageUrl: stripHash(pageUrl),
    pageTitle: "",
    detailLabel: "",
    contextId: 1,
    contextStartedAt: now,
    lastClickAt: 0,
    lastClickId: 0,
    lastClickLabel: "",
    detailEntries: [],
    allEntries: [],
  };
}

function normalizeTabState(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") {
    return createEmptyTabState("", now);
  }
  // Migrate v0.4.0 shape ({ pageUrl, entries }) seamlessly.
  const legacyEntries = Array.isArray(raw.entries) ? raw.entries : null;
  const allEntries = Array.isArray(raw.allEntries)
    ? raw.allEntries
    : legacyEntries
      ? legacyEntries.slice(0, MAX_ALL_ENTRIES)
      : [];
  const detailEntries = Array.isArray(raw.detailEntries)
    ? raw.detailEntries
    : legacyEntries
      ? legacyEntries.slice(0, MAX_DETAIL_ENTRIES)
      : [];

  return {
    pageUrl: typeof raw.pageUrl === "string" ? stripHash(raw.pageUrl) : "",
    pageTitle: typeof raw.pageTitle === "string" ? raw.pageTitle : "",
    detailLabel: typeof raw.detailLabel === "string" ? raw.detailLabel : "",
    contextId: typeof raw.contextId === "number" ? raw.contextId : 1,
    contextStartedAt: typeof raw.contextStartedAt === "number" ? raw.contextStartedAt : now,
    lastClickAt: typeof raw.lastClickAt === "number" ? raw.lastClickAt : 0,
    lastClickId: typeof raw.lastClickId === "number" ? raw.lastClickId : 0,
    lastClickLabel: typeof raw.lastClickLabel === "string" ? raw.lastClickLabel : "",
    detailEntries,
    allEntries,
  };
}

let cachedState = null;
let queue = Promise.resolve();

function createEmptyState() {
  return { tabs: {}, origins: {} };
}

async function ensureState() {
  if (cachedState !== null) return cachedState;
  try {
    const stored = await chrome.storage.session.get(SESSION_KEY);
    const raw = stored?.[SESSION_KEY];
    cachedState = raw && typeof raw === "object"
      ? {
          tabs: raw.tabs && typeof raw.tabs === "object" ? raw.tabs : {},
          origins: raw.origins && typeof raw.origins === "object" ? raw.origins : {},
        }
      : createEmptyState();
  } catch {
    cachedState = createEmptyState();
  }
  return cachedState;
}

function withState(fn) {
  const run = queue.then(async () => {
    const state = await ensureState();
    const result = await fn(state);
    try {
      await chrome.storage.session.set({ [SESSION_KEY]: state });
    } catch {
      // Keep in-memory state even if session storage write fails.
    }
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

function readState(fn) {
  const run = queue.then(async () => {
    const state = await ensureState();
    return fn(state);
  });
  queue = run.catch(() => {});
  return run;
}

function upsertModelEntry(list, entry, maxCount) {
  const existingIndex = list.findIndex((item) => item.key === entry.key);
  let changed = true;
  if (existingIndex !== -1) {
    changed = list[existingIndex].url !== entry.url;
    list.splice(existingIndex, 1);
  }
  list.unshift(entry);
  if (list.length > maxCount) {
    list.length = maxCount;
  }
  return changed;
}

function pruneOriginEntries(list, now) {
  const cutoff = now - ORIGIN_TTL_MS;
  return list.filter((item) => item && typeof item.foundAt === "number" && item.foundAt >= cutoff);
}

function updateBadge(tabId, count) {
  if (tabId === undefined || tabId < 0) return;
  try {
    const text = count > 0 ? String(count) : "";
    const p1 = chrome.action?.setBadgeText?.({ tabId, text });
    if (p1 && typeof p1.catch === "function") p1.catch(() => {});
    if (count > 0) {
      const p2 = chrome.action?.setBadgeBackgroundColor?.({ tabId, color: "#176b87" });
      if (p2 && typeof p2.catch === "function") p2.catch(() => {});
    }
  } catch {
    // Ignore if action badge API is unavailable or tab closed.
  }
}

function recordRequest(tabId, url, initiatorUrl, pageUrl, source = "webRequest", pageTitle = "", force = false) {
  if (!force && !isMeshyUrl(url)) return;
  const cleanPageUrl = stripHash(pageUrl);

  withState((state) => {
    const now = Date.now();
    const key = canonicalModelKey(url);
    const modelId = extractModelId(url);

    // Worker / detached requests ONLY go into origin cache.
    if (tabId < 0) {
      const origin = originOf(initiatorUrl) || originOf(cleanPageUrl);
      if (!origin) return { changed: false, badgeCount: null };
      const existing = Array.isArray(state.origins[origin])
        ? pruneOriginEntries(state.origins[origin], now)
        : [];
      const changed = upsertModelEntry(
        existing,
        { key, url, foundAt: now, pageUrl: cleanPageUrl, modelId, forced: Boolean(force) },
        MAX_ORIGIN_ENTRIES
      );
      state.origins[origin] = existing;
      return { changed, badgeCount: null };
    }

    const tabKey = String(tabId);
    const tab = normalizeTabState(state.tabs[tabKey], now);
    state.tabs[tabKey] = tab;

    if (pageTitle) tab.pageTitle = pageTitle;
    if (!tab.pageUrl && cleanPageUrl) tab.pageUrl = cleanPageUrl;

    const entry = {
      key,
      url,
      foundAt: now,
      pageUrl: cleanPageUrl || tab.pageUrl,
      modelId,
      contextId: tab.contextId,
      clickId: tab.lastClickId,
      label: tab.lastClickLabel || "",
      forced: Boolean(force),
    };

    let changed = upsertModelEntry(tab.allEntries, { ...entry }, MAX_ALL_ENTRIES);

    // Passive DOM/HTML scraping only populates allEntries, never active detailEntries.
    if (source !== "dom") {
      const pageModelId = extractModelId(tab.pageUrl);
      const latestDetail = tab.detailEntries[0];

      if (tab.detailEntries.length === 0) {
        tab.detailEntries = [entry];
        tab.detailLabel = tab.lastClickLabel || tab.pageTitle || tab.detailLabel;
        changed = true;
      } else if (tab.detailEntries.some((item) => item.key === entry.key)) {
        if (upsertModelEntry(tab.detailEntries, entry, MAX_DETAIL_ENTRIES)) {
          changed = true;
        }
      } else if (entry.modelId && tab.detailEntries.some((item) => item.modelId && item.modelId === entry.modelId)) {
        // Same model UUID (e.g., base + rigged variant of the same model).
        if (upsertModelEntry(tab.detailEntries, entry, MAX_DETAIL_ENTRIES)) {
          changed = true;
        }
      } else if (pageModelId && entry.modelId && entry.modelId === pageModelId) {
        if (upsertModelEntry(tab.detailEntries, entry, MAX_DETAIL_ENTRIES)) {
          changed = true;
        }
      } else if (
        latestDetail &&
        tab.lastClickId > (latestDetail.clickId || 0) &&
        tab.lastClickAt > (latestDetail.foundAt || 0)
      ) {
        // New user click triggered a different model -> replace detailEntries cleanly.
        tab.detailEntries = [entry];
        tab.detailLabel = tab.lastClickLabel || tab.pageTitle || "";
        changed = true;
      } else {
        if (upsertModelEntry(tab.detailEntries, entry, MAX_DETAIL_ENTRIES)) {
          changed = true;
        }
      }
    }

    return { changed, badgeCount: tab.detailEntries.length };
  })
    .then(({ changed, badgeCount }) => {
      if (badgeCount !== null) updateBadge(tabId, badgeCount);
      if (changed) {
        chrome.runtime.sendMessage({ type: "meshy-urls-updated", tabId }).catch(() => {});
      }
    })
    .catch(() => {});
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.type === "main_frame" && details.tabId >= 0) {
      const tabKey = String(details.tabId);
      const nextPageUrl = stripHash(details.url);
      let badgeCount = 0;

      withState((state) => {
        const now = Date.now();
        const current = state.tabs[tabKey] ? normalizeTabState(state.tabs[tabKey], now) : null;
        if (current && current.pageUrl && current.pageUrl !== nextPageUrl) {
          state.tabs[tabKey] = createEmptyTabState(nextPageUrl, now);
          badgeCount = 0;
        } else if (!current) {
          state.tabs[tabKey] = createEmptyTabState(nextPageUrl, now);
          badgeCount = 0;
        } else {
          // Same-page refresh: keep detailEntries and allEntries so cached models don't vanish.
          current.pageUrl = nextPageUrl;
          state.tabs[tabKey] = current;
          badgeCount = current.detailEntries.length;
        }
        return badgeCount;
      })
        .then((count) => {
          updateBadge(details.tabId, count);
        })
        .catch(() => {});
      return;
    }

    if (isMeshyUrl(details.url)) {
      recordRequest(details.tabId, details.url, details.initiator || details.documentUrl || "", "", "webRequest", "");
    }
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onBeforeRedirect.addListener(
  (details) => {
    if (isMeshyUrl(details.redirectUrl)) {
      recordRequest(
        details.tabId,
        details.redirectUrl,
        details.initiator || details.documentUrl || "",
        "",
        "webRequest",
        ""
      );
    }
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (isMeshyUrl(details.url)) {
      recordRequest(details.tabId, details.url, details.initiator || details.documentUrl || "", "", "webRequest", "");
    }
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (hasModelHeaders(details.responseHeaders)) {
      recordRequest(
        details.tabId,
        details.url,
        details.initiator || details.documentUrl || "",
        "",
        "webRequest",
        "",
        true
      );
    }
  },
  { urls: ["<all_urls>"] },
  ["responseHeaders"]
);

chrome.tabs.onRemoved.addListener((tabId) => {
  const tabKey = String(tabId);
  withState((state) => {
    delete state.tabs[tabKey];
  }).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "remember-meshy-url") {
    const tabId = sender.tab?.id ?? -1;
    const pageUrl = message.pageUrl || sender.tab?.url || "";
    const initiatorUrl = sender.tab?.url || pageUrl;
    const source = message.source || "resource";
    const pageTitle = message.title || sender.tab?.title || "";
    const force = Boolean(message.force);
    recordRequest(tabId, message.url, initiatorUrl, pageUrl, source, pageTitle, force);
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "meshy-user-click") {
    const tabId = sender.tab?.id ?? -1;
    if (tabId < 0) {
      sendResponse({ ok: false });
      return;
    }
    const tabKey = String(tabId);
    withState((state) => {
      const now = Date.now();
      const tab = normalizeTabState(state.tabs[tabKey], now);
      tab.lastClickId += 1;
      tab.lastClickAt = typeof message.at === "number" ? message.at : now;
      tab.lastClickLabel = typeof message.label === "string" ? message.label : "";
      if (message.title) tab.pageTitle = message.title;
      if (!tab.pageUrl && message.pageUrl) tab.pageUrl = stripHash(message.pageUrl);
      state.tabs[tabKey] = tab;
    }).catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "meshy-route-changed") {
    const tabId = sender.tab?.id ?? -1;
    if (tabId < 0) {
      sendResponse({ ok: false });
      return;
    }
    const tabKey = String(tabId);
    const nextPageUrl = stripHash(message.pageUrl || sender.tab?.url || "");
    const nextTitle = typeof message.title === "string" ? message.title : "";

    withState((state) => {
      const now = Date.now();
      const tab = normalizeTabState(state.tabs[tabKey], now);

      const samePathAndModel =
        Boolean(tab.pageUrl) &&
        pathnameOf(tab.pageUrl) === pathnameOf(nextPageUrl) &&
        extractModelId(tab.pageUrl) === extractModelId(nextPageUrl);

      if (tab.pageUrl === nextPageUrl || samePathAndModel) {
        tab.pageUrl = nextPageUrl;
        if (nextTitle) tab.pageTitle = nextTitle;
        state.tabs[tabKey] = tab;
        return { changed: false, badgeCount: tab.detailEntries.length };
      }

      tab.contextId += 1;
      tab.pageUrl = nextPageUrl;
      tab.pageTitle = nextTitle;
      tab.contextStartedAt = now;
      tab.detailLabel = nextTitle || tab.lastClickLabel || "";

      const nextModelId = extractModelId(nextPageUrl);
      const keptByKey = new Map();

      // Race-condition guard: keep entries fetched right after the click before pushState fired,
      // unless the entry explicitly belongs to a different model ID than the destination route.
      for (const entry of tab.detailEntries) {
        if (!entry?.url) continue;
        const conflictsWithDest = nextModelId && entry.modelId && entry.modelId !== nextModelId;
        const arrivedRightBeforeRoute =
          !conflictsWithDest &&
          now - (entry.foundAt || 0) <= ROUTE_RACE_WINDOW_MS &&
          tab.lastClickAt > 0 &&
          (entry.foundAt || 0) >= tab.lastClickAt;
        if (arrivedRightBeforeRoute) {
          keptByKey.set(entry.key, entry);
        }
      }

      // Restore cached entries matching the destination pageUrl or modelId.
      for (const entry of tab.allEntries) {
        if (!entry?.url) continue;
        const samePage = nextPageUrl && entry.pageUrl === nextPageUrl;
        const sameModel = nextModelId && entry.modelId && entry.modelId === nextModelId;
        if (samePage || sameModel) {
          const prev = keptByKey.get(entry.key);
          if (!prev || (entry.foundAt || 0) >= (prev.foundAt || 0)) {
            keptByKey.set(entry.key, entry);
          }
        }
      }

      tab.detailEntries = [...keptByKey.values()]
        .sort((a, b) => (b.foundAt || 0) - (a.foundAt || 0))
        .slice(0, MAX_DETAIL_ENTRIES);

      state.tabs[tabKey] = tab;
      return { changed: true, badgeCount: tab.detailEntries.length };
    })
      .then(({ changed, badgeCount }) => {
        updateBadge(tabId, badgeCount);
        if (changed) {
          chrome.runtime.sendMessage({ type: "meshy-urls-updated", tabId }).catch(() => {});
        }
      })
      .catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  if (message?.type === "get-meshy-requests") {
    readState((state) => {
      const now = Date.now();
      const tab =
        message.tabId !== undefined && message.tabId >= 0 && state.tabs[String(message.tabId)]
          ? normalizeTabState(state.tabs[String(message.tabId)], now)
          : null;

      const origin = originOf(message.tabUrl || tab?.pageUrl || "");
      const recentOriginEntries =
        origin && Array.isArray(state.origins[origin])
          ? pruneOriginEntries(state.origins[origin], now)
          : [];

      const dedupeSort = (items, limit) => {
        const byKey = new Map();
        for (const item of items) {
          if (!item?.url || (!item.forced && !isMeshyUrl(item.url))) continue;
          const key = item.key || canonicalModelKey(item.url);
          const prev = byKey.get(key);
          if (!prev || (item.foundAt || 0) >= (prev.foundAt || 0)) {
            byKey.set(key, { key, url: item.url, foundAt: item.foundAt || 0 });
          }
        }
        return [...byKey.values()]
          .sort((a, b) => (b.foundAt || 0) - (a.foundAt || 0))
          .slice(0, limit)
          .map((item) => item.url);
      };

      let detailOriginEntries = [];
      if (tab) {
        detailOriginEntries = recentOriginEntries.filter(
          (item) => (item.foundAt || 0) >= tab.contextStartedAt
        );
      } else if (recentOriginEntries.length > 0) {
        const sortedOrigin = [...recentOriginEntries].sort(
          (a, b) => (b.foundAt || 0) - (a.foundAt || 0)
        );
        const newest = sortedOrigin[0];
        const latestAt = newest.foundAt || 0;
        const newestModelId = newest.modelId || extractModelId(newest.url);
        detailOriginEntries = sortedOrigin.filter(
          (item) =>
            (item.foundAt || 0) >= latestAt - 3000 ||
            (newestModelId && (item.modelId || extractModelId(item.url)) === newestModelId)
        );
      }

      const detailLinks = dedupeSort(
        [...(tab?.detailEntries || []), ...detailOriginEntries],
        MAX_DETAIL_ENTRIES
      );
      const allLinks = dedupeSort(
        [...(tab?.allEntries || []), ...recentOriginEntries],
        MAX_ALL_ENTRIES
      );

      sendResponse({
        links: allLinks,
        detailLinks,
        allLinks,
        detailLabel: tab?.detailLabel || tab?.pageTitle || "",
        pageTitle: tab?.pageTitle || "",
      });
    }).catch(() => {
      sendResponse({ links: [], detailLinks: [], allLinks: [], detailLabel: "", pageTitle: "" });
    });
    return true;
  }
});
