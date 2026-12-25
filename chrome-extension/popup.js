const STORAGE_KEY = "downloadedModels";
const FORMAT_KEY = "preferredFormat";
const RIG_CACHE_KEY = "modelRigCache";
const MAX_RIG_CACHE_ENTRIES = 200;
const MAX_AUTO_INSPECT = 6;
const MAX_BUFFER_CACHE_ENTRIES = 3;
const MAX_BUFFER_CACHE_BYTES = 25 * 1024 * 1024;
const INSPECT_TIMEOUT_MS = 25000;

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

const tabAvailableBtn = document.getElementById("tab-available");
const tabDownloadedBtn = document.getElementById("tab-downloaded");
const countAvailableEl = document.getElementById("count-available");
const countDownloadedEl = document.getElementById("count-downloaded");
const contextBarEl = document.getElementById("context-bar");
const contextLabelEl = document.getElementById("context-label");
const toggleScopeBtn = document.getElementById("toggle-scope");
const filterAllBtn = document.getElementById("filter-all");
const filterRiggedBtn = document.getElementById("filter-rigged");
const filterUnriggedBtn = document.getElementById("filter-unrigged");
const modelListEl = document.getElementById("model-list");
const downloadedActionsEl = document.getElementById("downloaded-actions");
const clearHistoryBtn = document.getElementById("clear-history");
const formatSelect = document.getElementById("format");
const scanButton = document.getElementById("scan");
const convertButton = document.getElementById("convert");
const statusEl = document.getElementById("status");
const progress = document.getElementById("progress");
const sandboxFrame = document.getElementById("sandbox");

let jobId = 0;
let activeTab = "available";
let scopeMode = "detail"; // "detail" | "all"
let rigFilter = "all";
let detailDetectedMap = new Map();
let allDetectedMap = new Map();
let activeDetailLabel = "";
let downloadedMap = {};
let rigCache = {};
let selectedKey = "";
let activePageTabId = null;
let activePageUrl = "";
let isBusy = false;
let rescanTimer = null;

let sandboxReady = false;
let sandboxReadyWaiters = [];

const sessionBufferCache = new Map();
const inspectQueue = [];
const inspectFailed = new Map();
let inspectingKey = "";
let inspectWorkerRunning = false;

function stripHash(value) {
  return String(value || "").split("#")[0];
}

function isMeshyUrl(value) {
  if (!value || typeof value !== "string") return false;
  const clean = stripHash(value);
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

function baseNameFromUrl(value) {
  try {
    const path = new URL(value).pathname.split("/").pop() || "model.meshy";
    const decoded = decodeURIComponent(path).replace(/\.(?:meshy|glb)$/i, "");
    return decoded.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/g, "") || "model";
  } catch {
    return "model";
  }
}

function displayInfoFromUrl(url) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split("/").filter(Boolean).map((p) => {
      try {
        return decodeURIComponent(p);
      } catch {
        return p;
      }
    });
    const name = parts.pop() || "model.meshy";
    const parent = parts.slice(-2).join("/");
    const subtitle = parent ? `${u.hostname}/${parent}` : u.hostname;
    return { name, subtitle };
  } catch {
    return { name: "model.meshy", subtitle: String(url || "") };
  }
}

