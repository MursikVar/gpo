/* 3DPulse background service worker */

const extApi = globalThis.browser || globalThis.chrome;
const IS_FIREFOX = /\bfirefox\//i.test(String(globalThis.navigator?.userAgent || ""));

const FRONTEND_BASE_URLS = ["https://3ddd.ru", "https://3dsky.org"];
const DEFAULT_FRONTEND_BASE_URL = FRONTEND_BASE_URLS[0];
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const STORAGE_KEYS = {
  frontendBaseUrl: "frontendBaseUrl",
  jwtToken: "jwtToken",
  withdrawIds: "withdrawIds",
  cachedDashboard: "cachedDashboard",
  cachedUpdatedAt: "cachedUpdatedAt",
  cachedLastError: "cachedLastError",
  cachedIncomeObjects: "cachedIncomeObjects",
  cachedWithdrawStatById: "cachedWithdrawStatById",
  cachedWithdrawStatIndex: "cachedWithdrawStatIndex",
  saleNotifyEnabled: "saleNotifyEnabled",
  saleNotifyBaseline: "saleNotifyBaseline",
  saleNotifyPollMinutes: "saleNotifyPollMinutes",
  saleNotifyInbox: "saleNotifyInbox",
  notifyHistory: "notifyHistory",
  cachedSubscribers: "cachedSubscribers",
  cachedSubscribersAt: "cachedSubscribersAt",
  cachedUserSlug: "cachedUserSlug",
  followerNotifyEnabled: "followerNotifyEnabled",
  notifyWindowsEnabled: "notifyWindowsEnabled",
  lastObservedFrontend3dddAt: "lastObservedFrontend3dddAt",
  lastObservedFrontend3dskyAt: "lastObservedFrontend3dskyAt"
};

/* ─── Runtime state ─────────────────────────────────────────────────────── */

let refreshInFlight = null;

const ENDPOINT_MODE = new Map();

const API_THROTTLE = {
  nextTs: 0,
  cooldownUntil: 0,
  gapMs: 1000,
  minGapMs: 800,
  maxGapMs: 8000,
  okStreak: 0
};

function elapsedMs(startTs) {
  return Date.now() - startTs;
}


/* ─── URL & frontend helpers ─────────────────────────────────────────────── */

function normalizeFrontendBaseUrl(value) {
  const raw = String(value || "").trim().toLowerCase().replace(/\/+$/, "");
  if (raw === "https://3ddd.ru") return "https://3ddd.ru";
  if (raw === "https://3dsky.org") return "https://3dsky.org";
  return null;
}

function extractFrontendBaseUrlFromUrl(value) {
  try {
    const url = new URL(String(value || ""));
    if (url.origin === "https://3ddd.ru" || url.origin === "https://3dsky.org") return url.origin;
  } catch {}
  return null;
}

function getFrontendStorageKey(baseUrl) {
  return baseUrl === "https://3dsky.org" ? STORAGE_KEYS.lastObservedFrontend3dskyAt : STORAGE_KEYS.lastObservedFrontend3dddAt;
}

async function getPreferredFrontendBaseUrl() {
  try {
    const stored = await extApi.storage.local.get([STORAGE_KEYS.frontendBaseUrl]);
    return normalizeFrontendBaseUrl(stored?.[STORAGE_KEYS.frontendBaseUrl]) || DEFAULT_FRONTEND_BASE_URL;
  } catch {
    return DEFAULT_FRONTEND_BASE_URL;
  }
}

async function setPreferredFrontendBaseUrl(value) {
  const v = normalizeFrontendBaseUrl(value);
  if (!v) return;
  await extApi.storage.local.set({ [STORAGE_KEYS.frontendBaseUrl]: v });
}

async function getObservedFrontendActivity() {
  try {
    const stored = await extApi.storage.local.get([
      STORAGE_KEYS.lastObservedFrontend3dddAt,
      STORAGE_KEYS.lastObservedFrontend3dskyAt,
      STORAGE_KEYS.frontendBaseUrl
    ]);
    return {
      "https://3ddd.ru": Number(stored?.[STORAGE_KEYS.lastObservedFrontend3dddAt] || 0),
      "https://3dsky.org": Number(stored?.[STORAGE_KEYS.lastObservedFrontend3dskyAt] || 0),
      preferredBaseUrl: normalizeFrontendBaseUrl(stored?.[STORAGE_KEYS.frontendBaseUrl]) || DEFAULT_FRONTEND_BASE_URL
    };
  } catch {
    return { "https://3ddd.ru": 0, "https://3dsky.org": 0, preferredBaseUrl: DEFAULT_FRONTEND_BASE_URL };
  }
}

async function getFrontendCandidateBaseUrls(preferredBaseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const preferred = normalizeFrontendBaseUrl(preferredBaseUrl) || DEFAULT_FRONTEND_BASE_URL;
  const ordered = [];
  const push = (baseUrl) => {
    const normalized = normalizeFrontendBaseUrl(baseUrl);
    if (!normalized || ordered.includes(normalized)) return;
    ordered.push(normalized);
  };
  push(preferred);
  try {
    const tabs = await extApi.tabs.query({ url: FRONTEND_BASE_URLS.map(b => `${b}/*`) });
    for (const tab of tabs) {
      const u = extractFrontendBaseUrlFromUrl(tab?.url);
      if (u) push(u);
    }
  } catch {}
  for (const b of FRONTEND_BASE_URLS) push(b);
  return ordered;
}

/* ─── Utilities ──────────────────────────────────────────────────────────── */

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function formatEtaText(ms) {
  const totalSec = Math.max(1, Math.round(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (min <= 0) return `примерно ${sec} сек`;
  if (sec === 0) return `примерно ${min} мин`;
  return `примерно ${min} мин ${sec} сек`;
}

function firstNonEmpty(values) {
  for (const v of values) {
    if (v === undefined || v === null) continue;
    const s = String(v).trim();
    if (s) return s;
  }
  return "";
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function incMap(map, key, delta) {
  map.set(key, (map.get(key) || 0) + delta);
}

/* ─── Date helpers (MSK UTC+3) ───────────────────────────────────────────── */

function toMskShiftedDate(input) {
  const ms = input instanceof Date ? input.getTime() : Number(input || 0);
  return new Date(ms + MSK_OFFSET_MS);
}

function parseDateUtcPlus3(text) {
  const m = String(text || "").trim().match(/^(\d{2})\.(\d{2})\.(\d{4})\s+(\d{2}):(\d{2})$/);
  if (!m) return null;
  return new Date(Date.UTC(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4]) - 3, Number(m[5]), 0, 0));
}

function parseAnyDateToUtcMs(value) {
  const raw = String(value || "").trim();
  const d1 = parseDateUtcPlus3(raw);
  if (d1) return d1.getTime();
  const isoNoTz = raw.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/);
  if (isoNoTz) {
    const yyyy = Number(isoNoTz[1]), mm = Number(isoNoTz[2]), dd = Number(isoNoTz[3]);
    const HH = Number(isoNoTz[4] || 0), MM = Number(isoNoTz[5] || 0), SS = Number(isoNoTz[6] || 0);
    if ([yyyy, mm, dd, HH, MM, SS].every(Number.isFinite))
      return Date.UTC(yyyy, mm - 1, dd, HH - 3, MM, SS, 0);
  }
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

function bucketDayLabel(dUtc) {
  const msk = toMskShiftedDate(dUtc);
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth() + 1).padStart(2, "0")}-${String(msk.getUTCDate()).padStart(2, "0")}`;
}

function startOfMskDayUtcMs(msUtc) {
  const msk = toMskShiftedDate(msUtc);
  return Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), msk.getUTCDate(), 0, 0, 0, 0) - MSK_OFFSET_MS;
}

function startOfMskWeekUtcMs(msUtc) {
  const msk = toMskShiftedDate(msUtc);
  const dayMon0 = (msk.getUTCDay() + 6) % 7;
  return startOfMskDayUtcMs(msUtc) - dayMon0 * DAY_MS;
}

function startOfMskMonthUtcMs(msUtc) {
  const msk = toMskShiftedDate(msUtc);
  return Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth(), 1, 0, 0, 0, 0) - MSK_OFFSET_MS;
}

function mskDayLabel(msUtc) {
  return bucketDayLabel(new Date(msUtc));
}

/* ─── Money parsing ──────────────────────────────────────────────────────── */

function parseMoney(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : 0;
  const s = String(value || "").trim();
  if (!s) return 0;
  const n = Number(s.replace(/\s+/g, "").replace(",", "."));
  return Number.isFinite(n) ? n : 0;
}

/* ─── JWT helpers ────────────────────────────────────────────────────────── */

function decodeJwtPayload(token) {
  try {
    const parts = String(token || "").trim().split(".");
    if (parts.length < 2) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64 + "=".repeat((4 - (base64.length % 4 || 4)) % 4);
    return JSON.parse(atob(padded));
  } catch { return null; }
}

function isJwtExpired(token, skewSec = 60) {
  const payload = decodeJwtPayload(token);
  const exp = Number(payload?.exp);
  if (!Number.isFinite(exp)) return false;
  return exp <= Math.floor(Date.now() / 1000) + skewSec;
}

function extractBearerToken(rawValue) {
  const token = String(rawValue || "").replace(/^Bearer\s+/i, "").trim();
  if (!token || token.split(".").length < 3) return null;
  return token;
}

async function storeObservedBearerToken(rawValue, source = "unknown") {
  const token = extractBearerToken(rawValue);
  if (!token || isJwtExpired(token, 30)) return false;
  const stored = await extApi.storage.local.get([STORAGE_KEYS.jwtToken]);
  const current = String(stored?.[STORAGE_KEYS.jwtToken] || "").trim();
  if (current === token && !isJwtExpired(current, 30)) return true;
  const payload = { [STORAGE_KEYS.jwtToken]: token };
  const frontendBaseUrl = extractFrontendBaseUrlFromUrl(source);
  if (frontendBaseUrl) payload[getFrontendStorageKey(frontendBaseUrl)] = Date.now();
  await extApi.storage.local.set(payload);
  if (frontendBaseUrl) await setPreferredFrontendBaseUrl(frontendBaseUrl);
  return true;
}

async function getStoredToken() {
  const stored = await extApi.storage.local.get([STORAGE_KEYS.jwtToken]);
  const token = String(stored?.[STORAGE_KEYS.jwtToken] || "").trim();
  if (!token) return null;
  if (isJwtExpired(token)) {
    await extApi.storage.local.remove([STORAGE_KEYS.jwtToken]);
    return null;
  }
  return token;
}

/* ─── Error classification ───────────────────────────────────────────────── */

function isAuthTokenMessage(msg) {
  const s = String(msg || "");
  return s.includes("Expired JWT Token") || s.includes("Invalid JWT Token");
}

function isAuthTokenError(errorLike) {
  return isAuthTokenMessage(errorLike?.message || String(errorLike || ""));
}

function isNetworkFetchError(errorLike) {
  const msg = errorLike?.message || String(errorLike || "");
  return msg.includes("Failed to fetch") || msg.includes("NetworkError") ||
    msg.includes("Таймаут запроса") || msg.includes("AbortError") || msg.includes("Watchdog timeout");
}

/* ─── Watchdog ───────────────────────────────────────────────────────────── */

function createWatchdogError(scope, timeoutMs) {
  const error = new Error(`Watchdog timeout: ${scope} не отвечает дольше ${formatEtaText(timeoutMs)}`);
  error.name = "WatchdogTimeoutError";
  error.watchdog = true;
  return error;
}

async function runWithWatchdog(taskFactory, { scope, timeoutMs, onTimeout = null, extra = null }) {
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve().then(taskFactory),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          try { onTimeout?.(); } catch {}
          reject(createWatchdogError(scope, timeoutMs));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ─── compat helpers ─────────────────────────────────────────────────────── */

function getChromeRuntimeLastErrorMessage() {
  return String(globalThis.chrome?.runtime?.lastError?.message || "");
}

async function getTabById(tabId) {
  if ((globalThis.browser && extApi === globalThis.browser) || extApi.tabs.get.length <= 1) {
    return await extApi.tabs.get(tabId);
  }
  return await new Promise((resolve, reject) => {
    extApi.tabs.get(tabId, (tab) => {
      const err = getChromeRuntimeLastErrorMessage();
      if (err) { reject(new Error(err)); return; }
      resolve(tab);
    });
  });
}

async function executeScriptCompat({ tabId, func }) {
  if (extApi.scripting?.executeScript) {
    const options = { target: { tabId }, func };
    if (!IS_FIREFOX) options.world = "MAIN";
    return await extApi.scripting.executeScript(options);
  }
  if (extApi.tabs?.executeScript) {
    const results = await extApi.tabs.executeScript(tabId, { code: `(${String(func)})();` });
    return [{ result: Array.isArray(results) ? results[0] : results }];
  }
  throw new Error("executeScript API недоступен.");
}

function waitForTabComplete(tabId, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    let done = false;
    let timer = null;
    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      extApi.tabs.onUpdated.removeListener(onUpdated);
    };
    const finish = () => { cleanup(); resolve(); };
    const fail = (message) => {
      cleanup();
      reject(new Error(message));
    };
    const onUpdated = (id, info) => { if (id === tabId && info.status === "complete") finish(); };
    extApi.tabs.onUpdated.addListener(onUpdated);
    void getTabById(tabId).then(tt => { if (tt?.status === "complete") finish(); }).catch(e => fail(e?.message || "Не удалось получить вкладку."));
    timer = setTimeout(() => fail("Таймаут ожидания загрузки страницы."), timeoutMs);
  });
}

/* ─── API throttle ───────────────────────────────────────────────────────── */

async function throttleBeforeRequest() {
  const now = Date.now();
  const t = Math.max(API_THROTTLE.nextTs, API_THROTTLE.cooldownUntil);
  if (now < t) await sleep(t - now);
  API_THROTTLE.nextTs = Date.now() + API_THROTTLE.gapMs;
}

function throttleOn429(res) {
  const ra = res.headers?.get?.("Retry-After");
  const waitMs = (ra && /^\d+$/.test(ra)) ? Number(ra) * 1000 : 2000;
  API_THROTTLE.cooldownUntil = Math.max(API_THROTTLE.cooldownUntil, Date.now() + waitMs);
  API_THROTTLE.gapMs = Math.min(API_THROTTLE.maxGapMs, API_THROTTLE.gapMs + 200);
  API_THROTTLE.okStreak = 0;
}

function throttleOnOk() {
  API_THROTTLE.okStreak++;
  if (API_THROTTLE.okStreak >= 3) {
    API_THROTTLE.gapMs = Math.max(API_THROTTLE.minGapMs, API_THROTTLE.gapMs - 25);
    API_THROTTLE.okStreak = 0;
  }
}

/* ─── API transport ──────────────────────────────────────────────────────── */

async function callEndpoint({ endpoint, token, pageSize, pageNumber, extraBody = null, extraQuery = null, onRecovering = null }) {
  const MAX_RETRIES = 10;
  const REQUEST_TIMEOUT_MS = endpoint === "withdraw_stat" ? 30000 : 20000;
  const MAX_NETWORK_RETRIES = endpoint === "withdraw_stat" ? 2 : 1;

  const buildGetUrl = () => {
    const url = new URL(`https://author-stats.3ddd.ru/api/${endpoint}`);
    url.searchParams.set("pageSize", String(pageSize));
    url.searchParams.set("pageNumber", String(pageNumber));
    if (extraQuery) {
      for (const [k, v] of Object.entries(extraQuery)) {
        if (v !== undefined && v !== null && String(v).length) url.searchParams.set(k, String(v));
      }
    }
    return url.toString();
  };

  const fetchWithTimeout = async (url, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, Object.assign({}, init, { signal: controller.signal }));
    } catch (e) {
      if (e?.name === "AbortError") throw new Error(`Таймаут запроса (${endpoint}) после ${Math.round(REQUEST_TIMEOUT_MS / 1000)} сек`);
      throw e;
    } finally { clearTimeout(timer); }
  };

  const doGet = () => fetchWithTimeout(buildGetUrl(), {
    method: "GET",
    headers: { accept: "application/json, text/javascript, */*; q=0.01", authorization: `Bearer ${token}` }
  });

  const doPost = () => fetchWithTimeout(`https://author-stats.3ddd.ru/api/${endpoint}`, {
    method: "POST",
    headers: { accept: "application/json, text/javascript, */*; q=0.01", "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(Object.assign({ pageSize, pageNumber }, extraBody || {}))
  });

  const requestOnce = async () => {
    const mode = ENDPOINT_MODE.get(endpoint);
    if (mode === "GET") return doGet();
    if (mode === "POST") return doPost();
    const res = await doPost();
    if (res.status === 405) { ENDPOINT_MODE.set(endpoint, "GET"); return doGet(); }
    ENDPOINT_MODE.set(endpoint, "POST");
    return res;
  };

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await throttleBeforeRequest();
    let res;
    try {
      res = await requestOnce();
    } catch (e) {
      if (isNetworkFetchError(e) && attempt < MAX_NETWORK_RETRIES) {
        const retryDelayMs = Math.min(4000, 1200 * (attempt + 1));
        try { onRecovering?.({ type: "network", endpoint, attempt: attempt + 1, retryDelayMs, message: e?.message }); } catch {}
        await sleep(retryDelayMs);
        continue;
      }
      throw e;
    }
    if (res.status === 429) {
      throttleOn429(res);
      try { onRecovering?.({ type: "rate_limit", endpoint, attempt: attempt + 1, retryDelayMs: Math.max(500, API_THROTTLE.cooldownUntil - Date.now()), status: 429, message: "Лимит запросов" }); } catch {}
      continue;
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) {
      const msg = json?.message || text || `HTTP ${res.status}`;
      throw new Error(`API ошибка (${endpoint}): ${msg}`);
    }
    if (!json || json.success !== true) {
      throw new Error(`API вернуло неожиданный ответ (${endpoint})`);
    }
    throttleOnOk();
    return json;
  }
  throw new Error(`API 429: слишком много запросов (${endpoint}) — исчерпаны повторы`);
}

