// ============================================================
// Lust Blocker - content.js
// 注入页面：https://*.douyin.com/*
//
// 视频变化 -> 立刻盖黑罩、暂停、静音 -> 缓存 -> 关键词分层 -> 后台截图识别
// 首帧 SAFE 直接放行；擦边/无法判断再看第二帧复核；违规停在梗图上。
// ============================================================

const CONFIG = {
  API_KEY: "",
  MEME_URL: chrome.runtime.getURL("meme.jpg"),
  MEME_CAPTION: "LOCK IN.",

  DEBOUNCE_MS: 350,
  FRAME_MAX_WIDTH: 480,
  FRAME_GAP_MS: 650,
  BLACK_LUMA: 12,
  FAIL_OPEN: true,
  API_TIMEOUT_MS: 15000,
  SCAN_INTERVAL_MS: 1000,
  OBSERVER_DEBOUNCE_MS: 100,
  RECHECK_TICK_MS: 5000,
  READY_TIMEOUT_MS: 1800,
  MISSING_GRACE_MS: 1200,
  CACHE_STORAGE_KEY: "lb_video_cache"
};

const CAPTION_SELECTORS = [
  '[data-e2e="video-desc"]',
  '[data-e2e="video-detail-desc"]',
  'div[class*="desc"]',
  'div[class*="caption"]'
];

const DOCUMENT_CAPTION_SELECTORS = [
  '[data-e2e="video-desc"]',
  '[data-e2e="video-detail-desc"]'
];

const AWEME_ATTRS = ["data-aweme-id", "data-awemeid", "data-video-id", "data-item-id"];
const AWEME_SELECTORS = ['[data-e2e="feed-active-video"]', '[data-e2e="video-player"]', "[data-aweme-id]", "[data-awemeid]"];
const PREFIX = "[LustBlocker]";
const OVERLAY_ID = "lust-blocker-overlay";
const CLICK_EVENTS = ["pointerdown", "pointerup", "click", "dblclick", "auxclick", "contextmenu", "dragstart"];

const state = {
  settings: LustLogic.normalizeSettings(null, LustLogic.DEFAULTS),
  enabled: true,
  currentVideo: null,
  currentKey: "",
  processedKey: "",
  pendingKey: "",
  pendingVideo: null,
  processingKey: "",
  generation: 0,
  hold: null,
  applyingHold: false,
  overlayVisible: false,
  blockedKey: "",
  countedKey: "",
  activeRequestId: 0,
  requestSeq: 0,
  recheckTimer: null,
  recheck: null,
  missingSince: 0,
  cacheWriteChain: Promise.resolve()
};

let videoCache = { entries: {} };
let cacheLoaded = false;
let debounceTimer = null;
let observerTimer = null;

function log(...args) {
  console.log(PREFIX, ...args);
}

function storageGet(key, defaultValue) {
  return new Promise((resolve) => {
    const query = {};
    query[key] = defaultValue;
    chrome.storage.local.get(query, (result) => {
      if (chrome.runtime.lastError) {
        resolve(defaultValue);
        return;
      }
      resolve(result[key]);
    });
  });
}

function storageSet(obj) {
  return new Promise((resolve) => {
    chrome.storage.local.set(obj, () => resolve(!chrome.runtime.lastError));
  });
}