function formatTime(timestamp) {
  if (!timestamp) return "";
  try {
    return new Date(timestamp).toLocaleString("id-ID", {
      day: "2-digit",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

function getActiveDetectedMap() {
  return scopeMode === "detail" ? detailDetectedMap : allDetectedMap;
}

function resolveLatestUrl(item) {
  return detailDetectedMap.get(item.key)?.url || allDetectedMap.get(item.key)?.url || item.url;
}

function getRigInfo(item) {
  if (!item?.key) return null;
  return rigCache[item.key] || item.rigInfo || null;
}

function matchesRigFilter(item) {
  if (rigFilter === "all") return true;
  const rigInfo = getRigInfo(item);
  if (!rigInfo) return false;
  if (rigFilter === "rigged") return rigInfo.rigged === true;
  if (rigFilter === "unrigged") return rigInfo.rigged === false;
  return true;
}

function updateConvertButtonLabel() {
  const fmt = formatSelect.value.toUpperCase();
  convertButton.textContent = activeTab === "downloaded" ? `Download ulang ${fmt}` : `Download ${fmt}`;
}

function setBusy(busy, text) {
  isBusy = busy;
  scanButton.disabled = busy;
  convertButton.disabled = busy || !selectedKey;
  clearHistoryBtn.disabled = busy;
  progress.hidden = !busy;
  if (typeof text === "string") {
    statusEl.textContent = text;
  }
}

function markSandboxReady() {
  if (sandboxReady) return;
  sandboxReady = true;
  const waiters = sandboxReadyWaiters.splice(0);
  for (const resolve of waiters) resolve();
}

window.addEventListener("message", (event) => {
  if (event.source !== sandboxFrame.contentWindow) return;
  if (event.data?.type === "sandbox-ready") {
    markSandboxReady();
  }
});

sandboxFrame.addEventListener("load", () => {
  try {
    sandboxFrame.contentWindow?.postMessage({ type: "ping" }, "*");
  } catch {
    // Ignore.
  }
});

function waitForSandboxReady(timeoutMs = 10000) {
  if (sandboxReady) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let pingTimer = null;
    const done = () => {
      clearTimeout(timeoutTimer);
      clearInterval(pingTimer);
      resolve();
    };
    const timeoutTimer = setTimeout(() => {
      clearInterval(pingTimer);
      sandboxReadyWaiters = sandboxReadyWaiters.filter((fn) => fn !== done);
      reject(new Error("Sandbox converter tidak merespons."));
    }, timeoutMs);

    sandboxReadyWaiters.push(done);

    const ping = () => {
      try {
        sandboxFrame.contentWindow?.postMessage({ type: "ping" }, "*");
      } catch {
        // Ignore until loaded.
      }
    };
    ping();
    pingTimer = setInterval(ping, 200);
  });
}

async function loadLocalState() {
  try {
    const stored = await chrome.storage.local.get([STORAGE_KEY, FORMAT_KEY, RIG_CACHE_KEY]);
    const savedModels = stored?.[STORAGE_KEY];
    downloadedMap = savedModels && typeof savedModels === "object" ? savedModels : {};

    const savedRig = stored?.[RIG_CACHE_KEY];
    rigCache = savedRig && typeof savedRig === "object" ? savedRig : {};

    const savedFormat = stored?.[FORMAT_KEY];
    if (savedFormat && ["stl", "obj", "glb"].includes(savedFormat)) {
      formatSelect.value = savedFormat;
    }
  } catch {
    downloadedMap = {};
    rigCache = {};
  }
  updateConvertButtonLabel();
}

async function saveDownloadedMap() {
  try {
    await chrome.storage.local.set({ [STORAGE_KEY]: downloadedMap });
  } catch {
    // Ignore storage quota/access errors.
  }
}

async function saveRigCache() {
  try {
    const entries = Object.entries(rigCache);
    if (entries.length > MAX_RIG_CACHE_ENTRIES) {
      entries.sort((a, b) => (b[1]?.checkedAt || 0) - (a[1]?.checkedAt || 0));
      rigCache = Object.fromEntries(entries.slice(0, MAX_RIG_CACHE_ENTRIES));
    }
    await chrome.storage.local.set({ [RIG_CACHE_KEY]: rigCache });
  } catch {
    // Ignore storage quota/access errors.
  }
}

async function savePreferredFormat() {
  try {
    await chrome.storage.local.set({ [FORMAT_KEY]: formatSelect.value });
  } catch {
    // Ignore.
  }
}

async function storeRigInfo(key, info) {
  if (!key || !info) return;
  const normalized = {
    rigged: Boolean(info.rigged),
    armatureOnly: Boolean(info.armatureOnly),
    skinCount: Number(info.skinCount) || 0,
    jointCount: Number(info.jointCount) || 0,
    animationCount: Number(info.animationCount) || 0,
    hasTextures: Boolean(info.hasTextures),
    checkedAt: Date.now(),
  };
  rigCache[key] = normalized;
  await saveRigCache();

  if (Object.prototype.hasOwnProperty.call(downloadedMap, key)) {
    downloadedMap[key].rigInfo = normalized;
    await saveDownloadedMap();
  }
}

function getPartitionedLists() {
  const activeDetected = getActiveDetectedMap();
  const available = [];
  for (const item of activeDetected.values()) {
    if (!Object.prototype.hasOwnProperty.call(downloadedMap, item.key)) {
      available.push(item);
    }
  }

  const downloaded = Object.values(downloadedMap)
    .filter((item) => item && item.key && item.url)
    .map((item) => {
      const inDetail = detailDetectedMap.has(item.key);
      const onCurrentTab = inDetail || allDetectedMap.has(item.key);
      return {
        ...item,
        inDetail,
        onCurrentTab,
      };
    })
    .sort((a, b) => {
      if (a.inDetail !== b.inDetail) return a.inDetail ? -1 : 1;
      if (a.onCurrentTab !== b.onCurrentTab) return a.onCurrentTab ? -1 : 1;
      return (b.downloadedAt || 0) - (a.downloadedAt || 0);
    });

  return { available, downloaded };
}

function getCurrentList() {
  const { available, downloaded } = getPartitionedLists();
  const baseList = activeTab === "downloaded" ? downloaded : available;
  return baseList.filter(matchesRigFilter);
}

function updateFilterButtons(baseList) {
  let riggedCount = 0;
  let unriggedCount = 0;
  for (const item of baseList) {
    const rigInfo = getRigInfo(item);
    if (rigInfo?.rigged === true) riggedCount++;
    else if (rigInfo?.rigged === false) unriggedCount++;
  }

  filterAllBtn.textContent = `Semua (${baseList.length})`;
  filterRiggedBtn.textContent = `Rigged (${riggedCount})`;
  filterUnriggedBtn.textContent = `Belum rigging (${unriggedCount})`;

  filterAllBtn.classList.toggle("active", rigFilter === "all");
  filterRiggedBtn.classList.toggle("active", rigFilter === "rigged");
  filterUnriggedBtn.classList.toggle("active", rigFilter === "unrigged");
}

function updateContextBar() {
  contextBarEl.hidden = activeTab !== "available";
  if (activeTab !== "available") return;

  if (scopeMode === "detail") {
    const labelText = detailDetectedMap.size > 0
      ? `Detail: ${activeDetailLabel || "Model aktif"}`
      : "Detail model aktif (belum dipilih)";
    contextLabelEl.textContent = labelText;
    contextLabelEl.title = labelText;

    if (allDetectedMap.size > detailDetectedMap.size) {
      toggleScopeBtn.hidden = false;
      toggleScopeBtn.textContent = `Lihat semua (${allDetectedMap.size})`;
    } else {
      toggleScopeBtn.hidden = true;
    }
  } else {
    const labelText = `Menampilkan semua file di tab (${allDetectedMap.size})`;
    contextLabelEl.textContent = labelText;
    contextLabelEl.title = labelText;
    toggleScopeBtn.hidden = false;
    toggleScopeBtn.textContent = `Fokus detail (${detailDetectedMap.size})`;
  }
}

function render() {
  const { available, downloaded } = getPartitionedLists();
  countAvailableEl.textContent = String(available.length);
  countDownloadedEl.textContent = String(downloaded.length);

  tabAvailableBtn.classList.toggle("active", activeTab === "available");
  tabAvailableBtn.setAttribute("aria-selected", String(activeTab === "available"));
  tabDownloadedBtn.classList.toggle("active", activeTab === "downloaded");
  tabDownloadedBtn.setAttribute("aria-selected", String(activeTab === "downloaded"));
  downloadedActionsEl.hidden = activeTab !== "downloaded" || downloaded.length === 0;

  updateContextBar();

  const baseList = activeTab === "downloaded" ? downloaded : available;
  updateFilterButtons(baseList);

  const list = baseList.filter(matchesRigFilter);
  if (!list.some((item) => item.key === selectedKey)) {
    selectedKey = list.length ? list[0].key : "";
  }

  modelListEl.replaceChildren();

  if (!list.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    if (baseList.length > 0 && rigFilter === "rigged") {
      empty.textContent = "Tidak ada model yang sudah di-rigging di tab ini.";
    } else if (baseList.length > 0 && rigFilter === "unrigged") {
      empty.textContent = "Tidak ada model yang belum di-rigging di tab ini.";
    } else if (activeTab === "available") {
      const activeDetected = getActiveDetectedMap();
      if (scopeMode === "detail" && detailDetectedMap.size === 0) {
        const msg = document.createElement("div");
        msg.textContent =
          "Klik detail salah satu model dulu di halaman web agar pilihan file yang mau di-download muncul di sini.";
        empty.append(msg);
        if (allDetectedMap.size > 0) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "empty-action-btn";
          btn.textContent = `Atau lihat semua (${allDetectedMap.size}) file di tab`;
          btn.addEventListener("click", () => {
            scopeMode = "all";
            selectedKey = "";
            render();
            scheduleAutoInspections();
          });
          empty.append(btn);
        }
      } else if (activeDetected.size > 0) {
        empty.textContent =
          scopeMode === "detail"
            ? "File pada detail model ini sudah pernah di-download. Cek tab Sudah di-download."
            : "Semua model yang terdeteksi di tab ini sudah pernah di-download. Cek tab Sudah di-download.";
      } else {
        empty.textContent =
          "Belum ada file .meshy terdeteksi di tab ini. Coba klik detail model atau refresh halaman.";
      }
    } else {
      empty.textContent = "Belum ada riwayat model yang di-download.";
    }
    modelListEl.append(empty);
  } else {
    for (const item of list) {
      const row = document.createElement("div");
      row.className = `model-item${item.key === selectedKey ? " selected" : ""}`;
      row.setAttribute("role", "option");
      row.setAttribute("aria-selected", String(item.key === selectedKey));
      row.title = item.url;

      row.addEventListener("click", () => {
        selectedKey = item.key;
        const rigInfo = getRigInfo(item);
        if (!rigInfo && (allDetectedMap.has(item.key) || activeTab === "downloaded")) {
          enqueueRigInspection(item, { priority: true });
        }
        render();
      });

      const body = document.createElement("div");
      body.className = "model-body";

      const title = document.createElement("div");
      title.className = "model-title";
      title.textContent = item.name || "model.meshy";

      const meta = document.createElement("div");
      meta.className = "model-meta";
      if (activeTab === "downloaded") {
        const timeText = formatTime(item.downloadedAt);
        meta.textContent = [item.subtitle, timeText].filter(Boolean).join(" • ");
      } else {
        meta.textContent = item.subtitle || item.url;
      }

      body.append(title, meta);

      const pills = document.createElement("div");
      pills.className = "model-pills";

      const rigInfo = getRigInfo(item);
      const isQueuedOrRunning =
        item.key === inspectingKey || inspectQueue.some((entry) => entry.key === item.key);
      const failMessage = inspectFailed.get(item.key);

      if (rigInfo?.rigged === true) {
        const rigPill = document.createElement("span");
        rigPill.className = "pill rigged";
        if (rigInfo.armatureOnly) {
          rigPill.textContent =
            rigInfo.jointCount > 0 ? `Rigged / Armature (${rigInfo.jointCount} tulang)` : "Rigged / Armature";
        } else {
          rigPill.textContent = rigInfo.jointCount > 0 ? `Rigged (${rigInfo.jointCount} tulang)` : "Rigged";
        }
        pills.append(rigPill);

        if (rigInfo.animationCount > 0) {
          const animPill = document.createElement("span");
          animPill.className = "pill anim";
          animPill.textContent = `Animasi (${rigInfo.animationCount})`;
          pills.append(animPill);
        }
      } else if (rigInfo?.rigged === false) {
        const rigPill = document.createElement("span");
        rigPill.className = "pill unrigged";
        rigPill.textContent = "Belum rigging";
        pills.append(rigPill);
      } else if (isQueuedOrRunning) {
        const checkingPill = document.createElement("span");
        checkingPill.className = "pill checking";
        checkingPill.textContent = "Mengecek rig...";
        pills.append(checkingPill);
      } else if (failMessage) {
        const errPill = document.createElement("span");
        errPill.className = "pill rig-error clickable";
        errPill.title = `${failMessage} (klik untuk coba lagi)`;
        errPill.textContent = "Gagal cek rig";
        errPill.addEventListener("click", (event) => {
          event.stopPropagation();
          inspectFailed.delete(item.key);
          enqueueRigInspection(item, { priority: true });
          render();
        });
        pills.append(errPill);
      } else {
        const pendingPill = document.createElement("span");
        pendingPill.className = "pill checking clickable";
        pendingPill.title = "Klik untuk mengecek status rigging";
        pendingPill.textContent = "Belum dicek";
        pendingPill.addEventListener("click", (event) => {
          event.stopPropagation();
          enqueueRigInspection(item, { priority: true });
          render();
        });
        pills.append(pendingPill);
      }

      if (rigInfo?.hasTextures === true) {
        const texPill = document.createElement("span");
        texPill.className = "pill tex";
        texPill.textContent = "Texture";
        pills.append(texPill);
      }

      if (activeTab === "downloaded") {
        if (item.inDetail) {
          const detailPill = document.createElement("span");
          detailPill.className = "pill current-tab";
          detailPill.textContent = "Detail ini";
          pills.append(detailPill);
        } else if (item.onCurrentTab) {
          const tabPill = document.createElement("span");
          tabPill.className = "pill current-tab";
          tabPill.textContent = "Tab ini";
          pills.append(tabPill);
        }
        const formats = Array.isArray(item.formats) ? item.formats : [];
        for (const fmt of formats) {
          const pill = document.createElement("span");
          pill.className = "pill";
          pill.textContent = fmt;
          pills.append(pill);
        }
      }

      if (pills.childNodes.length) {
        body.append(pills);
      }

      row.append(body);

      if (activeTab === "downloaded") {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "remove-btn";
        removeBtn.title = "Hapus dari riwayat";
        removeBtn.setAttribute("aria-label", "Hapus dari riwayat");
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", async (event) => {
          event.stopPropagation();
          delete downloadedMap[item.key];
          await saveDownloadedMap();
          if (selectedKey === item.key) selectedKey = "";
          render();
          statusEl.textContent = "Item dihapus dari riwayat download.";
        });
        row.append(removeBtn);
      }

      modelListEl.append(row);
    }
  }

  updateConvertButtonLabel();
  convertButton.disabled = isBusy || !selectedKey;
}