/* ─── Object identity & deduplication ───────────────────────────────────── */

function incomeObjectKey(o) {
  const explicitId = firstNonEmpty([o?.id, o?.saleId, o?.sale_id, o?.incomeId, o?.income_id, o?.transactionId, o?.transaction_id, o?.orderId, o?.order_id]);
  const modelKey = firstNonEmpty([o?.modelId, o?.model_id, o?.slug, o?.article, o?.articleId, o?.article_id, o?.title, o?.titleEn]);
  if (explicitId) return ["id", explicitId, o?.date || "", String(o?.royaltyAmount ?? "")].join("|");
  return ["fallback", o?.date || "", modelKey, String(o?.royaltyAmount ?? ""), o?.regSite || ""].join("|");
}

function buildObjectKeyCountMap(objects, keyFn) {
  const counts = new Map();
  for (const o of objects || []) {
    const key = keyFn(o);
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function subtractObjectsByKeyMultiplicity(objects, preferredObjects, keyFn) {
  const remaining = buildObjectKeyCountMap(preferredObjects, keyFn);
  const out = [];
  for (const o of objects || []) {
    const key = keyFn(o);
    const left = key ? (remaining.get(key) || 0) : 0;
    if (key && left > 0) {
      if (left === 1) remaining.delete(key);
      else remaining.set(key, left - 1);
      continue;
    }
    out.push(o);
  }
  return out;
}

function mergeObjectsByKeyMultiplicity(primaryObjects, secondaryObjects, keyFn) {
  const out = Array.isArray(primaryObjects) ? [...primaryObjects] : [];
  const primaryCounts = buildObjectKeyCountMap(primaryObjects, keyFn);
  const keptSecondaryCounts = new Map();
  for (const o of secondaryObjects || []) {
    const key = keyFn(o);
    if (!key) { out.push(o); continue; }
    const alreadyKept = keptSecondaryCounts.get(key) || 0;
    const allowed = Math.max(0, (primaryCounts.get(key) || 0) - alreadyKept);
    if (allowed > 0) { keptSecondaryCounts.set(key, alreadyKept + 1); continue; }
    out.push(o);
  }
  return out;
}

function mergeSalesWithWithdrawPriority(incomeObjects, withdrawObjects) {
  const filteredIncome = subtractObjectsByKeyMultiplicity(incomeObjects, withdrawObjects, incomeObjectKey);
  return {
    incomeOnly: filteredIncome,
    withdrawOnly: Array.isArray(withdrawObjects) ? [...withdrawObjects] : [],
    combined: [...filteredIncome, ...(Array.isArray(withdrawObjects) ? withdrawObjects : [])]
  };
}

/* ─── Sale object normalisation ──────────────────────────────────────────── */

function mapApiRowToSaleObject(r) {
  return {
    date: String(r?.date ?? r?.sale_date ?? r?.saleDate ?? r?.created_at ?? r?.createdAt ?? r?.datetime ?? ""),
    royaltyAmount: parseMoney(r?.royaltyAmount ?? r?.royalty_amount ?? r?.royalty ?? r?.amount ?? r?.sum ?? r?.value ?? 0),
    slug: firstNonEmpty([r?.slug, r?.model_slug]),
    title: firstNonEmpty([r?.title, r?.model_title]),
    titleEn: firstNonEmpty([r?.titleEn, r?.model_title_en]),
    regSite: firstNonEmpty([r?.regSite, r?.site, r?.reg_site]),
    firstImage: firstNonEmpty([r?.firstImage, r?.first_image]),
    id: firstNonEmpty([r?.id, r?.saleId, r?.sale_id, r?.incomeId, r?.income_id, r?.transactionId, r?.transaction_id, r?.orderId, r?.order_id])
  };
}

function compactSaleObject(item) {
  if (!item || typeof item !== "object") return null;
  const compact = {
    date: String(item?.date || ""),
    royaltyAmount: Number(item?.royaltyAmount || 0)
  };
  const explicitId = firstNonEmpty([item?.id, item?.saleId, item?.sale_id, item?.incomeId, item?.income_id, item?.transactionId, item?.transaction_id, item?.orderId, item?.order_id]);
  if (explicitId) compact.id = explicitId;
  const slug = firstNonEmpty([item?.slug]); if (slug) compact.slug = slug;
  const title = firstNonEmpty([item?.title]); if (title) compact.title = title;
  const titleEn = firstNonEmpty([item?.titleEn]); if (titleEn) compact.titleEn = titleEn;
  const regSite = firstNonEmpty([item?.regSite, item?.site]); if (regSite) compact.regSite = regSite;
  const firstImage = firstNonEmpty([item?.firstImage]); if (firstImage) compact.firstImage = firstImage;
  const modelId = firstNonEmpty([item?.modelId, item?.model_id]); if (modelId) compact.modelId = modelId;
  return compact;
}

function compactSalesArray(objects) {
  return (Array.isArray(objects) ? objects : []).map(compactSaleObject).filter(Boolean);
}

function compactWithdrawCacheMap(cacheMap) {
  const out = {};
  for (const [wid, entry] of Object.entries(cacheMap || {})) {
    if (!wid) continue;
    out[wid] = { objects: compactSalesArray(entry?.objects), cachedAt: Number(entry?.cachedAt || 0) || Date.now() };
  }
  return out;
}

function extractRowsFromResponse(json) {
  if (Array.isArray(json?.data?.objects)) return json.data.objects;
  if (Array.isArray(json?.data?.items)) return json.data.items;
  if (Array.isArray(json?.data?.rows)) return json.data.rows;
  if (Array.isArray(json?.data?.data)) return json.data.data;
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json?.result?.data)) return json.result.data;
  if (Array.isArray(json?.result)) return json.result;
  if (Array.isArray(json?.items)) return json.items;
  // shallow scan fallback
  const root = json && typeof json === "object" ? json : null;
  if (!root) return [];
  for (const v of Object.values(root)) {
    if (Array.isArray(v) && v.length && typeof v[0] === "object") return v;
    if (v && typeof v === "object") {
      for (const vv of Object.values(v)) {
        if (Array.isArray(vv) && vv.length && typeof vv[0] === "object") return vv;
      }
    }
  }
  return [];
}