function sendMessage(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(msg, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(resp);
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nextPaint() {
  const raf = new Promise((resolve) => {
    if (typeof requestAnimationFrame !== "function") { resolve(); return; }
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  return Promise.race([raf, delay(80)]);
}

function applySettings(raw) {
  const settings = LustLogic.normalizeSettings(raw, LustLogic.DEFAULTS);
  if (!settings.apiKey && CONFIG.API_KEY) settings.apiKey = CONFIG.API_KEY;
  state.settings = settings;
  state.enabled = settings.enabled !== false;
  return settings;
}

function isSkippedPath() {
  return /^\/(message|im|passport|login|download|about)(\/|$)/.test(location.pathname);
}

function isVisible(el) {
  if (!el || !(el instanceof Element)) return false;
  const style = window.getComputedStyle(el);
  if (style.display === "none" || style.visibility === "hidden") return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 && rect.height > 0;
}

function textOf(el) {
  if (!isVisible(el)) return "";
  const text = (el.textContent || "").trim();
  if (!text || text.length > 300) return "";
  return text;
}

// 只在当前视频的祖先里找文案，避免把评论区和侧栏扫进来。
function extractCaption(video) {
  let node = video;
  for (let depth = 0; depth < 10 && node; depth++) {
    node = node.parentElement;
    if (!node) break;
    for (let i = 0; i < CAPTION_SELECTORS.length; i++) {
      let el = null;
      try {
        el = node.querySelector(CAPTION_SELECTORS[i]);
      } catch (e) {
        continue;
      }
      const text = textOf(el);
      if (text) return text;
    }
  }
  for (let i = 0; i < DOCUMENT_CAPTION_SELECTORS.length; i++) {
    const text = textOf(document.querySelector(DOCUMENT_CAPTION_SELECTORS[i]));
    if (text) return text;
  }
  return "";
}

function extractAwemeId(video) {
  const fromUrl = LustLogic.extractAwemeIdFromUrl(location.href);
  if (fromUrl) return fromUrl;
  let node = video;
  for (let depth = 0; depth < 8 && node; depth++, node = node.parentElement) {
    if (!node.getAttribute) continue;
    for (let i = 0; i < AWEME_ATTRS.length; i++) {
      const value = String(node.getAttribute(AWEME_ATTRS[i]) || "").trim();
      if (/^\d{6,}$/.test(value)) return value;
    }
  }
  for (let i = 0; i < AWEME_SELECTORS.length; i++) {
    let el = null;
    try {
      el = document.querySelector(AWEME_SELECTORS[i]);
    } catch (e) {
      continue;
    }
    if (!el) continue;
    for (let j = 0; j < AWEME_ATTRS.length; j++) {
      const value = String(el.getAttribute(AWEME_ATTRS[j]) || "").trim();
      if (/^\d{6,}$/.test(value)) return value;
    }
  }
  return "";
}

function getVideoCacheKey(video, captionOverride) {
  const caption = captionOverride != null ? captionOverride : extractCaption(video);
  return LustLogic.buildVideoCacheKey({
    awemeId: extractAwemeId(video),
    url: location.href,
    src: video.currentSrc || video.src || "",
    poster: video.poster || "",
    caption: caption,
    duration: Number.isFinite(video.duration) ? Math.round(video.duration * 10) / 10 : "live",
    width: video.videoWidth || 0,
    height: video.videoHeight || 0
  });
}

function findMainVideo() {
  const videos = document.querySelectorAll("video");
  const cx = window.innerWidth / 2;
  const cy = window.innerHeight / 2;
  let best = null;
  let bestScore = -Infinity;
  for (let i = 0; i < videos.length; i++) {
    const video = videos[i];
    const rect = video.getBoundingClientRect();
    const area = rect.width * rect.height;
    if (area < 100 * 100) continue;
    if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) {
      continue;
    }
    const vx = Math.min(Math.max(cx, rect.left), rect.right);
    const vy = Math.min(Math.max(cy, rect.top), rect.bottom);
    const dist = Math.hypot(vx - cx, vy - cy);
    const score = area - dist * 80;
    if (score > bestScore) {
      bestScore = score;
      best = video;
    }
  }
  return best;
}

// ---------- 视频缓存 ----------
async function ensureCacheLoaded() {
  if (cacheLoaded) return;
  const raw = await storageGet(CONFIG.CACHE_STORAGE_KEY, null);
  videoCache = LustLogic.normalizeCache(raw);
  cacheLoaded = true;
}

function persistCache(next) {
  videoCache = next;
  state.cacheWriteChain = state.cacheWriteChain.then(async () => {
    const ok = await storageSet({ [CONFIG.CACHE_STORAGE_KEY]: videoCache });
    if (!ok) log("视频缓存写入失败");
  }).catch((err) => log("视频缓存写入异常", err && err.message ? err.message : err));
}

function saveCacheResult(key, result) {
  if (!key || !result || result.technical) return;
  if (result.verdict !== "SAFE" && result.verdict !== "BLOCK") return;
  const ttlMs = state.settings.cacheTtlMinutes * 60 * 1000;
  const next = LustLogic.setCacheEntry(
    videoCache, key, result, Date.now(), ttlMs, state.settings.cacheMaxEntries
  );
  persistCache(next);
  log("已写入视频缓存：", result.verdict, key);
}

// ---------- 遮罩、暂停与静音 ----------
function ensureOverlay() {
  let el = document.getElementById(OVERLAY_ID);
  if (!el) {
    el = document.createElement("div");
    el.id = OVERLAY_ID;
    el.innerHTML =
      '<div class="lb-spinner"></div>' +
      '<img class="lb-meme" alt="" />' +
      '<div class="lb-text"></div>' +
      '<div class="lb-hint">上下键或滚轮可以切换下一条</div>';
    (document.body || document.documentElement).appendChild(el);
    const meme = el.querySelector(".lb-meme");
    const textEl = el.querySelector(".lb-text");
    meme.onerror = () => {
      meme.style.display = "none";
      textEl.style.display = "block";
      textEl.textContent = "提示图加载失败";
    };
  }
  return el;
}

function setOverlayMode(el, mode, text) {
  const spinner = el.querySelector(".lb-spinner");
  const meme = el.querySelector(".lb-meme");
  const textEl = el.querySelector(".lb-text");
  if (mode === "funny") {
    spinner.style.display = "none";
    meme.style.display = "block";
    meme.src = CONFIG.MEME_URL;
    const caption = (text || "").trim();
    textEl.textContent = caption;
    textEl.style.display = caption ? "block" : "none";
  } else {
    spinner.style.display = "block";
    meme.style.display = "none";
    textEl.style.display = "block";
    textEl.textContent = text || "正在检测…";
  }
}

function forceQuiet(video) {
  if (!video) return;
  state.applyingHold = true;
  try {
    if (!video.muted) video.muted = true;
    if (video.volume !== 0) video.volume = 0;
    if (!video.paused) video.pause();
  } catch (e) {
    // 个别播放器会拒绝改音量，静音和暂停仍然有效。
  } finally {
    state.applyingHold = false;
  }
}

function holdVideo(video) {
  if (!video) return;
  if (state.hold && state.hold.video && state.hold.video !== video) abandonHold();
  if (!state.hold || state.hold.video !== video) {
    state.hold = {
      video: video,
      muted: video.muted,
      volume: video.volume,
      paused: video.paused
    };
  }
  forceQuiet(video);
}

function abandonHold() {
  const hold = state.hold;
  state.hold = null;
  if (hold && hold.video) forceQuiet(hold.video);
}

function releaseHold(video) {
  const hold = state.hold;
  if (!hold) return;
  if (video && hold.video !== video) return;
  state.hold = null;
  const target = hold.video;
  if (!target || !target.isConnected) return;
  state.applyingHold = true;
  try {
    target.muted = hold.muted;
    target.volume = hold.volume;
  } catch (e) {
    // 恢复失败时保持当前状态，避免把下一条视频意外打开声音。
  } finally {
    state.applyingHold = false;
  }
  if (!hold.paused) target.play().catch(() => {});
}

function showOverlay(video, text) {
  const el = ensureOverlay();
  el.style.visibility = "";
  setOverlayMode(el, "loading", text || "正在检测…");
  el.style.display = "flex";
  state.overlayVisible = true;
  holdVideo(video);
}

function showFunnyOverlay() {
  const el = ensureOverlay();
  el.style.visibility = "";
  setOverlayMode(el, "funny", CONFIG.MEME_CAPTION);
  el.style.display = "flex";
  state.overlayVisible = true;
}

function hideOverlay(video) {
  const el = document.getElementById(OVERLAY_ID);
  if (el) {
    el.style.display = "none";
    el.style.visibility = "";
  }
  state.overlayVisible = false;
  releaseHold(video || state.currentVideo);
}

function stillCurrent(gen, key) {
  return state.enabled && gen === state.generation && key === state.currentKey;
}

function releaseProcessing(key) {
  if (state.processingKey === key) state.processingKey = "";
}

function cancelActiveRequest() {
  const id = state.activeRequestId;
  if (!id) return;
  state.activeRequestId = 0;
  sendMessage({ type: "cancel", requestId: id }).catch(() => {});
}

function clearRecheck() {
  if (state.recheckTimer) clearInterval(state.recheckTimer);
  state.recheckTimer = null;
  state.recheck = null;
}

function handleFailOpen(message) {
  if (CONFIG.FAIL_OPEN) {
    return {
      is_nsfw: false, category: "未判定", reason: message + "（FAIL_OPEN=true，已放行）",
      verdict: "SAFE", needsSecondPass: false, technical: true
    };
  }
  return {
    is_nsfw: true, category: "未判定", reason: message + "（FAIL_OPEN=false，保持遮挡）",
    verdict: "BLOCK", needsSecondPass: false, technical: true
  };
}

function eventHitsVideo(event) {
  const video = state.currentVideo;
  if (!video) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [];
  if (path.indexOf(video) !== -1) return true;
  const rect = video.getBoundingClientRect();
  return event.clientX >= rect.left && event.clientX <= rect.right &&
    event.clientY >= rect.top && event.clientY <= rect.bottom;
}

function bindMediaGuards() {
  document.addEventListener("volumechange", (event) => {
    if (state.applyingHold || !state.overlayVisible) return;
    if (state.hold && event.target === state.hold.video) forceQuiet(event.target);
  }, true);

  document.addEventListener("play", (event) => {
    if (state.applyingHold || !state.overlayVisible) return;
    if (state.hold && event.target === state.hold.video) forceQuiet(event.target);
  }, true);

  for (let i = 0; i < CLICK_EVENTS.length; i++) {
    window.addEventListener(CLICK_EVENTS[i], (event) => {
      if (!state.overlayVisible || !eventHitsVideo(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);
  }
}

function bindEvents() {
  window.addEventListener("wheel", () => schedule("wheel"), { capture: true, passive: true });
  window.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") schedule("keydown");
  }, true);
  document.addEventListener("loadedmetadata", (event) => {
    if (event.target && event.target.tagName === "VIDEO") schedule("loadedmetadata");
  }, true);
  document.addEventListener("pause", (event) => {
    if (state.recheck && event.target === state.recheck.video) {
      state.recheck.lastCheckedAt = Date.now();
      state.recheck.lastCheckedTime = Number(event.target.currentTime) || 0;
    }
  }, true);
  document.addEventListener("play", (event) => {
    if (state.recheck && event.target === state.recheck.video) {
      state.recheck.lastCheckedAt = Date.now();
      state.recheck.lastCheckedTime = Number(event.target.currentTime) || 0;
    }
  }, true);
  document.addEventListener("ended", (event) => {
    if (state.recheck && event.target === state.recheck.video) clearRecheck();
  }, true);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden" && state.overlayVisible) {
      // 后台标签页不需要继续做视觉复查；恢复可见后由 tick 重新判断。
      if (state.recheck) state.recheck.lastCheckedAt = Date.now();
    }
  });
  window.addEventListener("popstate", () => schedule("popstate"));
  hookHistory();
}

function hookHistory() {
  ["pushState", "replaceState"].forEach((name) => {
    const original = history[name];
    if (typeof original !== "function") return;
    history[name] = function () {
      const result = original.apply(this, arguments);
      schedule(name);
      return result;
    };
  });
}

function startObserver() {
  const start = () => {
    const observer = new MutationObserver(() => {
      clearTimeout(observerTimer);
      observerTimer = setTimeout(() => schedule("mutation"), CONFIG.OBSERVER_DEBOUNCE_MS);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src"]
    });
  };
  if (document.body) start();
  else document.addEventListener("DOMContentLoaded", start, { once: true });
}

function startFallbackScanner() {
  setInterval(() => schedule("interval"), CONFIG.SCAN_INTERVAL_MS);
}

function schedule(reason) {
  if (!state.enabled || isSkippedPath()) {
    if (state.overlayVisible) hideOverlay(state.currentVideo);
    clearRecheck();
    return;
  }

  const video = findMainVideo();
  if (!video) {
    if (!state.missingSince) state.missingSince = Date.now();
    if (state.overlayVisible && Date.now() - state.missingSince > CONFIG.MISSING_GRACE_MS) {
      hideOverlay(state.currentVideo);
      clearRecheck();
    }
    return;
  }
  state.missingSince = 0;

  const key = getVideoCacheKey(video);
  if (!key) return;
  if (key === state.processedKey || key === state.pendingKey || key === state.processingKey) return;

  if (key !== state.currentKey) {
    state.generation += 1;
    cancelActiveRequest();
    clearRecheck();
    state.blockedKey = "";
    state.currentKey = key;
    state.currentVideo = video;
    showOverlay(video, "正在检测…");
    log("检测到视频变化，已遮罩并暂停", reason, key);
  }

  state.pendingKey = key;
  state.pendingVideo = video;
  clearTimeout(debounceTimer);
  debounceTimer = setTimeout(processPending, CONFIG.DEBOUNCE_MS);
}

async function processPending() {
  const video = state.pendingVideo;
  let key = state.pendingKey;
  const gen = state.generation;
  state.pendingVideo = null;
  state.pendingKey = "";

  if (!stillCurrent(gen, key)) return;
  if (!video || !video.isConnected) {
    hideOverlay(video);
    return;
  }

  state.processingKey = key;
  await ensureCacheLoaded();
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }

  const caption = extractCaption(video);
  const contentKey = getVideoCacheKey(video, caption);
  if (contentKey && contentKey !== key && state.currentVideo === video) {
    if (state.processingKey === key) state.processingKey = contentKey;
    state.currentKey = contentKey;
    key = contentKey;
  }

  const cached = LustLogic.getCacheEntry(videoCache, key, Date.now());
  if (cached) {
    log("命中视频缓存，跳过 API：", cached.verdict, key, cached.category || "", cached.reason || "");
    state.processedKey = key;
    releaseProcessing(key);
    if (cached.verdict === "BLOCK") {
      await blockVideo(video, key, {
        is_nsfw: true, category: cached.category || "违规", reason: cached.reason || "缓存命中",
        verdict: "BLOCK", needsSecondPass: false
      }, { cache: false });
    } else {
      finishSafe(video, key, gen, {
        is_nsfw: false, category: cached.category || "合规", reason: cached.reason || "缓存命中",
        verdict: "SAFE", needsSecondPass: false
      }, { cache: false });
    }
    return;
  }

  const keyword = LustLogic.classifyKeywordRisk(caption, state.settings);
  if (keyword.level === "high") {
    log("命中高风险关键词，直接拦截：", keyword.hit);
    await blockVideo(video, key, {
      is_nsfw: true, category: "色情违规", reason: "高风险关键词：" + keyword.hit,
      verdict: "BLOCK", needsSecondPass: false
    }, { cache: true });
    return;
  }
  if (keyword.level === "risk") log("命中一般风险关键词，交给 AI 重点核查：", keyword.riskHits.join("、"));
  else if (keyword.contextHits.length) log("命中普通描述词（不直接判违规）：", keyword.contextHits.join("、"));
  const riskHint = keyword.level === "risk" ? keyword.riskHits.join("、") : "";

  await waitForReady(video, gen);
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }

  const firstProfile = LustLogic.frameProfileForStage("initial", CONFIG.FRAME_MAX_WIDTH);
  const firstFrame = await captureBestFrame(video, gen, firstProfile, key);
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (!firstFrame) {
    finishTechnical(video, key, gen, handleFailOpen("没有截到可用画面"));
    return;
  }

  const firstResponse = await requestClassification(video, key, gen, {
    frames: [firstFrame.dataUrl], caption: caption, riskHint: riskHint, stage: "initial"
  });
  if (firstResponse.cancelled) {
    releaseProcessing(key);
    return;
  }
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (!firstResponse.ok) {
    finishTechnical(video, key, gen, handleFailOpen(firstResponse.message || "视觉模型调用失败"));
    return;
  }

  const firstResult = firstResponse.result;
  log("首次判断：", (firstResult.verdict || "UNCERTAIN") + "｜" + (firstResult.category || "未知") + "｜" + (firstResult.reason || "无"));
  if (!LustLogic.shouldEscalate(firstResult)) {
    if (firstResult.verdict === "SAFE") finishSafe(video, key, gen, firstResult, { cache: true });
    else await blockVideo(video, key, firstResult, { cache: true });
    return;
  }

  log("首次结果需要复核，提取第二帧：", firstResult.category || firstResult.verdict);
  const confirmProfile = LustLogic.frameProfileForStage("confirm", CONFIG.FRAME_MAX_WIDTH);
  const secondFrame = await captureNextFrame(video, gen, confirmProfile, key, firstFrame.time);
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (!secondFrame) {
    const fallback = LustLogic.resolveFinalResult(firstResult, "confirm");
    log("无法获取第二帧，按首次结果保守处理：", fallback.category, fallback.reason);
    await applyFinalResult(video, key, gen, fallback, { cache: false });
    return;
  }

  const secondResponse = await requestClassification(video, key, gen, {
    frames: [firstFrame.dataUrl, secondFrame.dataUrl], caption: caption, riskHint: riskHint, stage: "confirm"
  });
  if (secondResponse.cancelled) {
    releaseProcessing(key);
    return;
  }
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (!secondResponse.ok) {
    const fallback = LustLogic.resolveFinalResult(firstResult, "confirm");
    log("二次复核失败，按首次结果保守处理：", secondResponse.message || "", fallback.category);
    await applyFinalResult(video, key, gen, fallback, { cache: false });
    return;
  }

  const finalResult = LustLogic.resolveFinalResult(secondResponse.result, "confirm");
  log("二次复核结果：", (finalResult.verdict || "") + "｜" + (finalResult.category || "") + "｜" + (finalResult.reason || ""));
  await applyFinalResult(video, key, gen, finalResult, { cache: true });
}