function scanPageForMeshyLinks() {
  const urls = new Set();
  const matchesMeshy = (value) => {
    if (!value || typeof value !== "string") return false;
    const clean = value.split("#")[0];
    if (/\.(?:meshy|glb)(?:$|[?&])/i.test(clean) || clean.includes("misc/cdn-models")) return true;
    try {
      const decoded = decodeURIComponent(clean);
      return /\.(?:meshy|glb)(?:$|[?&])/i.test(decoded) || decoded.includes("misc/cdn-models");
    } catch {
      return false;
    }
  };

  const add = (value) => {
    if (!value || typeof value !== "string") return;
    try {
      const url = new URL(value, location.href);
      if (matchesMeshy(url.href)) urls.add(url.href);
    } catch {
      // Ignore invalid URLs.
    }
  };

  const resourceMap = new Map();
  try {
    performance.getEntriesByType("resource").forEach((entry) => {
      if (!entry?.name) return;
      add(entry.name);
      if (matchesMeshy(entry.name)) {
        try {
          const resolved = new URL(entry.name, location.href).href;
          const startTime = Number(entry.startTime) || 0;
          const prev = resourceMap.get(resolved);
          if (prev === undefined || startTime >= prev) {
            resourceMap.set(resolved, startTime);
          }
        } catch {
          // Ignore invalid URL.
        }
      }
    });
  } catch {
    // Ignore.
  }

  const sortedResources = [...resourceMap.entries()]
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

  document.querySelectorAll("a[href]").forEach((el) => add(el.getAttribute("href")));
  document.querySelectorAll("[src]").forEach((el) => add(el.getAttribute("src")));
  document.querySelectorAll("[data-src],[data-url],[data-model-url]").forEach((el) => {
    add(el.getAttribute("data-src"));
    add(el.getAttribute("data-url"));
    add(el.getAttribute("data-model-url"));
  });

  const html = document.documentElement?.innerHTML || "";
  for (const match of html.matchAll(/https?:\/\/[^"'<>\\\s]+(?:\.meshy|\.glb|%2emeshy|%2eglb|misc\/cdn-models)[^"'<>\\\s]*/gi)) {
    add(match[0]);
  }

  return {
    links: [...urls].slice(0, 50),
    latestResourceLinks,
  };
}

async function getActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error("Tidak bisa mengakses tab saat ini.");
  return tab;
}

async function getLinksFromActiveTab(tab) {
  const detailSet = new Set();
  const allSet = new Set();
  const latestResourceSet = new Set();
  let detailLabel = "";
  let pageTitle = "";

  const remembered = await chrome.runtime
    .sendMessage({ type: "get-meshy-requests", tabId: tab.id, tabUrl: tab.url || "" })
    .catch(() => null);

  if (remembered) {
    detailLabel = remembered.detailLabel || "";
    pageTitle = remembered.pageTitle || "";
    for (const link of remembered.detailLinks || []) detailSet.add(link);
    for (const link of remembered.allLinks || remembered.links || []) allSet.add(link);
  }

  try {
    const response = await chrome.tabs.sendMessage(tab.id, { type: "scan-meshy-links" });
    const links = Array.isArray(response) ? response : response?.links || [];
    for (const link of links) allSet.add(link);
    for (const link of response?.latestResourceLinks || []) latestResourceSet.add(link);
  } catch {
    // Content script may not be loaded on pre-existing tabs or restricted pages.
  }

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: scanPageForMeshyLinks,
    });
    for (const frameResult of results || []) {
      const value = frameResult?.result;
      const links = Array.isArray(value) ? value : value?.links || [];
      for (const link of links) allSet.add(link);
      for (const link of value?.latestResourceLinks || []) latestResourceSet.add(link);
    }
  } catch {
    // Ignore restricted pages such as chrome:// or Chrome Web Store.
  }

  const isHttpUrl = (value) => typeof value === "string" && /^https?:\/\//i.test(value);
  const rememberedAllSet = new Set(remembered?.allLinks || remembered?.links || []);
  const rememberedDetailSet = new Set(remembered?.detailLinks || []);

  const allLinks = [...allSet]
    .filter((link) => (rememberedAllSet.has(link) ? isHttpUrl(link) : isMeshyUrl(link)))
    .slice(0, 50);
  const latestResourceLinks = [...latestResourceSet].filter(isMeshyUrl).slice(0, 20);
  let detailLinks = [...detailSet]
    .filter((link) => (rememberedDetailSet.has(link) ? isHttpUrl(link) : isMeshyUrl(link)))
    .slice(0, 20);

  // Smart fallbacks for pre-opened detail modals (e.g., Meshy Agent or before tab refresh):
  if (detailLinks.length === 0) {
    const tabModelId = extractModelId(tab.url || "");
    if (tabModelId) {
      detailLinks = allLinks.filter((link) => extractModelId(link) === tabModelId).slice(0, 20);
    }
  }

  if (detailLinks.length === 0 && latestResourceLinks.length > 0) {
    const newestModelId = extractModelId(latestResourceLinks[0]);
    const grouped = new Set(latestResourceLinks);
    if (newestModelId) {
      for (const link of allLinks) {
        if (extractModelId(link) === newestModelId) grouped.add(link);
      }
    }
    detailLinks = [...grouped].slice(0, 20);
  }

  if (detailLinks.length === 0 && allLinks.length === 1) {
    detailLinks = allLinks.slice(0, 1);
  }

  return { detailLinks, allLinks, detailLabel, pageTitle };
}