/* ─── Site detection ─────────────────────────────────────────────────────── */

function detectSaleSite(item) {
  const raw = String(item?.regSite || item?.site || "").trim().toLowerCase();
  if (raw.includes("sky")) return "3DSky";
  if (raw.includes("3ddd")) return "3DDD";
  return Number(item?.royaltyAmount || 0) > 215 ? "3DSky" : "3DDD";
}

/* ─── IndexedDB — local sales cache ─────────────────────────────────────── */

const APP_DB = { name: "3dpulse-db", version: 1, stores: { withdrawSalesByWid: "withdrawSalesByWid", meta: "meta" } };
const SUBSCRIBER_API_BASE = {
  "https://3ddd.ru": "https://user-subscriber.3ddd.ru",
  "https://3dsky.org": "https://user-subscriber.3dsky.org"
};
const NOTIFY_HISTORY_TTL_MS = DAY_MS;
let appDbPromise = null;
let withdrawCacheMigrationPromise = null;

function idbRequest(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("IndexedDB request failed"));
  });
}

function idbTransactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error || new Error("IndexedDB transaction aborted"));
  });
}

function openAppDb() {
  if (appDbPromise) return appDbPromise;
  appDbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(APP_DB.name, APP_DB.version);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(APP_DB.stores.withdrawSalesByWid))
        db.createObjectStore(APP_DB.stores.withdrawSalesByWid, { keyPath: "wid" });
      if (!db.objectStoreNames.contains(APP_DB.stores.meta))
        db.createObjectStore(APP_DB.stores.meta, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Failed to open IndexedDB"));
  }).catch(e => { appDbPromise = null; throw e; });
  return appDbPromise;
}

async function idbGetAllWithdrawEntries() {
  const db = await openAppDb();
  const tx = db.transaction(APP_DB.stores.withdrawSalesByWid, "readonly");
  const rows = await idbRequest(tx.objectStore(APP_DB.stores.withdrawSalesByWid).getAll());
  await idbTransactionDone(tx);
  return Array.isArray(rows) ? rows : [];
}

async function idbPutWithdrawEntries(entriesMap) {
  const pairs = Object.entries(entriesMap || {});
  if (!pairs.length) return;
  const db = await openAppDb();
  const tx = db.transaction(APP_DB.stores.withdrawSalesByWid, "readwrite");
  const store = tx.objectStore(APP_DB.stores.withdrawSalesByWid);
  for (const [wid, entry] of pairs) {
    const safeWid = String(wid || "").trim();
    if (!safeWid) continue;
    store.put({ wid: safeWid, cachedAt: Number(entry?.cachedAt || 0) || Date.now(), objects: compactSalesArray(entry?.objects) });
  }
  await idbTransactionDone(tx);
}

async function idbClearWithdrawEntries() {
  const db = await openAppDb();
  const tx = db.transaction(APP_DB.stores.withdrawSalesByWid, "readwrite");
  tx.objectStore(APP_DB.stores.withdrawSalesByWid).clear();
  await idbTransactionDone(tx);
}

async function idbCountWithdrawEntries() {
  const db = await openAppDb();
  const tx = db.transaction(APP_DB.stores.withdrawSalesByWid, "readonly");
  const count = await idbRequest(tx.objectStore(APP_DB.stores.withdrawSalesByWid).count());
  await idbTransactionDone(tx);
  return Number(count || 0);
}

async function idbSetMetaValue(key, value) {
  const db = await openAppDb();
  const tx = db.transaction(APP_DB.stores.meta, "readwrite");
  tx.objectStore(APP_DB.stores.meta).put({ key: String(key || ""), value });
  await idbTransactionDone(tx);
}

function getWithdrawStatEntryKey(wid) {
  return `cachedWithdrawStat:${String(wid || "").trim()}`;
}

async function resolveWithdrawStatStorageCache() {
  const stored = await extApi.storage.local.get([STORAGE_KEYS.cachedWithdrawStatIndex, STORAGE_KEYS.cachedWithdrawStatById]);
  const index = stored?.[STORAGE_KEYS.cachedWithdrawStatIndex];
  if (index?.version === 2 && Array.isArray(index?.wids) && index.wids.length) {
    const entryKeys = index.wids.map(w => getWithdrawStatEntryKey(String(w || "").trim())).filter(Boolean);
    const entries = entryKeys.length ? await extApi.storage.local.get(entryKeys) : {};
    const out = {};
    for (const wid of index.wids) {
      const safeWid = String(wid || "").trim();
      if (!safeWid) continue;
      const entry = entries?.[getWithdrawStatEntryKey(safeWid)];
      if (!entry || typeof entry !== "object") continue;
      out[safeWid] = { objects: compactSalesArray(entry?.objects), cachedAt: Number(entry?.cachedAt || 0) || Date.now() };
    }
    return { cacheMap: out, storedIndex: index };
  }
  const raw = stored?.[STORAGE_KEYS.cachedWithdrawStatById];
  return { cacheMap: raw && typeof raw === "object" ? compactWithdrawCacheMap(raw) : {}, storedIndex: index || null };
}

async function cleanupWithdrawStatStorageCache(storedIndex = null) {
  const keysToRemove = [STORAGE_KEYS.cachedWithdrawStatById];
  if (storedIndex?.version === 2 && Array.isArray(storedIndex?.wids)) {
    for (const wid of storedIndex.wids) {
      const safeWid = String(wid || "").trim();
      if (safeWid) keysToRemove.push(getWithdrawStatEntryKey(safeWid));
    }
  }
  keysToRemove.push(STORAGE_KEYS.cachedWithdrawStatIndex);
  await extApi.storage.local.remove(Array.from(new Set(keysToRemove)));
}

async function setWithdrawCacheStorageSignal(extra = {}) {
  await extApi.storage.local.set({
    [STORAGE_KEYS.cachedWithdrawStatIndex]: Object.assign({ version: 3, backend: "idb", updatedAt: Date.now() }, extra || {})
  });
}

async function ensureWithdrawCacheMigratedToIndexedDb() {
  if (withdrawCacheMigrationPromise) return withdrawCacheMigrationPromise;
  withdrawCacheMigrationPromise = (async () => {
    const currentCount = await idbCountWithdrawEntries();
    const { cacheMap, storedIndex } = await resolveWithdrawStatStorageCache();
    const hasLocalCache = Object.keys(cacheMap || {}).length > 0;
    if (currentCount > 0) {
      if (hasLocalCache || storedIndex?.version === 2) {
        if (hasLocalCache) await idbPutWithdrawEntries(cacheMap);
        await cleanupWithdrawStatStorageCache(storedIndex);
        await setWithdrawCacheStorageSignal({ migrated: true });
      }
      return;
    }
    if (!hasLocalCache) return;
    await idbPutWithdrawEntries(cacheMap);
    await idbSetMetaValue("withdrawCacheMigratedAt", Date.now());
    await cleanupWithdrawStatStorageCache(storedIndex);
    await setWithdrawCacheStorageSignal({ migrated: true, widCount: Object.keys(cacheMap).length });
  })().finally(() => { withdrawCacheMigrationPromise = null; });
  return withdrawCacheMigrationPromise;
}

/* ─── Cache storage helpers ──────────────────────────────────────────────── */

async function getCachedSaleObjects() {
  const incomeObjects = await getIncomeCache();
  const withdrawById = await getWithdrawStatCache();
  const withdrawObjects = [];
  for (const [wid, entry] of Object.entries(withdrawById || {})) {
    if (!Array.isArray(entry?.objects)) continue;
    for (const o of entry.objects) withdrawObjects.push({ ...o, __withdrawId: wid });
  }
  return mergeSalesWithWithdrawPriority(incomeObjects, withdrawObjects).combined;
}

function dashboardNeedsPeriodHistory(dashboard) {
  if (!dashboard) return false;
  return !dashboard.recentMskWeeks?.current || !dashboard.recentMskMonths?.current;
}

async function enrichDashboardIfNeeded(dashboard) {
  if (!dashboardNeedsPeriodHistory(dashboard)) return dashboard;
  try {
    const objects = await getCachedSaleObjects();
    if (!objects.length) return dashboard;
    const rebuilt = buildDashboard(objects);
    const enriched = {
      ...dashboard,
      totals: rebuilt.totals,
      recentMskDays: rebuilt.recentMskDays,
      recentMskWeeks: rebuilt.recentMskWeeks,
      recentMskMonths: rebuilt.recentMskMonths,
      stats: rebuilt.stats
    };
    await setCachedPack({ dashboard: enriched });
    return enriched;
  } catch {
    return dashboard;
  }
}

async function getCachedPack() {
  const v = await extApi.storage.local.get([STORAGE_KEYS.cachedDashboard, STORAGE_KEYS.cachedUpdatedAt, STORAGE_KEYS.cachedLastError]);
  let dashboard = v?.[STORAGE_KEYS.cachedDashboard] || null;
  if (dashboard) dashboard = await enrichDashboardIfNeeded(dashboard);
  return {
    dashboard,
    updatedAt: v?.[STORAGE_KEYS.cachedUpdatedAt] || null,
    lastError: v?.[STORAGE_KEYS.cachedLastError] || null
  };
}

async function setCachedPack({ dashboard, updatedAt, lastError }) {
  const obj = {};
  if (dashboard !== undefined) obj[STORAGE_KEYS.cachedDashboard] = dashboard;
  if (updatedAt !== undefined) obj[STORAGE_KEYS.cachedUpdatedAt] = updatedAt;
  if (lastError !== undefined) obj[STORAGE_KEYS.cachedLastError] = lastError;
  await extApi.storage.local.set(obj);
}

async function getIncomeCache() {
  const v = await extApi.storage.local.get([STORAGE_KEYS.cachedIncomeObjects]);
  const raw = v?.[STORAGE_KEYS.cachedIncomeObjects];
  return Array.isArray(raw) ? raw : [];
}

async function setIncomeCache(objects) {
  await extApi.storage.local.set({ [STORAGE_KEYS.cachedIncomeObjects]: Array.isArray(objects) ? objects : [] });
}

async function getWithdrawStatCache() {
  try {
    await ensureWithdrawCacheMigratedToIndexedDb();
    const rows = await idbGetAllWithdrawEntries();
    const out = {};
    for (const row of rows) {
      const safeWid = String(row?.wid || "").trim();
      if (!safeWid) continue;
      out[safeWid] = { objects: compactSalesArray(row?.objects), cachedAt: Number(row?.cachedAt || 0) || Date.now() };
    }
    if (Object.keys(out).length) return out;
  } catch (e) {
  }
  const { cacheMap } = await resolveWithdrawStatStorageCache();
  return compactWithdrawCacheMap(cacheMap);
}

async function setWithdrawStatCacheEntries(entries) {
  if (!entries || !Object.keys(entries).length) return;
  const normalizedEntries = compactWithdrawCacheMap(entries);
  try {
    await ensureWithdrawCacheMigratedToIndexedDb();
    await idbPutWithdrawEntries(normalizedEntries);
    await idbSetMetaValue("withdrawCacheLastWriteAt", Date.now());
    await setWithdrawCacheStorageSignal();
    return;
  } catch (e) {
  }
  // fallback: storage.local v2 index
  const { cacheMap: current, storedIndex } = await resolveWithdrawStatStorageCache();
  const merged = Object.assign({}, current, normalizedEntries);
  const payload = { [STORAGE_KEYS.cachedWithdrawStatIndex]: { version: 2, wids: Object.keys(merged), updatedAt: Date.now() } };
  for (const [wid, entry] of Object.entries(normalizedEntries)) {
    payload[getWithdrawStatEntryKey(wid)] = { wid, cachedAt: Number(entry?.cachedAt || 0) || Date.now(), objects: compactSalesArray(entry?.objects) };
  }
  await extApi.storage.local.set(payload);
}