async function requestClassification(video, key, gen, options) {
  const requestId = ++state.requestSeq;
  state.activeRequestId = requestId;
  let response;
  try {
    response = await sendMessage({
      type: "classify",
      requestId: requestId,
      videoKey: key,
      stage: options.stage,
      frames: options.frames,
      caption: options.caption,
      riskHint: options.riskHint,
      timeoutMs: CONFIG.API_TIMEOUT_MS
    });
  } catch (err) {
    response = { status: "error", code: "messaging_error", message: err.message || "后台通信失败" };
  }
  if (state.activeRequestId === requestId) state.activeRequestId = 0;
  if (!stillCurrent(gen, key)) return { cancelled: true };
  if (!response) return { ok: false, code: "empty_response", message: "后台没有返回结果" };
  if (response.status === "ok" && response.result) {
    return { ok: true, result: LustLogic.normalizeResult(response.result) };
  }
  if (response.status === "cancelled") return { cancelled: true };
  const code = response.code || response.status || "error";
  const message = response.message || ("视觉模型调用失败（" + code + "）");
  log("视觉请求未完成：", code, message);
  return { ok: false, code: code, message: message };
}

function finishTechnical(video, key, gen, result) {
  releaseProcessing(key);
  if (!stillCurrent(gen, key)) return;
  state.processedKey = key;
  if (result.is_nsfw) {
    blockVideo(video, key, result, { cache: false });
    return;
  }
  log("检测未能完成，按配置放行：", result.reason || "");
  hideOverlay(video);
  armRecheck(video, key);
}