function downloadBlob(blob, filename) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    chrome.downloads.download(
      { url: objectUrl, filename, conflictAction: "uniquify", saveAs: false },
      (downloadId) => {
        const error = chrome.runtime.lastError;
        setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
        if (error) reject(new Error(error.message));
        else resolve(downloadId);
      }
    );
  });
}

async function inspectInSandbox(buffer) {
  await waitForSandboxReady();
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      reject(new Error("Timeout saat mengecek rigging model."));
    }, INSPECT_TIMEOUT_MS);

    const onMessage = (event) => {
      if (event.source !== sandboxFrame.contentWindow || event.data?.id !== id) return;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      if (event.data.ok) resolve(event.data.info);
      else reject(new Error(event.data.error || "Gagal memeriksa rigging model."));
    };
    window.addEventListener("message", onMessage);
    sandboxFrame.contentWindow.postMessage({ type: "inspect", id, buffer }, "*", [buffer]);
  });
}

async function convertInSandbox(buffer, format) {
  await waitForSandboxReady();
  return new Promise((resolve, reject) => {
    const id = ++jobId;
    const onMessage = (event) => {
      if (event.source !== sandboxFrame.contentWindow || event.data?.id !== id) return;
      window.removeEventListener("message", onMessage);
      if (event.data.ok) {
        resolve({ output: event.data.output, info: event.data.info || null });
      } else {
        reject(new Error(event.data.error || "Conversion failed"));
      }
    };
    window.addEventListener("message", onMessage);
    sandboxFrame.contentWindow.postMessage({ type: "convert", id, format, buffer }, "*", [buffer]);
  });
}