async function getStoredWithdrawIds() {
  const stored = await extApi.storage.local.get([STORAGE_KEYS.withdrawIds]);
  const raw = (stored?.[STORAGE_KEYS.withdrawIds] || "").trim();
  if (!raw) return [];
  return raw.split(",").map(s => s.trim()).filter(Boolean);
}

/* ─── Frontend session detection ─────────────────────────────────────────── */

async function probeFrontendSession(baseUrl) {
  const safeBaseUrl = normalizeFrontendBaseUrl(baseUrl);
  if (!safeBaseUrl) return { baseUrl: null, authenticated: false, error: "invalid_base_url" };
  const probeUrl = `${safeBaseUrl}/user/income_new?codex_probe=${Date.now()}`;
  try {
    const res = await fetch(probeUrl, { method: "GET", credentials: "include", cache: "no-store", redirect: "follow" });
    const finalUrl = String(res?.url || probeUrl);
    const text = await res.text();
    const loginDetected = /\/auth\/login/i.test(finalUrl) || /name=["']password["']|type=["']password["']|\/auth\/login/i.test(text);
    return { baseUrl: safeBaseUrl, authenticated: !!res.ok && !loginDetected, finalUrl, status: res.status, error: null };
  } catch (e) {
    return { baseUrl: safeBaseUrl, authenticated: false, finalUrl: null, status: null, error: e?.message || String(e) };
  }
}

async function detectActiveFrontendSession() {
  const observed = await getObservedFrontendActivity();
  const candidateBaseUrls = await getFrontendCandidateBaseUrls(observed.preferredBaseUrl);
  const tabs = await extApi.tabs.query({ url: FRONTEND_BASE_URLS.map(b => `${b}/*`) }).catch(() => []);
  const openTabSignals = {
    "https://3ddd.ru": tabs.some(t => extractFrontendBaseUrlFromUrl(t?.url) === "https://3ddd.ru"),
    "https://3dsky.org": tabs.some(t => extractFrontendBaseUrlFromUrl(t?.url) === "https://3dsky.org")
  };
  const probeResults = [];
  for (const baseUrl of candidateBaseUrls) probeResults.push(await probeFrontendSession(baseUrl));
  const authenticated = probeResults.filter(r => r.authenticated).map(r => r.baseUrl);
  let state = "none";
  if (authenticated.length === 1) state = authenticated[0] === "https://3dsky.org" ? "3dsky" : "3ddd";
  else if (authenticated.length > 1) state = "both";
  if (state === "none" && IS_FIREFOX) {
    const openBases = FRONTEND_BASE_URLS.filter(b => openTabSignals[b]);
    if (openBases.length === 1) state = openBases[0] === "https://3dsky.org" ? "3dsky" : "3ddd";
    else if (openBases.length > 1) state = "both";
  }
  let preferredBaseUrl = null;
  if (state === "3ddd") preferredBaseUrl = "https://3ddd.ru";
  else if (state === "3dsky") preferredBaseUrl = "https://3dsky.org";
  else if (state === "both") {
    const byObserved = authenticated.map(b => ({ baseUrl: b, at: Number(observed[b] || 0) })).sort((a, b) => b.at - a.at)[0];
    preferredBaseUrl = (byObserved?.at ? byObserved.baseUrl : null)
      || (authenticated.includes(observed.preferredBaseUrl) ? observed.preferredBaseUrl : null)
      || (authenticated.find(b => openTabSignals[b]) || null)
      || authenticated[0];
  }
  const result = {
    state,
    preferredBaseUrl: preferredBaseUrl || observed.preferredBaseUrl || DEFAULT_FRONTEND_BASE_URL,
    candidateBaseUrls,
    signals: {
      observed3dddAt: Number(observed["https://3ddd.ru"] || 0),
      observed3dskyAt: Number(observed["https://3dsky.org"] || 0),
      openTab3ddd: openTabSignals["https://3ddd.ru"],
      openTab3dsky: openTabSignals["https://3dsky.org"],
      probe3ddd: probeResults.find(r => r.baseUrl === "https://3ddd.ru")?.authenticated || false,
      probe3dsky: probeResults.find(r => r.baseUrl === "https://3dsky.org")?.authenticated || false
    },
    probeResults
  };
  return result;
}

/* ─── Token acquisition (autoToken) ─────────────────────────────────────── */

async function autoToken() {
  const frontendSession = await detectActiveFrontendSession();
  if (frontendSession.state === "none") {
    throw new Error("Не найдена активная сессия 3DDD / 3DSky. Сначала войди в аккаунт на 3ddd.ru или 3dsky.org, затем повтори попытку.");
  }
  const preferredBaseUrl = frontendSession.preferredBaseUrl || await getPreferredFrontendBaseUrl();
  const candidateBaseUrls = frontendSession.candidateBaseUrls?.length
    ? [preferredBaseUrl, ...frontendSession.candidateBaseUrls.filter(b => b !== preferredBaseUrl)]
    : await getFrontendCandidateBaseUrls(preferredBaseUrl);
  const incomePath = "/user/income_new";
  const incomePatterns = FRONTEND_BASE_URLS.map(b => `${b}${incomePath}*`);
  let token = null;
  let resolvedBaseUrl = null;

  for (let domainIndex = 0; domainIndex < candidateBaseUrls.length && !token; domainIndex++) {
    const activeBaseUrl = candidateBaseUrls[domainIndex];
    const tabs = await extApi.tabs.query({ url: incomePatterns });
    let createdTabId = null;
    const matchingTab = tabs.find(t => extractFrontendBaseUrlFromUrl(t?.url) === activeBaseUrl);
    let tabId = matchingTab?.id || null;

    const navigateIncomePage = async (attemptNo) => {
      const url = `${activeBaseUrl}${incomePath}?codex_refresh=${Date.now()}_${attemptNo}`;
      if (!tabId) {
        const t = await extApi.tabs.create({ url, active: false });
        createdTabId = t.id; tabId = t.id; return;
      }
      try { await extApi.tabs.update(tabId, { url }); }
      catch { await extApi.tabs.reload(tabId, { bypassCache: true }); }
    };

    const pageAttempts = 3;
    for (let pageAttempt = 1; pageAttempt <= pageAttempts && !token; pageAttempt++) {
      try {
        await navigateIncomePage(pageAttempt);
        await waitForTabComplete(tabId, 25000);
        await sleep(1200);

        token = await runWithWatchdog(async () => {
          for (let attempt = 0; attempt < 30; attempt++) {
            const [{ result }] = await executeScriptCompat({
              tabId,
              func: () => {
                const norm = v => String(v || "").replace(/^Bearer\s+/i, "").trim();
                const decodePayload = token => {
                  try {
                    const parts = String(token || "").split(".");
                    if (parts.length < 2) return null;
                    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
                    const padded = base64 + "=".repeat((4 - (base64.length % 4 || 4)) % 4);
                    return JSON.parse(atob(padded));
                  } catch { return null; }
                };
                const looksLikeJwt = s => { const t = norm(s); return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t) && t.length > 60; };
                const isFreshJwt = s => {
                  const t = norm(s); if (!looksLikeJwt(t)) return false;
                  const exp = Number(decodePayload(t)?.exp);
                  if (!Number.isFinite(exp)) return true;
                  return exp > Math.floor(Date.now() / 1000) + 60;
                };
                const candidates = [];
                const pullFromStorage = store => {
                  if (!store) return;
                  for (const k of ["access_token","accessToken","token","jwt","auth_token","Authorization"]) {
                    const v = store.getItem(k); if (v) candidates.push(v);
                  }
                  for (let i = 0; i < store.length; i++) {
                    const k = store.key(i);
                    if (!k || !/token|auth|jwt|access/i.test(k)) continue;
                    const v = store.getItem(k); if (v) candidates.push(v);
                  }
                };
                pullFromStorage(window.localStorage);
                pullFromStorage(window.sessionStorage);
                for (const v of [...candidates]) {
                  if (typeof v === "string" && v.startsWith("{") && v.includes("token")) {
                    try { const obj = JSON.parse(v); const cand = obj.access_token || obj.token || obj.jwt || obj.accessToken; if (cand) candidates.push(cand); } catch {}
                  }
                }
                try {
                  document.cookie.split(";").forEach(p => { const val = p.split("=").slice(1).join("="); if (val) candidates.push(decodeURIComponent(val)); });
                } catch {}
                try {
                  const w = window.wrappedJSObject || window;
                  for (const v of [w.__NUXT__?.state?.auth?.token, w.__INITIAL_STATE__?.auth?.token, w.__APP_STATE__?.auth?.token].filter(Boolean)) candidates.push(v);
                } catch {}
                for (const c of candidates) { const t = norm(c); if (isFreshJwt(t)) return { token: t, hasExpiredCandidate: false }; }
                for (const c of candidates) { const t = norm(c); if (looksLikeJwt(t)) return { token: null, hasExpiredCandidate: true }; }
                return { token: null, hasExpiredCandidate: false };
              }
            });
            if (result?.token) return result.token;
            await sleep(result?.hasExpiredCandidate ? 700 : 350);
          }
          return null;
        }, {
          scope: "token pickup", timeoutMs: 22000,
          extra: { pageAttempt, frontendBaseUrl: activeBaseUrl }
        });
      } catch (e) {
        if (pageAttempt >= pageAttempts) break;
        continue;
      }
    }

    if (createdTabId) { try { await extApi.tabs.remove(createdTabId); } catch {} }
    if (token) { resolvedBaseUrl = activeBaseUrl; break; }
  }

  if (!token) throw new Error("Не нашёл свежий токен. Убедись, что ты залогинен на 3ddd.ru или 3dsky.org и повтори.");
  await setPreferredFrontendBaseUrl(resolvedBaseUrl || preferredBaseUrl);
  return token;
}

/* ─── Withdraw history discovery (incremental) ───────────────────────────── */

function extractWithdrawIdsFromHtml(html) {
  const out = [];
  // Поддерживаем оба формата: /user/withdraw_stat/ABC123 и href с UUID-подобными ID
  const patterns = [
    /href="\/user\/withdraw_stat\/([A-Za-z0-9_-]+)"/g,
    /\/user\/withdraw_stat\/([A-Za-z0-9_-]+)/g
  ];
  const seen = new Set();
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(html)) !== null) {
      const id = String(m[1] || "").trim();
      if (id.length >= 4 && !seen.has(id)) { seen.add(id); out.push(id); }
    }
  }
  return out;
}

function detectWithdrawHistoryMaxPage(html) {
  const patterns = [/withdraw_history\?page=(\d+)/g, /withdraw_history\/\?page=(\d+)/g, /user\/withdraw_history\?page=(\d+)/g];
  let max = 1;
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(html)) !== null) max = Math.max(max, Number(m[1]) || 1);
  }
  return max;
}

async function fetchWithdrawHistoryPage(page = 1, baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const safeBaseUrl = normalizeFrontendBaseUrl(baseUrl) || DEFAULT_FRONTEND_BASE_URL;
  const url = page > 1 ? `${safeBaseUrl}/user/withdraw_history?page=${page}` : `${safeBaseUrl}/user/withdraw_history`;
  const REQUEST_TIMEOUT_MS = 25000;
  const MAX_RETRIES = 8;
  // Небольшая пауза между страницами для снижения нагрузки на сервер
  await sleep(600 + Math.min(800, (page - 1) * 20));

  const fetchWithTimeout = async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { method: "GET", credentials: "include", cache: "no-store", signal: controller.signal });
    } catch (e) {
      if (e?.name === "AbortError") throw new Error(`Таймаут запроса (withdraw_history) после ${Math.round(REQUEST_TIMEOUT_MS / 1000)} сек`);
      throw e;
    } finally { clearTimeout(timer); }
  };

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const r = await fetchWithTimeout();
      if (r.status === 429) {
        const ra = r.headers?.get?.("Retry-After");
        const retryDelayMs = ra && /^\d+$/.test(ra) ? Number(ra) * 1000 : Math.min(12000, 2500 + attempt * 1800);
        await sleep(retryDelayMs);
        continue;
      }
      if (!r.ok) throw new Error(`HTTP ${r.status} при загрузке ${url}`);
      return await r.text();
    } catch (e) {
      if (isNetworkFetchError(e) && attempt < MAX_RETRIES) {
        const retryDelayMs = Math.min(10000, 1800 + attempt * 1400);
        await sleep(retryDelayMs);
        continue;
      }
      throw e;
    }
  }
  throw new Error(`Не удалось загрузить страницу ${page} истории выплат после всех попыток.`);
}