function finishSafe(video, key, gen, result, options) {
  releaseProcessing(key);
  if (!stillCurrent(gen, key)) return;
  state.processedKey = key;
  if (options && options.cache) saveCacheResult(key, result);
  log("检测安全，放行：", (result.category || "合规") + "｜" + (result.reason || "无"));
  hideOverlay(video);
  armRecheck(video, key);
}

async function applyFinalResult(video, key, gen, result, options) {
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (result && result.is_nsfw) await blockVideo(video, key, result, options);
  else finishSafe(video, key, gen, result, options);
}

async function blockVideo(video, key, result, options) {
  if (!state.enabled || key !== state.currentKey) {
    releaseProcessing(key);
    return;
  }
  state.processedKey = key;
  state.blockedKey = key;
  clearRecheck();
  releaseProcessing(key);
  if (options && options.cache) saveCacheResult(key, result);
  holdVideo(video);
  showFunnyOverlay();
  log("检测到擦边（" + (result.category || "违规") + "）", result.reason || "无");
  if (state.countedKey !== key) {
    state.countedKey = key;
    try {
      await bumpTodayCount();
    } catch (e) {
      log("计数失败", e.message || e);
    }
  }
}

async function bumpTodayCount() {
  const today = LustLogic.localDateString(new Date());
  const stats = await storageGet("lb_stats", { date: "", blocked: 0 });
  const next = stats && typeof stats === "object" ? stats : { date: "", blocked: 0 };
  if (next.date !== today) {
    next.date = today;
    next.blocked = 0;
  }
  next.blocked += 1;
  await storageSet({ lb_stats: next });
}