async function fetchArrayBuffer(url) {
  const response = await fetch(url, { credentials: "include", redirect: "follow" });
  if (!response.ok) {
    const error = new Error(`Download gagal: ${response.status} ${response.statusText}`);
    error.status = response.status;
    throw error;
  }
  return response.arrayBuffer();
}

async function getOrFetchBuffer(key, url) {
  if (sessionBufferCache.has(key)) {
    const cached = sessionBufferCache.get(key);
    sessionBufferCache.delete(key);
    sessionBufferCache.set(key, cached);
    return cached;
  }

  const buffer = await fetchArrayBuffer(url);
  if (buffer.byteLength <= MAX_BUFFER_CACHE_BYTES) {
    sessionBufferCache.set(key, buffer);
    while (sessionBufferCache.size > MAX_BUFFER_CACHE_ENTRIES) {
      const oldestKey = sessionBufferCache.keys().next().value;
      sessionBufferCache.delete(oldestKey);
    }
  }
  return buffer;
}

function enqueueRigInspection(item, { priority = false } = {}) {
  if (!item?.key || !item?.url) return;
  if (getRigInfo(item)) return;
  if (item.key === inspectingKey) return;

  const existingIndex = inspectQueue.findIndex((entry) => entry.key === item.key);
  if (existingIndex !== -1) {
    if (priority && existingIndex > 0) {
      const [moved] = inspectQueue.splice(existingIndex, 1);
      inspectQueue.unshift(moved);
    }
    return;
  }

  const latestUrl = resolveLatestUrl(item);
  const entry = { key: item.key, url: latestUrl };
  if (priority) inspectQueue.unshift(entry);
  else inspectQueue.push(entry);

  drainInspectQueue();
}