async function detectWithdrawIdsIncremental(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const knownIds = await getStoredWithdrawIds();
  const knownSet = new Set(knownIds);
  const merged = [];
  const mergedSet = new Set();
  const newIds = [];
  let pagesChecked = 0;
  let stoppedOnKnown = false;
  let firstKnownPage = null;
  let pagesAfterKnownRead = 0;
  const pagesAfterKnownSafety = 1;

  const pushIds = (ids) => { for (const id of ids) { if (!mergedSet.has(id)) { mergedSet.add(id); merged.push(id); } } };
  const persistProgress = async () => {
    if (!merged.length) return;
    try { await extApi.storage.local.set({ [STORAGE_KEYS.withdrawIds]: Array.from(new Set(merged)).join(", ") }); } catch {}
  };

  const firstHtml = await fetchWithdrawHistoryPage(1, baseUrl);
  const maxPage = detectWithdrawHistoryMaxPage(firstHtml);
  const firstIds = extractWithdrawIdsFromHtml(firstHtml);
  pagesChecked = 1;
  pushIds(firstIds);
  await persistProgress();
  if (firstIds.some(id => knownSet.has(id))) { stoppedOnKnown = true; firstKnownPage = 1; }
  else newIds.push(...firstIds.filter(id => !knownSet.has(id)));

  for (let page = 2; page <= maxPage; page++) {
    if (stoppedOnKnown && pagesAfterKnownRead >= pagesAfterKnownSafety) break;
    const html = await fetchWithdrawHistoryPage(page, baseUrl);
    const ids = extractWithdrawIdsFromHtml(html);
    pagesChecked += 1;
    pushIds(ids);
    await persistProgress();
    const pageHasKnown = ids.some(id => knownSet.has(id));
    if (!stoppedOnKnown && pageHasKnown) { stoppedOnKnown = true; firstKnownPage = page; }
    if (stoppedOnKnown) pagesAfterKnownRead += 1;
    else newIds.push(...ids.filter(id => !knownSet.has(id)));
  }

  for (const id of knownIds) { if (!mergedSet.has(id)) merged.push(id); }
  const mergedIds = Array.from(new Set(merged));
  if (mergedIds.length) await extApi.storage.local.set({ [STORAGE_KEYS.withdrawIds]: mergedIds.join(", ") });

  return {
    allIds: mergedIds,
    newIds: Array.from(new Set(newIds)),
    stats: { knownCount: knownIds.length, totalAfterMerge: mergedIds.length, newCount: newIds.length, pagesChecked, stoppedOnKnown, firstKnownPage }
  };
}

/* ─── Income data fetching (incremental) ─────────────────────────────────── */

async function fetchIncomeObjectsIncremental(token) {
  const cachedIncome = await getIncomeCache();
  const cachedKeyCounts = buildObjectKeyCountMap(cachedIncome, incomeObjectKey);
  const seenKeyCounts = new Map();
  const pageSize = 200;
  let pageNumber = 1;
  let stoppedOnKnown = false;
  let firstKnownPage = null;
  const newObjects = [];

  while (true) {
    let json;
    try {
      json = await runWithWatchdog(
        () => callEndpoint({ endpoint: "income", token, pageSize, pageNumber }),
        { scope: "income page", timeoutMs: 65000, extra: { pageNumber } }
      );
    } catch (e) {
      throw e;
    }

    const arr = extractRowsFromResponse(json);
    let pageNewCount = 0;
    for (const item of arr) {
      const o = mapApiRowToSaleObject(item);
      const key = incomeObjectKey(o);
      if (!key) { newObjects.push(o); pageNewCount += 1; continue; }
      const seenCount = (seenKeyCounts.get(key) || 0) + 1;
      seenKeyCounts.set(key, seenCount);
      if (seenCount <= (cachedKeyCounts.get(key) || 0)) continue;
      newObjects.push(o);
      pageNewCount += 1;
    }
    if (pageNewCount === 0 && cachedIncome.length) { stoppedOnKnown = true; firstKnownPage = pageNumber; }
    if (stoppedOnKnown || arr.length < pageSize) break;
    pageNumber += 1;
    if (pageNumber > 5000) break;
  }

  const mergedObjects = mergeObjectsByKeyMultiplicity(newObjects, cachedIncome, incomeObjectKey);
  if (newObjects.length || !cachedIncome.length) await setIncomeCache(mergedObjects);

  return {
    objects: mergedObjects,
    newSalesCount: newObjects.length
  };
}

/* ─── Withdraw stat fetching (parallel workers) ──────────────────────────── */

async function fetchPagedObjects(token, endpoint, opts = null) {
  const startedAt = Date.now();
  const pageSize = 100;
  let pageNumber = 1;
  let pagesFetched = 0;
  const out = [];
  while (true) {
    const json = await callEndpoint({ endpoint, token, pageSize, pageNumber, extraBody: opts?.extraBody || null, extraQuery: opts?.extraQuery || null });
    const arr = extractRowsFromResponse(json);
    pagesFetched += 1;
    out.push(...arr.map(r => mapApiRowToSaleObject(r)));
    if (arr.length < pageSize) break;
    pageNumber += 1;
    if (pageNumber > 5000) break;
  }
  return { objects: out, pagesFetched, timingMs: elapsedMs(startedAt) };
}

/* ─── Full data pipeline ─────────────────────────────────────────────────── */

async function fetchAllData(token) {
  const preferredFrontendBaseUrl = await getPreferredFrontendBaseUrl();

  const income = await fetchIncomeObjectsIncremental(token);

  let withdrawIds = await getStoredWithdrawIds();
  try {
    const wd = await detectWithdrawIdsIncremental(preferredFrontendBaseUrl);
    withdrawIds = wd.allIds;
  } catch {}

  let withdraw = { objects: [], error: null };

  if (withdrawIds.length) {
    const cachedById = await getWithdrawStatCache();
    const cachedObjects = [];
    const queue = [];
    let networkAbortError = null;
    let degradedToSingle = false;
    let recoveryAttempts = 0;
    let recoveryCooldownUntil = 0;
    let successStreakAfterRecovery = 0;
    const widAttempts = Object.create(null);

    for (const wid of withdrawIds) {
      const cachedEntry = cachedById?.[wid];
      if (cachedEntry && Array.isArray(cachedEntry.objects)) {
        cachedObjects.push(...cachedEntry.objects.map(o => ({ ...o, __withdrawId: wid })));
      } else {
        queue.push(wid);
      }
    }
    const baseConcurrency = 2;
    let currentConcurrency = baseConcurrency;

    async function beginNetworkRecovery() {
      recoveryAttempts += 1;
      currentConcurrency = 1;
      degradedToSingle = true;
      successStreakAfterRecovery = 0;
      const waitMs = Math.min(7000, 1800 + (recoveryAttempts - 1) * 1400);
      recoveryCooldownUntil = Math.max(recoveryCooldownUntil, Date.now() + waitMs);
      await sleep(waitMs);
    }

    async function worker(workerIndex) {
      const localAll = [];
      let localErr = "";
      while (queue.length) {
        if (workerIndex >= currentConcurrency) { await sleep(220); continue; }
        if (Date.now() < recoveryCooldownUntil) { await sleep(Math.min(350, recoveryCooldownUntil - Date.now())); continue; }
        const wid = queue.shift();
        if (!wid) break;
        try {
          const r = await runWithWatchdog(
            () => fetchPagedObjects(token, "withdraw_stat", { extraBody: { transaction_withdraw_id: wid }, extraQuery: { transaction_withdraw_id: wid } }),
            { scope: "withdraw_stat wid", timeoutMs: 120000, extra: { wid } }
          );
          await setWithdrawStatCacheEntries({ [wid]: { objects: r.objects, cachedAt: Date.now() } });
          localAll.push(...r.objects.map(o => ({ ...o, __withdrawId: wid })));
          delete widAttempts[wid];
          if (currentConcurrency < baseConcurrency) {
            successStreakAfterRecovery += 1;
            if (successStreakAfterRecovery >= 3) { currentConcurrency = baseConcurrency; successStreakAfterRecovery = 0; }
          }
        } catch (e) {
          if (isAuthTokenError(e)) throw e;
          if (isNetworkFetchError(e)) {
            widAttempts[wid] = (widAttempts[wid] || 0) + 1;
            if (widAttempts[wid] <= 2) { queue.unshift(wid); await beginNetworkRecovery(); continue; }
            networkAbortError = e;
          }
          localErr += `${wid}: ${e?.message || String(e)}\n`;
        }
      }
      return { localAll, localErr };
    }

    const results = await Promise.all(Array.from({ length: baseConcurrency }, (_, i) => worker(i)));
    const fetchedAll = results.flatMap(r => r.localAll);
    const err = results.map(r => r.localErr).join("").trim();
    const mergedWithdrawObjects = mergeObjectsByKeyMultiplicity(fetchedAll, cachedObjects, incomeObjectKey);

    withdraw = {
      objects: mergedWithdrawObjects,
      error: networkAbortError
        ? `Не все данные withdraw_stat удалось восстановить после сетевого сбоя.${degradedToSingle ? " Параллелизм был снижен." : ""}\n${err}`.trim()
        : (err || null)
    };
  }

  const mergedSales = mergeSalesWithWithdrawPriority(income.objects, withdraw.objects);
  const taggedIncome = mergedSales.incomeOnly.map(o => ({ ...o, __source: "income" }));
  const taggedWithdraw = mergedSales.withdrawOnly.map(o => ({ ...o, __source: "withdraw_stat" }));

  return {
    objects: [...taggedIncome, ...taggedWithdraw],
    withdrawError: withdraw.error,
    newSalesCount: income.newSalesCount || 0
  };
}

/* ─── Dashboard builder ──────────────────────────────────────────────────── */