// ---------- 抽帧：先视频元素，失败再短暂隐藏遮罩做真实截图 ----------
function imageStats(imageData) {
  const data = imageData.data;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  const step = 16 * 4;
  for (let i = 0; i < data.length; i += step) {
    const luma = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    sum += luma;
    sumSq += luma * luma;
    count++;
  }
  if (!count) return { meanLuma: 0, contrast: 0 };
  const mean = sum / count;
  return { meanLuma: mean, contrast: Math.sqrt(Math.max(0, sumSq / count - mean * mean)) };
}

function captureFrameCanvas(video, profile) {
  try {
    if (!video.videoWidth || !video.videoHeight) return null;
    const w = Math.min(video.videoWidth, profile.maxWidth);
    const h = Math.max(1, Math.round(video.videoHeight * (w / video.videoWidth)));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, w, h);
    const stats = imageStats(ctx.getImageData(0, 0, w, h));
    if (LustLogic.frameQualityScore(stats.meanLuma, stats.contrast) < 0) return null;
    const dataUrl = canvas.toDataURL("image/jpeg", profile.quality);
    return {
      dataUrl: dataUrl, meanLuma: stats.meanLuma, contrast: stats.contrast,
      time: Number(video.currentTime) || 0, source: "canvas"
    };
  } catch (err) {
    return null;
  }
}