function scheduleAutoInspections() {
  const activeDetected = getActiveDetectedMap();
  const candidates = [];
  for (const item of activeDetected.values()) {
    if (getRigInfo(item) || inspectFailed.has(item.key)) continue;
    candidates.push(item);
  }

  if (selectedKey) {
    candidates.sort((a, b) => (a.key === selectedKey ? -1 : b.key === selectedKey ? 1 : 0));
  }

  for (const item of candidates.slice(0, MAX_AUTO_INSPECT)) {
    enqueueRigInspection(item, { priority: item.key === selectedKey });
  }
}

async function drainInspectQueue() {
  if (inspectWorkerRunning || isBusy || !inspectQueue.length) return;
  inspectWorkerRunning = true;

  try {
    while (!isBusy && inspectQueue.length) {
      const entry = inspectQueue.shift();
      if (!entry || getRigInfo(entry)) continue;

      inspectingKey = entry.key;
      render();

      try {
        const latestUrl = resolveLatestUrl(entry);
        const buf = await getOrFetchBuffer(entry.key, latestUrl);
        const info = await inspectInSandbox(buf.slice(0));
        inspectFailed.delete(entry.key);
        await storeRigInfo(entry.key, info);
      } catch (error) {
        inspectFailed.set(entry.key, error?.message || "Gagal cek rigging.");
      } finally {
        inspectingKey = "";
        render();
      }
    }
  } finally {
    inspectWorkerRunning = false;
  }
}