function buildDashboard(objects) {
  const now = Date.now();
  const nowMsk = toMskShiftedDate(now);
  const startTodayUtc = new Date(Date.UTC(nowMsk.getUTCFullYear(), nowMsk.getUTCMonth(), nowMsk.getUTCDate(), 0, 0, 0, 0) - MSK_OFFSET_MS);
  const weekStart = startOfMskWeekUtcMs(now);
  const monthStart = startOfMskMonthUtcMs(now);
  const yearStart = Date.UTC(nowMsk.getUTCFullYear(), 0, 1, 0, 0, 0, 0) - MSK_OFFSET_MS;

  const windows = {
    today: { start: startTodayUtc.getTime(), end: now },
    week: { start: weekStart, end: now },
    month: { start: monthStart, end: now }
  };

  const sums = { today: 0, week: 0, month: 0, ytd: 0, all: 0 };
  let totalSalesAll = 0;

  const dayTotals = new Map();
  const daySalesCount = new Map();
  const daySkySalesCount = new Map();
  const weekBuckets = new Map();
  const monthBuckets = new Map();

  const bumpBucket = (map, key, sum, isSky) => {
    const row = map.get(key) || { total: 0, sales: 0, skySales: 0 };
    row.total += sum;
    row.sales += 1;
    if (isSky) row.skySales += 1;
    map.set(key, row);
  };

  for (const o of objects) {
    const sum = parseMoney(o.royaltyAmount);
    const t = (o.ts && Number(o.ts) > 0) ? Number(o.ts) : parseAnyDateToUtcMs(o.date);
    if (!t) continue;

    sums.all += sum;
    totalSalesAll += 1;

    const inW = (w) => t >= windows[w].start && t < windows[w].end;
    if (inW("today")) sums.today += sum;
    if (inW("week")) sums.week += sum;
    if (inW("month")) sums.month += sum;
    if (t >= yearStart) sums.ytd += sum;

    const isSky = detectSaleSite(o) === "3DSky";
    const dayKey = bucketDayLabel(new Date(t));
    incMap(dayTotals, dayKey, sum);
    incMap(daySalesCount, dayKey, 1);
    if (isSky) incMap(daySkySalesCount, dayKey, 1);

    bumpBucket(weekBuckets, startOfMskWeekUtcMs(t), sum, isSky);
    bumpBucket(monthBuckets, mskMonthKey(t), sum, isSky);
  }

  const weekKeyToData = new Map();
  for (const [key, row] of weekBuckets) {
    weekKeyToData.set(key, { total: row.total, sales: row.sales, skySales: row.skySales });
  }
  const monthKeyToData = new Map();
  for (const [key, row] of monthBuckets) {
    monthKeyToData.set(key, { total: row.total, sales: row.sales, skySales: row.skySales });
  }

  const todayStart = startTodayUtc.getTime();
  const todayYmd = mskDayLabel(todayStart);
  const dayEarlier = [];
  for (let i = 1; i <= 3; i++) {
    const ymd = mskDayLabel(todayStart - i * DAY_MS);
    dayEarlier.push({
      ymd,
      label: ymd.slice(8) + "." + ymd.slice(5, 7),
      total: roundMoney(dayTotals.get(ymd) || 0),
      sales: daySalesCount.get(ymd) || 0,
      skySales: daySkySalesCount.get(ymd) || 0
    });
  }

  const weekEarlierKeys = [];
  for (let i = 1; i <= 3; i++) weekEarlierKeys.push(weekStart - i * 7 * DAY_MS);
  const monthEarlierKeys = [];
  for (let i = 1; i <= 3; i++) {
    const msk = toMskShiftedDate(monthStart);
    monthEarlierKeys.push(mskMonthKey(Date.UTC(msk.getUTCFullYear(), msk.getUTCMonth() - i, 1, 0, 0, 0, 0) - MSK_OFFSET_MS));
  }

  return {
    totals: {
      today: roundMoney(sums.today),
      week: roundMoney(sums.week),
      month: roundMoney(sums.month),
      yearToDate: roundMoney(sums.ytd),
      allTime: roundMoney(sums.all)
    },
    recentMskDays: {
      today: {
        ymd: todayYmd,
        label: ymd_ddmm(todayYmd),
        total: roundMoney(dayTotals.get(todayYmd) || 0),
        sales: daySalesCount.get(todayYmd) || 0,
        skySales: daySkySalesCount.get(todayYmd) || 0
      },
      earlier: dayEarlier
    },
    recentMskWeeks: buildPeriodHistory(weekStart, weekKeyToData, weekEarlierKeys, weekRangeLabel),
    recentMskMonths: buildPeriodHistory(mskMonthKey(monthStart), monthKeyToData, monthEarlierKeys, ym_label),
    stats: { totalSalesAll },
    warnings: []
  };
}

function ymd_ddmm(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return ymd;
  return `${m[3]}.${m[2]}`;
}

const MSK_MONTH_SHORT = ["янв", "фев", "мар", "апр", "май", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];

function mskMonthKey(msUtc) {
  const msk = toMskShiftedDate(msUtc);
  return `${msk.getUTCFullYear()}-${String(msk.getUTCMonth() + 1).padStart(2, "0")}`;
}

function ym_label(ym) {
  const m = String(ym || "").match(/^(\d{4})-(\d{2})$/);
  if (!m) return ym;
  return `${MSK_MONTH_SHORT[Number(m[2]) - 1]} ${m[1]}`;
}

function weekRangeLabel(weekStartMs) {
  const start = ymd_ddmm(mskDayLabel(weekStartMs));
  const end = ymd_ddmm(mskDayLabel(weekStartMs + 6 * DAY_MS));
  return `${start}–${end}`;
}

function buildPeriodHistory(currentKey, keyToData, earlierKeys, labelFn) {
  const cur = keyToData.get(currentKey) || { total: 0, sales: 0, skySales: 0 };
  return {
    current: {
      key: currentKey,
      label: labelFn(currentKey),
      total: roundMoney(cur.total),
      sales: cur.sales,
      skySales: cur.skySales
    },
    earlier: earlierKeys.map((key) => {
      const row = keyToData.get(key) || { total: 0, sales: 0, skySales: 0 };
      return {
        key,
        label: labelFn(key),
        total: roundMoney(row.total),
        sales: row.sales,
        skySales: row.skySales
      };
    })
  };
}

/* ─── Dashboard runner ───────────────────────────────────────────────────── */

async function runDashboard(mode) {
  let token = await getStoredToken();
  if (!token && mode !== "manual") {
    token = await autoToken();
    await extApi.storage.local.set({ [STORAGE_KEYS.jwtToken]: token });
  }
  if (!token) throw new Error("Не задан токен. Войди на 3ddd.ru или 3dsky.org и повтори.");

  const loadDashboard = async (activeToken) => {
    const all = await fetchAllData(activeToken);
    const dash = buildDashboard(all.objects);
    if (all.withdrawError) {
      dash.warnings = [`Выплаты: ${all.withdrawError}`, ...(dash.warnings || [])];
    }
    dash.meta = {
      withdrawError: all.withdrawError,
      newSalesCount: all.newSalesCount || 0,
      generatedAt: Date.now()
    };
    return dash;
  };

  try {
    return await loadDashboard(token);
  } catch (e) {
    if (isAuthTokenError(e) && mode !== "manual") {
      const newToken = await autoToken();
      await extApi.storage.local.set({ [STORAGE_KEYS.jwtToken]: newToken });
      return await loadDashboard(newToken);
    }
    throw e;
  }
}

/* ─── Refresh & cache orchestration ─────────────────────────────────────── */

async function refreshAndCache(mode = "auto") {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const dash = await runDashboard(mode);
      const now = Date.now();
      await setCachedPack({ dashboard: dash, updatedAt: now, lastError: null });
      return { ok: true, dashboard: dash, updatedAt: now };
    } catch (e) {
      const msg = e?.message || String(e);
      await setCachedPack({ lastError: msg });
      return { ok: false, error: msg };
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

/* ─── In-extension notifications ─────────────────────────────────────────── */

const SALE_ALARM_NAME = "sale_poll";

function formatMoneyRu(v) {
  return (Number(v) || 0).toLocaleString("ru-RU", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function pruneNotifyHistory(list) {
  const cutoff = Date.now() - NOTIFY_HISTORY_TTL_MS;
  const rows = (Array.isArray(list) ? list : []).filter((item) => Number(item?.at || 0) >= cutoff);
  return rows.slice(0, 300);
}

async function migrateLegacySaleInbox() {
  try {
    const v = await extApi.storage.local.get([STORAGE_KEYS.saleNotifyInbox, STORAGE_KEYS.notifyHistory]);
    const legacy = Array.isArray(v?.[STORAGE_KEYS.saleNotifyInbox]) ? v[STORAGE_KEYS.saleNotifyInbox] : [];
    if (!legacy.length) return;
    const history = pruneNotifyHistory(v?.[STORAGE_KEYS.notifyHistory]);
    const known = new Set(history.map((item) => String(item?.id || "")));
    for (const item of legacy) {
      const id = String(item?.id || `sale_${item?.at || Date.now()}`);
      if (known.has(id)) continue;
      history.unshift({
        id,
        at: Number(item?.at || Date.now()),
        type: "sale",
        title: String(item?.title || "Новые продажи"),
        message: String(item?.message || ""),
        read: false
      });
    }
    await extApi.storage.local.set({ [STORAGE_KEYS.notifyHistory]: pruneNotifyHistory(history) });
    await extApi.storage.local.remove([STORAGE_KEYS.saleNotifyInbox]);
  } catch {}
}

async function getNotifyHistory() {
  await migrateLegacySaleInbox();
  try {
    const v = await extApi.storage.local.get([STORAGE_KEYS.notifyHistory]);
    return pruneNotifyHistory(v?.[STORAGE_KEYS.notifyHistory]);
  } catch {
    return [];
  }
}

function countUnreadNotifications(list) {
  return (Array.isArray(list) ? list : []).filter((item) => !item?.read).length;
}

async function syncNotifyBadge(count) {
  if (!extApi.action?.setBadgeText) return;
  const n = Number(count) || 0;
  try {
    if (n > 0) {
      await extApi.action.setBadgeText({ text: n > 9 ? "9+" : String(n) });
      if (extApi.action.setBadgeBackgroundColor) {
        await extApi.action.setBadgeBackgroundColor({ color: "#16a34a" });
      }
    } else {
      await extApi.action.setBadgeText({ text: "" });
    }
  } catch {}
}

async function isNotifyWindowsEnabled(stored) {
  const st = stored || await extApi.storage.local.get([STORAGE_KEYS.notifyWindowsEnabled]);
  return st?.[STORAGE_KEYS.notifyWindowsEnabled] !== false;
}

async function showSystemNotifyPopup(item) {
  try {
    if (!(await isNotifyWindowsEnabled())) return;
    if (!extApi.notifications?.create) return;
    const id = String(item?.id || `notify_${Date.now()}`);
    const title = String(item?.title || "Уведомление");
    const message = String(item?.message || "");
    const iconUrl = extApi.runtime.getURL("icons/icon128.png");
    extApi.notifications.clear(id, () => {
      extApi.notifications.create(id, {
        type: "basic",
        iconUrl,
        title: `3DPulse · ${title}`,
        message,
        priority: 2
      }, () => void extApi.runtime?.lastError);
    });
  } catch (e) {
  }
}

async function deliverNotifyEffects(item) {
  await showSystemNotifyPopup(item);
}

async function pushNotify(item) {
  const entry = Object.assign({ read: false, at: Date.now() }, item || {});
  const history = await getNotifyHistory();
  history.unshift(entry);
  const pruned = pruneNotifyHistory(history);
  await extApi.storage.local.set({ [STORAGE_KEYS.notifyHistory]: pruned });
  await syncNotifyBadge(countUnreadNotifications(pruned));
  void deliverNotifyEffects(entry);
  try {
    extApi.runtime.sendMessage({ type: "NOTIFY_HISTORY_UPDATED", items: pruned }, () => void extApi.runtime?.lastError);
  } catch {}
}

async function markNotifyHistoryRead() {
  const history = (await getNotifyHistory()).map((item) => Object.assign({}, item, { read: true }));
  await extApi.storage.local.set({ [STORAGE_KEYS.notifyHistory]: history });
  await syncNotifyBadge(0);
  try {
    extApi.runtime.sendMessage({ type: "NOTIFY_HISTORY_UPDATED", items: history }, () => void extApi.runtime?.lastError);
  } catch {}
}

async function clearNotifyHistory() {
  await extApi.storage.local.set({ [STORAGE_KEYS.notifyHistory]: [] });
  await syncNotifyBadge(0);
  try {
    extApi.runtime.sendMessage({ type: "NOTIFY_HISTORY_UPDATED", items: [] }, () => void extApi.runtime?.lastError);
  } catch {}
}

async function maybeNotifySales(prevBaseline, dash) {
  try {
    const st = await extApi.storage.local.get([STORAGE_KEYS.saleNotifyEnabled]);
    if (st?.[STORAGE_KEYS.saleNotifyEnabled] === false) return;
    if (!prevBaseline || typeof prevBaseline.allSales !== "number") return;
    const currAll = Number(dash?.stats?.totalSalesAll) || 0;
    const delta = currAll - prevBaseline.allSales;
    if (delta <= 0) return;
    const todayMoney = Number(dash?.totals?.today) || 0;
    const todaySales = Number(dash?.recentMskDays?.today?.sales) || 0;
    const message = `${delta} транзак. с последнего обновления. Сегодня (МСК): ${todayMoney ? `${formatMoneyRu(todayMoney)} ₽` : "—"} · ${todaySales} продаж.`;
    await pushNotify({
      id: `sale_${Date.now()}`,
      type: "sale",
      title: "Новые продажи",
      message
    });
  } catch {}
}

/* ─── Followers / subscribers ────────────────────────────────────────────── */

function getSubscriberApiBase(baseUrl) {
  const normalized = normalizeFrontendBaseUrl(baseUrl) || DEFAULT_FRONTEND_BASE_URL;
  return SUBSCRIBER_API_BASE[normalized] || SUBSCRIBER_API_BASE[DEFAULT_FRONTEND_BASE_URL];
}

function normalizeSubscriberRow(item) {
  const slug = firstNonEmpty([item?.slug, item?.username, item?.user_slug, item?.userSlug, item?.login, item?.nick]);
  const name = firstNonEmpty([item?.name, item?.username, item?.slug, item?.nick, item?.title]);
  if (!slug) return null;
  return { slug: String(slug).trim(), name: String(name || slug).trim() };
}

function extractSubscriberRows(json) {
  const candidates = [
    json,
    json?.data,
    json?.subscribers,
    json?.items,
    json?.users,
    json?.list,
    json?.result,
    json?.data?.subscribers,
    json?.data?.items,
    json?.data?.users,
    json?.data?.list
  ];
  for (const candidate of candidates) {
    if (Array.isArray(candidate) && candidate.length) return candidate;
  }
  return [];
}

function extractSubscribersFromUserHtml(html) {
  const out = [];
  const seen = new Set();
  const patterns = [
    /href="\/users\/([A-Za-z0-9_.-]+)"/g,
    /href='\/users\/([A-Za-z0-9_.-]+)'/g,
    /\/users\/([A-Za-z0-9_.-]+)/g
  ];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(String(html || ""))) !== null) {
      const slug = String(m[1] || "").trim();
      if (!slug || seen.has(slug) || slug.length < 2) continue;
      if (/^(3dmodels|blog|forum|auth|user|galleries)$/i.test(slug)) continue;
      seen.add(slug);
      out.push({ slug, name: slug });
    }
  }
  return out;
}