async function captureFrameVideoTrack(video, profile) {
  try {
    if (typeof video.captureStream !== "function" || typeof ImageCapture !== "function") return null;
    const stream = video.captureStream();
    const track = stream.getVideoTracks()[0];
    if (!track) return null;
    try {
      const capture = new ImageCapture(track);
      const bitmap = await capture.grabFrame();
      try {
        const sw = bitmap.width;
        const sh = bitmap.height;
        if (!sw || !sh) return null;
        const w = Math.min(sw, profile.maxWidth);
        const h = Math.max(1, Math.round(sh * (w / sw)));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0, w, h);
        const stats = imageStats(ctx.getImageData(0, 0, w, h));
        if (LustLogic.frameQualityScore(stats.meanLuma, stats.contrast) < 0) return null;
        const dataUrl = canvas.toDataURL("image/jpeg", profile.quality);
        return {
          dataUrl: dataUrl, meanLuma: stats.meanLuma, contrast: stats.contrast,
          time: Number(video.currentTime) || 0, source: "videoTrack"
        };
      } finally {
        if (bitmap.close) bitmap.close();
      }
    } finally {
      track.stop();
    }
  } catch (err) {
    return null;
  }
}

// 遮罩会挡住 captureVisibleTab，所以备用截图前短暂隐藏遮罩，
// 但视频保持暂停+静音；截完立刻恢复，尽量只暴露一个静止画面瞬间。
async function captureFrameVisible(video, profile) {
  const el = document.getElementById(OVERLAY_ID);
  const overlayWasVisible = !!el && el.style.display !== "none";
  const prevVisibility = el ? el.style.visibility : "";
  if (overlayWasVisible) {
    el.style.visibility = "hidden";
    await nextPaint();
  }
  try {
    const rect = video.getBoundingClientRect();
    const resp = await sendMessage({
      type: "captureFrame",
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      viewport: { width: window.innerWidth, height: window.innerHeight },
      maxWidth: profile.maxWidth,
      quality: profile.quality,
      minLuma: CONFIG.BLACK_LUMA
    });
    if (resp && resp.ok && resp.dataUrl && resp.meanLuma >= CONFIG.BLACK_LUMA) {
      return {
        dataUrl: resp.dataUrl,
        meanLuma: resp.meanLuma,
        contrast: Number(resp.contrast) || 0,
        time: Number(video.currentTime) || 0,
        source: "screenshot"
      };
    }
    if (resp && resp.error) log("备用截图不可用：", resp.error);
    return null;
  } catch (err) {
    log("备用截图失败：", err && err.message ? err.message : err);
    return null;
  } finally {
    if (el) {
      el.style.visibility = overlayWasVisible ? prevVisibility : "";
    }
  }
}