function buildDetectedMap(urls) {
  const map = new Map();
  for (const url of urls) {
    const key = canonicalModelKey(url);
    if (map.has(key)) continue;
    const { name, subtitle } = displayInfoFromUrl(url);
    map.set(key, { key, url, name, subtitle });
  }
  return map;
}

async function scan({ autoSwitch = false, silent = false } = {}) {
  try {
    if (!silent) {
      setBusy(true, "Memeriksa detail model di tab saat ini...");
    }

    const tab = await getActiveTab();
    activePageTabId = tab.id;
    activePageUrl = stripHash(tab.url || "");

    const { detailLinks, allLinks, detailLabel, pageTitle } = await getLinksFromActiveTab(tab);
    detailDetectedMap = buildDetectedMap(detailLinks);
    allDetectedMap = buildDetectedMap(allLinks);
    activeDetailLabel = detailLabel || pageTitle || tab.title || "";

    let refreshedDownloadedUrl = false;
    for (const item of allDetectedMap.values()) {
      if (Object.prototype.hasOwnProperty.call(downloadedMap, item.key)) {
        if (downloadedMap[item.key].url !== item.url) {
          downloadedMap[item.key].url = item.url;
          refreshedDownloadedUrl = true;
        }
      }
    }
    if (refreshedDownloadedUrl) {
      await saveDownloadedMap();
    }

    if (autoSwitch && detailDetectedMap.size > 0) {
      const allDetailDownloaded = [...detailDetectedMap.keys()].every((key) =>
        Object.prototype.hasOwnProperty.call(downloadedMap, key)
      );
      if (allDetailDownloaded) {
        activeTab = "downloaded";
      }
    }

    render();

    if (!silent) {
      const { available } = getPartitionedLists();
      const activeDetected = getActiveDetectedMap();
      const alreadyDownloadedInScope = [...activeDetected.keys()].filter((key) =>
        Object.prototype.hasOwnProperty.call(downloadedMap, key)
      ).length;

      if (scopeMode === "detail" && detailDetectedMap.size === 0) {
        statusEl.textContent =
          allDetectedMap.size > 0
            ? "Klik detail model dulu di halaman web (atau klik 'Lihat semua')."
            : "Klik detail salah satu model dulu di halaman web, lalu pilihan filenya akan muncul di sini.";
      } else if (activeDetected.size === 0) {
        statusEl.textContent = "Tidak ada file .meshy ditemukan. Refresh halaman model lalu klik Refresh.";
      } else if (available.length === 0 && alreadyDownloadedInScope > 0) {
        statusEl.textContent =
          scopeMode === "detail"
            ? `${alreadyDownloadedInScope} file pada detail ini sudah pernah di-download.`
            : `${alreadyDownloadedInScope} file di tab ini sudah pernah di-download.`;
      } else if (alreadyDownloadedInScope > 0) {
        statusEl.textContent = `${available.length} file baru siap di-download (${alreadyDownloadedInScope} sudah pernah di-download).`;
      } else {
        statusEl.textContent =
          scopeMode === "detail"
            ? `${available.length} file pada detail model siap di-download.`
            : `${available.length} file .meshy ditemukan di tab ini.`;
      }
    }
  } catch (error) {
    render();
    if (!silent) {
      statusEl.textContent = `Error scan: ${error.message}`;
    }
  } finally {
    if (!silent) {
      setBusy(false, statusEl.textContent);
    }
    scheduleAutoInspections();
  }
}

tabAvailableBtn.addEventListener("click", () => {
  activeTab = "available";
  selectedKey = "";
  render();
});

tabDownloadedBtn.addEventListener("click", () => {
  activeTab = "downloaded";
  selectedKey = "";
  render();
});

toggleScopeBtn.addEventListener("click", () => {
  scopeMode = scopeMode === "detail" ? "all" : "detail";
  selectedKey = "";
  render();
  scheduleAutoInspections();
});