async function fetchJsonWithAuth(url, init = {}) {
  const token = await getStoredToken();
  const headers = Object.assign({
    accept: "application/json, text/javascript, */*; q=0.01"
  }, init.headers || {});
  if (token) headers.authorization = `Bearer ${token}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 25000);
  try {
    const res = await fetch(url, Object.assign({}, init, { headers, credentials: "include", cache: "no-store", signal: controller.signal }));
    if (!res.ok) throw new Error(`HTTP ${res.status} для ${url}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeUserSlug(value) {
  const slug = String(value || "").trim();
  if (!slug || slug.length < 2 || slug.length > 64) return false;
  if (/^\d+$/.test(slug)) return false;
  return /^[A-Za-z0-9_.-]+$/.test(slug);
}

function extractUserSlugFromJson(json) {
  const buckets = [
    json,
    json?.data,
    json?.user,
    json?.data?.user,
    json?.result,
    json?.result?.user,
    json?.payload,
    json?.payload?.user
  ];
  const fields = ["slug", "user_slug", "userSlug", "username", "login", "nick", "nickname", "name"];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== "object") continue;
    for (const field of fields) {
      const value = bucket[field];
      if (looksLikeUserSlug(value)) return String(value).trim();
    }
  }
  return null;
}

function extractUserSlugFromJwt(token) {
  const payload = decodeJwtPayload(token);
  if (!payload || typeof payload !== "object") return null;
  const buckets = [payload, payload.user, payload.data, payload.profile];
  const fields = ["slug", "user_slug", "userSlug", "username", "preferred_username", "login", "nick", "nickname", "unique_name", "name"];
  for (const bucket of buckets) {
    if (!bucket || typeof bucket !== "object") continue;
    for (const field of fields) {
      const value = bucket[field];
      if (looksLikeUserSlug(value)) return String(value).trim();
    }
  }
  const sub = String(payload.sub || "").trim();
  if (looksLikeUserSlug(sub)) return sub;
  return null;
}

function extractUserSlugFromHtml(html) {
  const text = String(html || "");
  const patterns = [
    /"user_slug"\s*:\s*"([A-Za-z0-9_.-]+)"/,
    /"slug"\s*:\s*"([A-Za-z0-9_.-]+)"/,
    /\/users\/([A-Za-z0-9_.-]+)\/3dmodels/,
    /href="\/users\/([A-Za-z0-9_.-]+)"/
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1] && looksLikeUserSlug(m[1])) return String(m[1]).trim();
  }
  return null;
}

async function getCachedUserSlug() {
  try {
    const v = await extApi.storage.local.get([STORAGE_KEYS.cachedUserSlug]);
    const slug = String(v?.[STORAGE_KEYS.cachedUserSlug] || "").trim();
    return looksLikeUserSlug(slug) ? slug : null;
  } catch {
    return null;
  }
}

async function setCachedUserSlug(slug) {
  const value = String(slug || "").trim();
  if (!looksLikeUserSlug(value)) return;
  await extApi.storage.local.set({ [STORAGE_KEYS.cachedUserSlug]: value });
}

async function fetchCurrentUserSlugFromUserPageScript(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const safeBaseUrl = normalizeFrontendBaseUrl(baseUrl) || DEFAULT_FRONTEND_BASE_URL;
  const userUrl = `${safeBaseUrl}/user/`;
  let tabId = null;
  let createdTab = false;
  try {
    const tabs = await extApi.tabs.query({ url: `${safeBaseUrl}/user/*` });
    if (tabs?.[0]?.id) tabId = tabs[0].id;
    else {
      const tab = await extApi.tabs.create({ url: userUrl, active: false });
      tabId = tab?.id || null;
      createdTab = !!tabId;
      if (tabId) await waitForTabComplete(tabId, 20000);
    }
    if (!tabId) return null;
    const [{ result }] = await executeScriptCompat({
      tabId,
      func: () => {
        const decodePayload = (token) => {
          try {
            const parts = String(token || "").trim().split(".");
            if (parts.length < 2) return null;
            const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
            const padded = base64 + "=".repeat((4 - (base64.length % 4 || 4)) % 4);
            return JSON.parse(atob(padded));
          } catch { return null; }
        };
        const looksSlug = (value) => {
          const slug = String(value || "").trim();
          return slug.length >= 2 && slug.length <= 64 && !/^\d+$/.test(slug) && /^[A-Za-z0-9_.-]+$/.test(slug);
        };
        const pick = (obj) => {
          if (!obj || typeof obj !== "object") return null;
          for (const key of ["slug", "user_slug", "userSlug", "username", "login", "nick", "nickname", "preferred_username", "name"]) {
            if (looksSlug(obj[key])) return String(obj[key]).trim();
          }
          return null;
        };
        const fromJwt = (raw) => {
          const token = String(raw || "").replace(/^Bearer\s+/i, "").trim();
          const payload = decodePayload(token);
          return pick(payload) || pick(payload?.user) || pick(payload?.data) || pick(payload?.profile);
        };
        for (const key of ["skyAuthToken", "access_token", "accessToken", "token", "jwt", "auth_token"]) {
          try {
            const hit = fromJwt(localStorage.getItem(key) || sessionStorage.getItem(key));
            if (hit) return hit;
          } catch {}
        }
        try {
          const w = window.wrappedJSObject || window;
          for (const value of [w.__NUXT__?.state?.auth?.user, w.__INITIAL_STATE__?.auth?.user, w.__APP_STATE__?.auth?.user]) {
            const hit = pick(value);
            if (hit) return hit;
          }
        } catch {}
        const links = document.querySelectorAll('a[href^="/users/"]');
        for (const node of links) {
          const href = String(node.getAttribute("href") || "");
          const m = href.match(/^\/users\/([A-Za-z0-9_.-]+)(?:\/|$)/);
          if (m?.[1] && looksSlug(m[1])) return m[1];
        }
        return null;
      }
    });
    return looksLikeUserSlug(result) ? String(result).trim() : null;
  } finally {
    if (createdTab && tabId) {
      try { await extApi.tabs.remove(tabId); } catch {}
    }
  }
}

async function fetchCurrentUserSlug(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const safeBaseUrl = normalizeFrontendBaseUrl(baseUrl) || DEFAULT_FRONTEND_BASE_URL;
  const cached = await getCachedUserSlug();
  if (cached) return cached;

  const token = await getStoredToken();
  if (token) {
    const fromJwt = extractUserSlugFromJwt(token);
    if (fromJwt) {
      await setCachedUserSlug(fromJwt);
      return fromJwt;
    }
  }

  const apiUrls = [
    `${safeBaseUrl}/api/user/user_data`,
    safeBaseUrl === "https://3dsky.org" ? "https://users.3dsky.org/api/user/user_data" : "https://users.3ddd.ru/api/user/user_data"
  ];
  for (const apiUrl of apiUrls) {
    try {
      const json = await fetchJsonWithAuth(apiUrl, { method: "GET" });
      const slug = extractUserSlugFromJson(json);
      if (slug) {
        await setCachedUserSlug(slug);
        return slug;
      }
    } catch (e) {
    }
  }

  try {
    const headers = { accept: "text/html,application/xhtml+xml" };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${safeBaseUrl}/user/`, { method: "GET", headers, credentials: "include", cache: "no-store" });
    if (res.ok) {
      const html = await res.text();
      const fromHtml = extractUserSlugFromHtml(html);
      if (fromHtml) {
        await setCachedUserSlug(fromHtml);
        return fromHtml;
      }
    }
  } catch (e) {
  }

  try {
    const fromScript = await fetchCurrentUserSlugFromUserPageScript(safeBaseUrl);
    if (fromScript) {
      await setCachedUserSlug(fromScript);
      return fromScript;
    }
  } catch (e) {
  }

  throw new Error("Не удалось определить slug пользователя. Открой 3ddd.ru/user/ в браузере и войди в аккаунт.");
}

async function resolveUserSlugOptional(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  try {
    return await fetchCurrentUserSlug(baseUrl);
  } catch {
    return await getCachedUserSlug();
  }
}

async function fetchSubscribersViaApi(slug, baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const apiBase = getSubscriberApiBase(baseUrl);
  const json = await fetchJsonWithAuth(`${apiBase}/api/subscription/subscribers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ slug })
  });
  const rows = extractSubscriberRows(json).map(normalizeSubscriberRow).filter(Boolean);
  const uniq = [];
  const seen = new Set();
  for (const row of rows) {
    if (seen.has(row.slug)) continue;
    seen.add(row.slug);
    uniq.push(row);
  }
  return uniq;
}

