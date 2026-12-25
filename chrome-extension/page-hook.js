(() => {
  if (window.__meshyToStlHooked) return;
  window.__meshyToStlHooked = true;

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

  const seen = new Map();

  function emit(rawUrl, source = "resource", force = false) {
    if (!rawUrl || typeof rawUrl !== "string") return;
    try {
      const resolved = new URL(rawUrl, location.href).href;
      if (!force && !isMeshyUrl(resolved)) return;
      const prev = seen.get(resolved);
      const nextForce = Boolean(force || prev?.force);
      if (prev && prev.source === source && prev.force === nextForce) return;
      const nextSource = prev?.source === "live" && source !== "live" ? "live" : source;
      if (prev && prev.source === nextSource && prev.force === nextForce) return;
      seen.set(resolved, { source: nextSource, force: nextForce });
      window.postMessage({ __meshyToStl: true, url: resolved, source: nextSource, force: nextForce }, "*");
    } catch {
      // Ignore invalid or non-URL values.
    }
  }

  let lastRouteUrl = location.href.split("#")[0];
  let lastPathname = location.pathname;

  function notifyRouteChange(fromReplaceState = false) {
    try {
      const next = location.href.split("#")[0];
      const nextPath = location.pathname;
      if (next === lastRouteUrl) return;
      if (fromReplaceState === true && nextPath === lastPathname) {
        lastRouteUrl = next;
        return;
      }
      lastRouteUrl = next;
      lastPathname = nextPath;
      window.postMessage(
        {
          __meshyToStlRoute: true,
          pageUrl: location.href,
          title: document.title || "",
        },
        "*"
      );
    } catch {
      // Ignore.
    }
  }

  try {
    if (typeof history !== "undefined") {
      if (typeof history.pushState === "function") {
        const origPushState = history.pushState;
        history.pushState = function () {
          const result = origPushState.apply(this, arguments);
          try {
            notifyRouteChange(false);
          } catch {
            // Never break host page routing.
          }
          return result;
        };
      }
      if (typeof history.replaceState === "function") {
        const origReplaceState = history.replaceState;
        history.replaceState = function () {
          const result = origReplaceState.apply(this, arguments);
          try {
            notifyRouteChange(true);
          } catch {
            // Never break host page routing.
          }
          return result;
        };
      }
    }
  } catch {
    // Ignore if history methods are locked.
  }

  window.addEventListener("popstate", () => notifyRouteChange(false));
  window.addEventListener("hashchange", () => notifyRouteChange(false));

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.__meshyToStlResync !== true) return;
    for (const [url, meta] of seen.entries()) {
      window.postMessage({ __meshyToStl: true, url, source: meta.source, force: meta.force }, "*");
    }
  });

  try {
    if (typeof performance !== "undefined" && typeof performance.setResourceTimingBufferSize === "function") {
      performance.setResourceTimingBufferSize(2000);
    }
  } catch {
    // Ignore if unavailable.
  }

  try {
    if (typeof PerformanceObserver === "function") {
      const observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          emit(entry.name, "resource");
        }
      });
      observer.observe({ type: "resource", buffered: true });
    }
  } catch {
    // Ignore if unsupported.
  }

  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = function (input) {
      let reqUrl = "";
      try {
        reqUrl = typeof input === "string" ? input : input?.url || "";
        if (reqUrl) emit(reqUrl, "live");
      } catch {
        // Never break host page fetch.
      }
      const promise = origFetch.apply(this, arguments);
      try {
        promise.then(
          (res) => {
            try {
              const targetUrl = res?.url || reqUrl;
              if (targetUrl) emit(targetUrl, "live");
              const ct = res?.headers?.get?.("content-type") || "";
              const cd = res?.headers?.get?.("content-disposition") || "";
              if (/model\/gltf-binary/i.test(ct) || /\.(?:meshy|glb)\b/i.test(cd)) {
                if (targetUrl) emit(targetUrl, "live", true);
              }
            } catch {
              // Ignore.
            }
          },
          () => {}
        );
      } catch {
        // Ignore.
      }
      return promise;
    };
  }

  if (typeof XMLHttpRequest === "function") {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (_method, url) {
      try {
        if (typeof url === "string") emit(url, "live");
        else if (url && typeof url.toString === "function") emit(url.toString(), "live");
      } catch {
        // Never break host page XHR.
      }
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function () {
      try {
        this.addEventListener(
          "loadend",
          () => {
            try {
              const targetUrl = this.responseURL || "";
              if (targetUrl) emit(targetUrl, "live");
              const ct = this.getResponseHeader?.("content-type") || "";
              const cd = this.getResponseHeader?.("content-disposition") || "";
              if (/model\/gltf-binary/i.test(ct) || /\.(?:meshy|glb)\b/i.test(cd)) {
                if (targetUrl) emit(targetUrl, "live", true);
              }
            } catch {
              // Ignore.
            }
          },
          { once: true }
        );
      } catch {
        // Ignore.
      }
      return origSend.apply(this, arguments);
    };
  }
})();