for (const btn of [filterAllBtn, filterRiggedBtn, filterUnriggedBtn]) {
  btn.addEventListener("click", () => {
    rigFilter = btn.dataset.filter || "all";
    selectedKey = "";
    render();
  });
}

clearHistoryBtn.addEventListener("click", async () => {
  downloadedMap = {};
  await saveDownloadedMap();
  selectedKey = "";
  render();
  statusEl.textContent = "Riwayat download dibersihkan.";
});

scanButton.addEventListener("click", async () => {
  inspectFailed.clear();
  sessionBufferCache.clear();
  const keysToRecheck = new Set([...detailDetectedMap.keys(), ...allDetectedMap.keys()]);
  let rigChanged = false;
  let downloadedChanged = false;
  for (const key of keysToRecheck) {
    if (Object.prototype.hasOwnProperty.call(rigCache, key)) {
      delete rigCache[key];
      rigChanged = true;
    }
    if (Object.prototype.hasOwnProperty.call(downloadedMap, key) && downloadedMap[key].rigInfo) {
      delete downloadedMap[key].rigInfo;
      downloadedChanged = true;
    }
  }
  if (rigChanged) await saveRigCache();
  if (downloadedChanged) await saveDownloadedMap();
  scan({ autoSwitch: false, silent: false });
});

formatSelect.addEventListener("change", () => {
  updateConvertButtonLabel();
  savePreferredFormat();
});

convertButton.addEventListener("click", async () => {
  const list = getCurrentList();
  const item = list.find((entry) => entry.key === selectedKey);
  if (!item) {
    statusEl.textContent = "Pilih file .meshy terlebih dahulu.";
    return;
  }

  const wasDownloadedTab = activeTab === "downloaded";
  const format = formatSelect.value;
  const formatUpper = format.toUpperCase();

  try {
    setBusy(true, "Mengunduh .meshy...");
    const latestUrl = resolveLatestUrl(item);
    const buffer = await getOrFetchBuffer(item.key, latestUrl);
    setBusy(true, format === "glb" ? "Mendekode GLB..." : `Mendekode & mengonversi ke ${formatUpper}...`);
    const { output, info } = await convertInSandbox(buffer.slice(0), format);
    const mimeTypes = { stl: "model/stl", obj: "model/obj", glb: "model/gltf-binary" };
    await downloadBlob(new Blob([output], { type: mimeTypes[format] }), `${baseNameFromUrl(latestUrl)}.${format}`);

    const prev = downloadedMap[item.key];
    const prevFormats = Array.isArray(prev?.formats) ? prev.formats : [];
    const formats = prevFormats.includes(formatUpper) ? prevFormats : [...prevFormats, formatUpper];

    downloadedMap[item.key] = {
      key: item.key,
      url: latestUrl,
      name: item.name || displayInfoFromUrl(latestUrl).name,
      subtitle: item.subtitle || displayInfoFromUrl(latestUrl).subtitle,
      formats,
      downloadedAt: Date.now(),
      pageUrl: activePageUrl || prev?.pageUrl || "",
      rigInfo: info ? { ...info, checkedAt: Date.now() } : getRigInfo(item),
    };
    if (info) {
      await storeRigInfo(item.key, info);
    } else {
      await saveDownloadedMap();
    }

    const { available } = getPartitionedLists();
    if (!wasDownloadedTab && available.length === 0) {
      activeTab = "downloaded";
      selectedKey = item.key;
    } else if (!wasDownloadedTab) {
      selectedKey = available[0]?.key || "";
    }

    render();
    statusEl.textContent = `Berhasil download ${formatUpper} — dipindah ke tab Sudah di-download.`;
  } catch (error) {
    if (wasDownloadedTab && (error.status === 401 || error.status === 403 || error.status === 404)) {
      statusEl.textContent =
        "URL file sudah kadaluarsa. Buka kembali halaman modelnya lalu klik Refresh untuk download ulang.";
    } else {
      statusEl.textContent = `Error: ${error.message}`;
    }
  } finally {
    setBusy(false, statusEl.textContent);
    drainInspectQueue();
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "meshy-urls-updated") return;
  if (isBusy) return;
  if (activePageTabId !== null && message.tabId !== activePageTabId && message.tabId >= 0) return;
  if (rescanTimer) clearTimeout(rescanTimer);
  rescanTimer = setTimeout(() => {
    rescanTimer = null;
    if (!isBusy) {
      scan({ autoSwitch: false, silent: true });
    }
  }, 350);
});

document.addEventListener("DOMContentLoaded", async () => {
  await loadLocalState();
  render();
  await scan({ autoSwitch: true, silent: false });
});
