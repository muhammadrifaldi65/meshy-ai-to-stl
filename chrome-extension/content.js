(() => {
  if (window.__meshyToStlContentLoaded) return;
  window.__meshyToStlContentLoaded = true;

  const IGNORED_LABELS = new Set([
    "download",
    "share",
    "close",
    "cancel",
    "delete",
    "refresh",
    "rig",
    "rigging",
    "texture",
    "animate",
    "animation",
    "export",
    "stl",
    "obj",
    "glb",
    "fbx",
    "usdz",
    "edit",
    "back",
    "copy",
    "like",
    "save",
    "more",
    "preview",
    "open",
    "view",
    "ok",
    "yes",
    "no",
    "confirm",
  ]);

  function isMeshyUrl(value) {
    if (!value || typeof value !== "string") return false;
    const clean = value.split("#")[0];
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

  const discovered = new Map();

  function rememberUrl(rawUrl, source = "resource", force = false) {
    if (!rawUrl || typeof rawUrl !== "string") return;
    try {
      const resolved = new URL(rawUrl, location.href).href;
      if (!force && !isMeshyUrl(resolved)) return;
      const prev = discovered.get(resolved);
      const nextForce = Boolean(force || prev?.force);
      const nextSource =
        prev?.source === "live" && source !== "live"
          ? "live"
          : prev?.source === "resource" && source === "dom"
            ? "resource"
            : source;
      if (prev && prev.source === nextSource && prev.force === nextForce) return;
      discovered.set(resolved, { source: nextSource, force: nextForce });

      chrome.runtime.sendMessage({
        type: "remember-meshy-url",
        url: resolved,
        pageUrl: location.href,
        title: document.title || "",
        source: nextSource,
        force: nextForce,
      }).catch(() => {});
    } catch {
      // Ignore invalid or script-only URLs.
    }
  }

  function cleanLabelCandidate(raw) {
    if (!raw || typeof raw !== "string") return "";
    const text = raw.replace(/\s+/g, " ").trim();
    if (text.length < 2 || text.length > 60) return "";
    const lower = text.toLowerCase();
    if (IGNORED_LABELS.has(lower)) return "";
    if (/^https?:\/\//i.test(text)) return "";
    return text;
  }

  function extractClickedLabel(target) {
    if (!target || typeof target.closest !== "function") return "";
    const container =
      target.closest("a, article, [role='listitem'], [role='option'], button, [data-model-id], [data-task-id]") ||
      target;

    const selectors = ["h1", "h2", "h3", "h4", "[title]", "img[alt]"];
    for (const sel of selectors) {
      const el = container.querySelector ? container.querySelector(sel) : null;
      if (!el) continue;
      const candidate =
        sel === "img[alt]"
          ? el.getAttribute("alt")
          : sel === "[title]"
            ? el.getAttribute("title")
            : el.textContent;
      const cleaned = cleanLabelCandidate(candidate);
      if (cleaned) return cleaned;
    }

    const attrCandidates = [
      container.getAttribute?.("aria-label"),
      container.getAttribute?.("title"),
      target.getAttribute?.("alt"),
      target.getAttribute?.("aria-label"),
      target.getAttribute?.("title"),
    ];
    for (const raw of attrCandidates) {
      const cleaned = cleanLabelCandidate(raw);
      if (cleaned) return cleaned;
    }

    return cleanLabelCandidate(container.textContent || "");
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    if (event.data?.__meshyToStl === true && typeof event.data.url === "string") {
      rememberUrl(event.data.url, event.data.source || "resource", Boolean(event.data.force));
      return;
    }
    if (event.data?.__meshyToStlRoute === true && window === window.top) {
      chrome.runtime.sendMessage({
        type: "meshy-route-changed",
        pageUrl: event.data.pageUrl || location.href,
        title: event.data.title || document.title || "",
      }).catch(() => {});
    }
  });

  if (window === window.top) {
    let lastClickSentAt = 0;
    document.addEventListener(
      "click",
      (event) => {
        try {
          const target = event.target;
          if (!target) return;
          if (target.tagName && target.tagName.toUpperCase() === "CANVAS") return;
          if (typeof target.closest === "function" && target.closest("canvas") === target) return;
          const now = Date.now();
          if (now - lastClickSentAt < 150) return;
          lastClickSentAt = now;
          const label = extractClickedLabel(target);
          chrome.runtime.sendMessage({
            type: "meshy-user-click",
            pageUrl: location.href,
            title: document.title || "",
            label,
            at: now,
          }).catch(() => {});
        } catch {
          // Ignore click inspection errors.
        }
      },
      true
    );
  }

  // Sync any URLs already observed by page-hook.js before this listener attached.
  window.postMessage({ __meshyToStlResync: true }, "*");

  try {
    if (typeof PerformanceObserver === "function") {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          rememberUrl(entry.name, "resource");
        }
      });
      observer.observe({ type: "resource", buffered: true });
    }
  } catch {
    // Ignore if unsupported.
  }

  function collectMeshyLinks() {
    window.postMessage({ __meshyToStlResync: true }, "*");

    const resourceEntries = [];
    try {
      performance.getEntriesByType("resource").forEach((entry) => {
        if (!entry?.name) return;
        rememberUrl(entry.name, "resource");
        if (isMeshyUrl(entry.name)) {
          try {
            const resolved = new URL(entry.name, location.href).href;
            resourceEntries.push({ url: resolved, startTime: Number(entry.startTime) || 0 });
          } catch {
            // Ignore invalid URL.
          }
        }
      });
    } catch {
      // Ignore.
    }

    const byUrl = new Map();
    for (const item of resourceEntries) {
      const prev = byUrl.get(item.url);
      if (prev === undefined || item.startTime >= prev) {
        byUrl.set(item.url, item.startTime);
      }
    }
    const sortedResources = [...byUrl.entries()]
      .map(([url, startTime]) => ({ url, startTime }))
      .sort((a, b) => b.startTime - a.startTime);

    let latestResourceLinks = [];
    if (sortedResources.length > 0) {
      const newestTime = sortedResources[0].startTime;
      latestResourceLinks = sortedResources
        .filter((item) => item.startTime >= newestTime - 5000)
        .map((item) => item.url)
        .slice(0, 20);
    }

    document.querySelectorAll("a[href]").forEach((el) => rememberUrl(el.getAttribute("href"), "dom"));
    document.querySelectorAll("[src]").forEach((el) => rememberUrl(el.getAttribute("src"), "dom"));
    document.querySelectorAll("[data-src],[data-url],[data-model-url]").forEach((el) => {
      rememberUrl(el.getAttribute("data-src"), "dom");
      rememberUrl(el.getAttribute("data-url"), "dom");
      rememberUrl(el.getAttribute("data-model-url"), "dom");
    });

    const html = document.documentElement?.innerHTML || "";
    for (const match of html.matchAll(/https?:\/\/[^"'<>\\\s]+(?:\.meshy|\.glb|%2emeshy|%2eglb|misc\/cdn-models)[^"'<>\\\s]*/gi)) {
      rememberUrl(match[0], "dom");
    }

    return {
      links: [...discovered.keys()].slice(0, 50),
      latestResourceLinks,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message?.type !== "scan-meshy-links") return;
    if (window !== window.top) return;
    sendResponse(collectMeshyLinks());
  });
})();