async function captureOneFrame(video, profile) {
  const canvasShot = captureFrameCanvas(video, profile);
  if (canvasShot) return canvasShot;
  const trackShot = await captureFrameVideoTrack(video, profile);
  if (trackShot) return trackShot;
  return captureFrameVisible(video, profile);
}

async function captureBestFrame(video, gen, profile, key) {
  let best = null;
  let bestScore = -Infinity;
  for (let attempt = 0; attempt < profile.attempts; attempt++) {
    if (!stillCurrent(gen, key) || !video.isConnected) return null;
    if (attempt > 0) await delay(CONFIG.FRAME_GAP_MS);
    const shot = await captureOneFrame(video, profile);
    if (!stillCurrent(gen, key) || !video.isConnected) return null;
    if (!shot) continue;
    const score = LustLogic.frameQualityScore(shot.meanLuma, shot.contrast);
    if (score > bestScore) {
      best = shot;
      bestScore = score;
    }
    if (score >= 0 && (attempt === profile.attempts - 1 || shot.source === "screenshot" || shot.contrast >= 8)) break;
  }
  return bestScore >= 0 ? best : null;
}

async function captureNextFrame(video, gen, profile, key, firstTime) {
  const start = Date.now();
  const baseTime = Number.isFinite(firstTime) ? firstTime : (Number(video.currentTime) || 0);
  while (stillCurrent(gen, key) && Date.now() - start < 1000) {
    if (!video.paused && !video.ended && Number(video.currentTime) - baseTime >= 0.2) break;
    await delay(120);
  }
  if (!stillCurrent(gen, key)) return null;
  return captureBestFrame(video, gen, profile, key);
}

function waitForReady(video, gen) {
  if (video.readyState >= 2 && video.videoWidth) return Promise.resolve();
  return new Promise((resolve) => {
    let timer = null;
    const done = () => {
      video.removeEventListener("loadeddata", done);
      clearTimeout(timer);
      resolve();
    };
    video.addEventListener("loadeddata", done);
    timer = setTimeout(done, CONFIG.READY_TIMEOUT_MS);
    if (gen !== state.generation) done();
  });
}

// ---------- 长视频 / 直播复查 ----------
function localFrameFingerprint(video) {
  try {
    if (!video.videoWidth || !video.videoHeight) return "";
    const w = 32;
    const h = 18;
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(video, 0, 0, w, h);
    const data = ctx.getImageData(0, 0, w, h).data;
    const sums = new Array(64).fill(0);
    const counts = new Array(64).fill(0);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const idx = (y * w + x) * 4;
        const cell = Math.min(7, Math.floor(y / (h / 8))) * 8 + Math.min(7, Math.floor(x / (w / 8)));
        sums[cell] += data[idx] * 0.299 + data[idx + 1] * 0.587 + data[idx + 2] * 0.114;
        counts[cell]++;
      }
    }
    const values = sums.map((sum, i) => counts[i] ? sum / counts[i] : 0);
    const mean = values.reduce((a, b) => a + b, 0) / values.length;
    return values.map((value) => (value >= mean ? "1" : "0")).join("");
  } catch (err) {
    return "";
  }
}

function armRecheck(video, key) {
  clearRecheck();
  if (!video || !LustLogic.shouldRecheckDuration(video.duration, state.settings.longVideoSec)) return;
  const isLive = LustLogic.isLiveDuration(video.duration);
  const fingerprint = localFrameFingerprint(video);
  state.recheck = {
    key: key,
    video: video,
    isLive: isLive,
    lastCheckedAt: Date.now(),
    lastCheckedTime: Number(video.currentTime) || 0,
    lastFingerprint: fingerprint || ""
  };
  state.recheckTimer = setInterval(() => { maybeRecheck(); }, CONFIG.RECHECK_TICK_MS);
  log("已启用低成本复查：", isLive ? "直播/直播型流" : "长视频", isLive ? state.settings.recheckLiveSec + "秒" : state.settings.recheckLongSec + "秒");
}