async function fetchSubscribersViaUserPage(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const safeBaseUrl = normalizeFrontendBaseUrl(baseUrl) || DEFAULT_FRONTEND_BASE_URL;
  const token = await getStoredToken();
  const headers = { accept: "text/html,application/xhtml+xml" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`${safeBaseUrl}/user/`, { method: "GET", headers, credentials: "include", cache: "no-store" });
  if (!res.ok) throw new Error(`HTTP ${res.status} при загрузке /user/`);
  const html = await res.text();
  if (/\/auth\/login/i.test(String(res.url || "")) || /type=["']password["']/i.test(html)) {
    throw new Error("Нужен вход на 3ddd.ru / 3dsky.org для чтения подписчиков.");
  }
  return extractSubscribersFromUserHtml(html);
}

async function fetchSubscribersViaUserPageExpanded(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const safeBaseUrl = normalizeFrontendBaseUrl(baseUrl) || DEFAULT_FRONTEND_BASE_URL;
  const userUrl = `${safeBaseUrl}/user/`;
  let tabId = null;
  let createdTab = false;
  try {
    const tabs = await extApi.tabs.query({ url: `${safeBaseUrl}/user/*` });
    if (tabs?.[0]?.id) tabId = tabs[0].id;
    else {
      const tab = await extApi.tabs.create({ url: userUrl, active: false });
      tabId = tab?.id || null;
      createdTab = !!tabId;
      if (tabId) await waitForTabComplete(tabId, 20000);
    }
    if (!tabId) throw new Error("Не удалось открыть /user/ для чтения подписчиков.");
    const [{ result }] = await executeScriptCompat({
      tabId,
      func: async () => {
        const sleepLocal = (ms) => new Promise((r) => setTimeout(r, ms));
        const collect = () => {
          const out = [];
          const seen = new Set();
          const nodes = document.querySelectorAll('a[href*="/users/"]');
          for (const node of nodes) {
            const href = String(node.getAttribute("href") || "");
            const m = href.match(/\/users\/([A-Za-z0-9_.-]+)/);
            if (!m) continue;
            const slug = m[1];
            if (!slug || seen.has(slug)) continue;
            if (/^(3dmodels|blog|forum|auth|user|galleries)$/i.test(slug)) continue;
            seen.add(slug);
            out.push({ slug, name: String(node.textContent || slug).trim() || slug });
          }
          return out;
        };
        const clickExpand = () => {
          const nodes = document.querySelectorAll("button, a, span, div");
          for (const node of nodes) {
            const text = String(node.textContent || "").trim().toLowerCase();
            if (text === "раскрыть" || text === "развернуть" || text.startsWith("раскрыть") || text.startsWith("развернуть")) {
              node.click();
              return true;
            }
          }
          return false;
        };
        clickExpand();
        await sleepLocal(900);
        clickExpand();
        await sleepLocal(900);
        return collect();
      }
    });
    const rows = Array.isArray(result) ? result : [];
    if (!rows.length) throw new Error("На /user/ не найден список подписчиков.");
    return rows;
  } finally {
    if (createdTab && tabId) {
      try { await extApi.tabs.remove(tabId); } catch {}
    }
  }
}

async function fetchAllSubscribers(baseUrl = DEFAULT_FRONTEND_BASE_URL) {
  const slug = await resolveUserSlugOptional(baseUrl);
  if (slug) {
    try {
      const viaApi = await fetchSubscribersViaApi(slug, baseUrl);
      if (viaApi.length) return { slug, subscribers: viaApi, source: "api" };
    } catch (e) {
    }
  }
  try {
    const viaExpanded = await fetchSubscribersViaUserPageExpanded(baseUrl);
    if (viaExpanded.length) {
      const resolvedSlug = slug || await resolveUserSlugOptional(baseUrl) || "unknown";
      return { slug: resolvedSlug, subscribers: viaExpanded, source: "user_expand" };
    }
  } catch (e) {
  }
  const viaHtml = await fetchSubscribersViaUserPage(baseUrl);
  const resolvedSlug = slug || await resolveUserSlugOptional(baseUrl) || "unknown";
  return { slug: resolvedSlug, subscribers: viaHtml, source: "html" };
}

async function getCachedSubscribers() {
  try {
    const v = await extApi.storage.local.get([STORAGE_KEYS.cachedSubscribers]);
    const list = v?.[STORAGE_KEYS.cachedSubscribers];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function setCachedSubscribers(subscribers) {
  const list = Array.isArray(subscribers) ? subscribers : [];
  await extApi.storage.local.set({
    [STORAGE_KEYS.cachedSubscribers]: list,
    [STORAGE_KEYS.cachedSubscribersAt]: Date.now()
  });
}

function formatUserList(users, limit = 8) {
  const rows = Array.isArray(users) ? users : [];
  const names = rows.map((u) => String(u?.name || u?.slug || "").trim()).filter(Boolean);
  if (!names.length) return "—";
  if (names.length <= limit) return names.join(", ");
  return `${names.slice(0, limit).join(", ")} и ещё ${names.length - limit}`;
}

async function syncSubscribersBaseline(force = false) {
  const baseUrl = await getPreferredFrontendBaseUrl();
  const pack = await fetchAllSubscribers(baseUrl);
  const prev = await getCachedSubscribers();
  if (!force && !prev.length) {
    await setCachedSubscribers(pack.subscribers);
    return { ok: true, initialized: true, count: pack.subscribers.length, slug: pack.slug, source: pack.source };
  }
  await setCachedSubscribers(pack.subscribers);
  return { ok: true, initialized: false, count: pack.subscribers.length, slug: pack.slug, source: pack.source };
}

async function checkSubscriberChanges() {
  const st = await extApi.storage.local.get([STORAGE_KEYS.followerNotifyEnabled]);
  if (st?.[STORAGE_KEYS.followerNotifyEnabled] === false) return { skipped: true };
  const baseUrl = await getPreferredFrontendBaseUrl();
  const pack = await fetchAllSubscribers(baseUrl);
  const prev = await getCachedSubscribers();
  if (!prev.length) {
    await setCachedSubscribers(pack.subscribers);
    return { initialized: true, count: pack.subscribers.length };
  }
  const prevMap = new Map(prev.map((u) => [u.slug, u]));
  const currMap = new Map(pack.subscribers.map((u) => [u.slug, u]));
  const newFollowers = pack.subscribers.filter((u) => !prevMap.has(u.slug));
  const unfollowers = prev.filter((u) => !currMap.has(u.slug));
  if (newFollowers.length) {
    await pushNotify({
      id: `follow_${Date.now()}`,
      type: "follow",
      title: newFollowers.length === 1 ? "Новый подписчик" : `Новые подписчики (${newFollowers.length})`,
      message: formatUserList(newFollowers),
      users: newFollowers
    });
  }
  if (unfollowers.length) {
    await pushNotify({
      id: `unfollow_${Date.now()}`,
      type: "unfollow",
      title: unfollowers.length === 1 ? "Отписка" : `Отписки (${unfollowers.length})`,
      message: formatUserList(unfollowers),
      users: unfollowers
    });
  }
  await setCachedSubscribers(pack.subscribers);
  return {
    slug: pack.slug,
    total: pack.subscribers.length,
    newFollowers: newFollowers.length,
    unfollowers: unfollowers.length,
    source: pack.source
  };
}

function buildNotifyBaseline(dash) {
  const t = dash?.recentMskDays?.today || {};
  return {
    allSales: Number(dash?.stats?.totalSalesAll) || 0,
    todayYmd: String(t?.ymd || ""),
    todaySales: Number(t?.sales) || 0,
    todayMoney: Number(dash?.totals?.today) || 0
  };
}

async function syncSalePollAlarm() {
  if (!extApi.alarms) return;
  try {
    const v = await extApi.storage.local.get([
      STORAGE_KEYS.saleNotifyEnabled,
      STORAGE_KEYS.followerNotifyEnabled,
      STORAGE_KEYS.saleNotifyPollMinutes
    ]);
    const saleOn = v?.[STORAGE_KEYS.saleNotifyEnabled] !== false;
    const followerOn = v?.[STORAGE_KEYS.followerNotifyEnabled] !== false;
    const enabled = saleOn || followerOn;
    const mins = Number(v?.[STORAGE_KEYS.saleNotifyPollMinutes]) || 0;
    await extApi.alarms.clear(SALE_ALARM_NAME).catch(() => {});
    if (enabled && mins >= 5 && mins <= 60) await extApi.alarms.create(SALE_ALARM_NAME, { periodInMinutes: mins });
  } catch {}
}

/* ─── Message handler ────────────────────────────────────────────────────── */

function respondAsync(sendResponse, task) {
  (async () => {
    try { sendResponse(await task()); }
    catch (e) { sendResponse({ ok: false, error: e?.message || String(e) }); }
  })();
  return true;
}

function handleRuntimeMessage(msg, sendResponse) {
  if (!msg || typeof msg !== "object") return false;

  switch (msg.type) {
    case "GET_CACHED":
      return respondAsync(sendResponse, async () => {
        const pack = await getCachedPack();
        return { ok: true, ...pack };
      });

    case "REFRESH_NOW":
      return respondAsync(sendResponse, async () => {
        const r = await refreshAndCache(msg.mode || "auto");
        if (!r.ok) throw new Error(r.error || "Refresh failed");
        return { ok: true, dashboard: r.dashboard, updatedAt: r.updatedAt };
      });

    case "FULL_SYNC":
      return respondAsync(sendResponse, async () => {
        try { await idbClearWithdrawEntries(); } catch {}
        try { await extApi.storage.local.remove([STORAGE_KEYS.cachedIncomeObjects]); } catch {}
        const r = await refreshAndCache(msg.mode || "auto");
        if (!r.ok) throw new Error(r.error || "Refresh failed");
        return { ok: true, dashboard: r.dashboard, updatedAt: r.updatedAt, fullSync: true };
      });

    case "GET_NOTIFY_HISTORY":
      return respondAsync(sendResponse, async () => {
        const items = await getNotifyHistory();
        return { ok: true, items };
      });

    case "MARK_NOTIFY_READ":
      return respondAsync(sendResponse, async () => {
        await markNotifyHistoryRead();
        return { ok: true };
      });

    case "CLEAR_NOTIFY_HISTORY":
      return respondAsync(sendResponse, async () => {
        await clearNotifyHistory();
        return { ok: true };
      });

    case "SYNC_SUBSCRIBERS_BASELINE":
      return respondAsync(sendResponse, async () => {
        const data = await syncSubscribersBaseline(true);
        return { ok: true, ...data };
      });

    case "GET_SUBSCRIBER_STATS":
      return respondAsync(sendResponse, async () => {
        const subscribers = await getCachedSubscribers();
        const stored = await extApi.storage.local.get([STORAGE_KEYS.cachedSubscribersAt]);
        return {
          ok: true,
          count: subscribers.length,
          updatedAt: Number(stored?.[STORAGE_KEYS.cachedSubscribersAt] || 0) || null
        };
      });

    default:
      return false;
  }
}

extApi.runtime.onMessage.addListener((msg, _sender, sendResponse) => handleRuntimeMessage(msg, sendResponse));

/* ─── Passive token observation ──────────────────────────────────────────── */

if (extApi.webRequest?.onBeforeSendHeaders) {
  extApi.webRequest.onBeforeSendHeaders.addListener(
    (details) => {
      try {
        const headers = details?.requestHeaders || [];
        const auth = headers.find(h => String(h?.name || "").toLowerCase() === "authorization");
        if (!auth?.value) return;
        void storeObservedBearerToken(auth.value, `webRequest:${details.url}`).catch(() => {});
      } catch {}
    },
    { urls: ["https://3dsky.org/*", "https://users.3ddd.ru/api/*", "https://users.3dsky.org/api/*", "https://author-stats.3ddd.ru/*"] },
    ["requestHeaders", "extraHeaders"]
  );
}

/* ─── Alarm listeners ────────────────────────────────────────────────────── */

extApi.alarms?.onAlarm?.addListener((a) => {
  if (!a || a.name !== SALE_ALARM_NAME) return;
  void (async () => {
    try {
      await checkSubscriberChanges();
    } catch (e) {
    }
    try {
      const incomeCache = await getIncomeCache();
      if (!incomeCache.length) return;
    } catch { return; }
    const baselineBefore = await extApi.storage.local.get([STORAGE_KEYS.saleNotifyBaseline]).then(v => v?.[STORAGE_KEYS.saleNotifyBaseline] || null).catch(() => null);
    const result = await refreshAndCache("auto");
    if (result.ok) {
      await maybeNotifySales(baselineBefore, result.dashboard);
      const nextBaseline = buildNotifyBaseline(result.dashboard);
      await extApi.storage.local.set({ [STORAGE_KEYS.saleNotifyBaseline]: nextBaseline });
    }
  })().finally(() => void syncSalePollAlarm());
});

extApi.storage?.local?.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (
    changes[STORAGE_KEYS.saleNotifyPollMinutes] ||
    changes[STORAGE_KEYS.saleNotifyEnabled] ||
    changes[STORAGE_KEYS.followerNotifyEnabled]
  ) {
    void syncSalePollAlarm();
  }
});

/* ─── Extension lifecycle ────────────────────────────────────────────────── */

extApi.runtime?.onInstalled?.addListener(() => {
  void syncSalePollAlarm();
  void getNotifyHistory().then((items) => syncNotifyBadge(countUnreadNotifications(items)));
});

extApi.runtime?.onStartup?.addListener(() => {
  void syncSalePollAlarm();
  void getNotifyHistory().then((items) => syncNotifyBadge(countUnreadNotifications(items)));
});

extApi.notifications?.onClicked?.addListener(() => {
  try {
    if (extApi.action?.openPopup) void extApi.action.openPopup();
  } catch {}
});