async function maybeRecheck() {
  const r = state.recheck;
  if (!r) {
    clearRecheck();
    return;
  }
  const video = r.video;
  const now = Date.now();
  const fingerprint = localFrameFingerprint(video);
  const fingerprintChanged = fingerprint ?
    (!r.lastFingerprint || fingerprint !== r.lastFingerprint) : undefined;
  const decision = LustLogic.shouldRecheck({
    enabled: state.enabled,
    isCurrent: state.currentKey === r.key && state.currentVideo === video && video.isConnected,
    videoPaused: video.paused,
    videoEnded: video.ended,
    pageHidden: document.visibilityState === "hidden",
    processing: !!state.processingKey,
    isLive: r.isLive,
    now: now,
    lastCheckedAt: r.lastCheckedAt,
    currentTime: Number(video.currentTime) || 0,
    lastCheckedTime: r.lastCheckedTime,
    minProgressSec: state.settings.recheckMinProgressSec,
    longIntervalSec: state.settings.recheckLongSec,
    liveIntervalSec: state.settings.recheckLiveSec,
    fingerprintChanged: fingerprintChanged
  });
  if (!decision.due) {
    if (decision.reason === "ended" || decision.reason === "not_current" || decision.reason === "disabled") {
      clearRecheck();
    }
    return;
  }
  r.lastCheckedAt = now;
  r.lastCheckedTime = Number(video.currentTime) || 0;
  if (fingerprint) r.lastFingerprint = fingerprint;
  await recheck(video, r.key);
}

async function recheck(video, key) {
  if (state.processingKey || state.currentKey !== key || state.blockedKey === key) return;
  const gen = state.generation;
  state.processingKey = key;
  log("长视频/直播复查：", key);

  const caption = extractCaption(video);
  const keyword = LustLogic.classifyKeywordRisk(caption, state.settings);
  if (keyword.level === "high") {
    await blockVideo(video, key, {
      is_nsfw: true, category: "色情违规", reason: "高风险关键词：" + keyword.hit,
      verdict: "BLOCK", needsSecondPass: false
    }, { cache: true });
    return;
  }
  const riskHint = keyword.level === "risk" ? keyword.riskHits.join("、") : "";

  const profile = LustLogic.frameProfileForStage("initial", CONFIG.FRAME_MAX_WIDTH);
  const firstFrame = await captureBestFrame(video, gen, profile, key);
  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (!firstFrame) {
    releaseProcessing(key);
    return;
  }

  const firstResponse = await requestClassification(video, key, gen, {
    frames: [firstFrame.dataUrl], caption: caption, riskHint: riskHint, stage: "recheck"
  });
  if (firstResponse.cancelled || !stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (!firstResponse.ok) {
    releaseProcessing(key);
    return;
  }

  let finalResult = firstResponse.result;
  if (LustLogic.shouldEscalate(finalResult)) {
    const confirmProfile = LustLogic.frameProfileForStage("confirm", CONFIG.FRAME_MAX_WIDTH);
    const secondFrame = await captureNextFrame(video, gen, confirmProfile, key, firstFrame.time);
    if (!stillCurrent(gen, key)) {
      releaseProcessing(key);
      return;
    }
    if (secondFrame) {
      const secondResponse = await requestClassification(video, key, gen, {
        frames: [firstFrame.dataUrl, secondFrame.dataUrl], caption: caption, riskHint: riskHint, stage: "confirm"
      });
      if (secondResponse.cancelled || !stillCurrent(gen, key)) {
        releaseProcessing(key);
        return;
      }
      if (secondResponse.ok) finalResult = secondResponse.result;
    }
    finalResult = LustLogic.resolveFinalResult(finalResult, "confirm");
  }

  if (!stillCurrent(gen, key)) {
    releaseProcessing(key);
    return;
  }
  if (finalResult.verdict === "SAFE") {
    releaseProcessing(key);
    state.processedKey = key;
    saveCacheResult(key, finalResult);
    log("长视频/直播复查安全，继续播放：", finalResult.category || "合规", finalResult.reason || "");
    return;
  }
  await blockVideo(video, key, finalResult, { cache: true });
}

function stopAll() {
  state.generation += 1;
  clearTimeout(debounceTimer);
  clearRecheck();
  cancelActiveRequest();
  state.pendingKey = "";
  state.pendingVideo = null;
  state.processingKey = "";
  hideOverlay(state.currentVideo);
}

function onStorageChanged(changes, area) {
  if (area !== "local" || !changes.lb_settings) return;
  const wasEnabled = state.enabled;
  applySettings(changes.lb_settings.newValue);
  if (!state.enabled) {
    stopAll();
    log("总开关已关闭");
    return;
  }
  log("设置已更新");
  if (!wasEnabled) {
    state.processedKey = "";
    state.pendingKey = "";
    state.processingKey = "";
    state.currentKey = "";
    schedule("enabled");
  }
}

(async function init() {
  const stored = await storageGet("lb_settings", null);
  const settings = applySettings(stored);
  if (CONFIG.API_KEY && !(stored && stored.apiKey)) {
    settings.apiKey = CONFIG.API_KEY;
    await storageSet({ lb_settings: settings });
  }
  await ensureCacheLoaded();
  chrome.storage.local.remove("lb_blacklist", () => {
    if (chrome.runtime.lastError) return;
  });
  chrome.storage.onChanged.addListener(onStorageChanged);
  bindMediaGuards();
  bindEvents();
  startObserver();
  startFallbackScanner();
  log("已启动。总开关：", state.enabled);
  if (state.enabled) schedule("init");
})();
