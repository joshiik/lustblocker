// 后台服务线程：持有 API Key，代发视觉请求，并截取当前标签页。
// 页面里的 DevTools 看不到这些请求，Key 也不会出现在查询参数里。
importScripts("shared.js");

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta";
const MAX_OUTPUT_TOKENS = 512;
const MAX_CONCURRENT = 1;
const MAX_WAITING = 4;
const USAGE_KEY = "lb_usage";

const coalescer = LustLogic.createRequestCoalescer();
const taskQueue = LustLogic.createTaskQueue(MAX_CONCURRENT, MAX_WAITING);
let usageLock = Promise.resolve();
let cooldown = { code: "", streak: 0, until: 0, message: "" };

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "cancel") {
    const cancelled = coalescer.cancel(msg.requestId);
    sendResponse({ ok: true, cancelled: cancelled });
    return;
  }

  if (msg.type === "captureFrame") {
    captureFrame(msg, sender)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err.message || String(err) }));
    return true;
  }

  if (msg.type === "classify") {
    const id = msg.requestId != null ? msg.requestId : ("r" + Date.now() + Math.random());
    const dedupeKey = buildClassifyKey(msg);
    coalescer.run(dedupeKey, id, function (signal) {
      return performClassify(msg, signal);
    }).then(function (outcome) {
      if (outcome.cancelled) {
        sendResponse({ status: "cancelled", code: "cancelled", message: "请求已取消" });
        return;
      }
      if (!outcome.ok) {
        const failure = LustLogic.classifyApiFailure(outcome.error);
        sendResponse({ status: "error", code: failure.code, message: failure.message });
        return;
      }
      sendResponse(outcome.value);
    });
    return true;
  }
});

function buildClassifyKey(msg) {
  const frames = Array.isArray(msg.frames) ? msg.frames : [];
  const frameHash = frames.map(function (frame) { return LustLogic.hashString(frame); }).join(",");
  return LustLogic.hashString([
    String(msg.videoKey || msg.videoId || ""),
    String(msg.stage || "initial"),
    frameHash,
    String(msg.caption || "").slice(0, 120)
  ].join("|"));
}

async function performClassify(msg, signal) {
  try {
    const result = await taskQueue.run(function () {
      return classifyNow(msg, signal);
    }, signal);
    if (result && result.cancelled) {
      return { status: "cancelled", code: "cancelled", message: "请求已取消" };
    }
    return result;
  } catch (err) {
    if (err && err.code === "queue_full") {
      return { status: "busy", code: "queue_full", message: "请求排队已满，稍后再试" };
    }
    return { status: "error", code: "queue_error", message: err && err.message ? err.message : "请求调度失败" };
  }
}

function storageGet(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get(key, (result) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(result ? result[key] : null);
    });
  });
}

function storageSet(obj) {
  return new Promise((resolve) => {
    chrome.storage.local.set(obj, () => resolve(!chrome.runtime.lastError));
  });
}

function withUsageLock(fn) {
  const next = usageLock.then(fn, fn);
  usageLock = next.then(function () { return undefined; }, function () { return undefined; });
  return next;
}

async function reserveApiCall(limit) {
  return withUsageLock(async function () {
    const raw = await storageGet(USAGE_KEY);
    const result = LustLogic.reserveUsage(raw, limit, new Date());
    if (result.allowed) await storageSet({ lb_usage: result.usage });
    return result;
  });
}

async function finishApiCall(outcome) {
  return withUsageLock(async function () {
    const raw = await storageGet(USAGE_KEY);
    const next = LustLogic.completeUsage(raw, outcome, new Date());
    await storageSet({ lb_usage: next });
    return next;
  });
}

function redact(text, key) {
  const value = String(text || "");
  if (!key) return value;
  return value.split(key).join("***");
}

async function readSettings() {
  const stored = await storageGet("lb_settings");
  return LustLogic.normalizeSettings(stored, LustLogic.DEFAULTS);
}

function base64FromBytes(bytes) {
  let binary = "";
  const chunk = 0x1000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunk, bytes.length)));
  }
  return btoa(binary);
}

function frameStats(imageData) {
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

function captureVisible(windowId) {
  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(windowId, { format: "png" }, (dataUrl) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else if (!dataUrl) reject(new Error("没有截到画面"));
      else resolve(dataUrl);
    });
  });
}

async function captureFrame(msg, sender) {
  const tab = sender && sender.tab;
  if (!tab || tab.active === false) {
    throw new Error("标签页不在前台");
  }
  const rect = msg.rect || {};
  const viewport = msg.viewport || {};
  if (!viewport.width || !viewport.height) {
    throw new Error("视口尺寸无效");
  }

  const dataUrl = await captureVisible(tab.windowId);
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  try {
    const scaleX = bitmap.width / viewport.width;
    const scaleY = bitmap.height / viewport.height;
    let sx = Math.max(0, Math.round((rect.x || 0) * scaleX));
    let sy = Math.max(0, Math.round((rect.y || 0) * scaleY));
    let sw = Math.round((rect.width || 0) * scaleX);
    let sh = Math.round((rect.height || 0) * scaleY);
    if (sx + sw > bitmap.width) sw = bitmap.width - sx;
    if (sy + sh > bitmap.height) sh = bitmap.height - sy;
    if (sw < 10 || sh < 10) throw new Error("视频区域不在画面内");

    const maxWidth = Math.max(320, Math.min(msg.maxWidth || 480, 640));
    const quality = Math.max(0.45, Math.min(Number(msg.quality) || 0.62, 0.85));
    const dw = Math.min(maxWidth, sw);
    const dh = Math.max(1, Math.round(sh * (dw / sw)));
    const canvas = new OffscreenCanvas(dw, dh);
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, dw, dh);
    const stats = frameStats(ctx.getImageData(0, 0, dw, dh));
    const minLuma = Math.max(0, Number(msg.minLuma) || 12);
    if (stats.meanLuma < minLuma) {
      const err = new Error("截到的是过暗/黑屏画面");
      err.code = "captured_too_dark";
      throw err;
    }
    const out = await canvas.convertToBlob({ type: "image/jpeg", quality: quality });
    const bytes = new Uint8Array(await out.arrayBuffer());
    return {
      ok: true,
      dataUrl: "data:image/jpeg;base64," + base64FromBytes(bytes),
      meanLuma: stats.meanLuma,
      contrast: stats.contrast
    };
  } finally {
    if (bitmap.close) bitmap.close();
  }
}

function imagePayload(dataUrl) {
  const comma = String(dataUrl || "").indexOf(",");
  return comma >= 0 ? dataUrl.slice(comma + 1) : "";
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
}

async function readModelResponse(resp) {
  const rawText = await resp.text();
  let json = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch (e) {
    json = null;
  }
  if (!resp.ok) {
    const apiError = json && json.error ? json.error : {};
    const err = new Error("HTTP " + resp.status + " " + rawText.slice(0, 180));
    err.status = resp.status;
    err.bodyText = rawText.slice(0, 1200);
    err.errorCode = apiError.code || apiError.type || "";
    err.errorParam = apiError.param || "";
    err.errorMessage = apiError.message || "";
    err.retryAfterMs = parseRetryAfter(resp.headers.get("retry-after"));
    throw err;
  }
  if (!json) {
    const err = new Error("模型响应不是合法 JSON");
    err.code = "invalid_response";
    throw err;
  }
  return { data: json, rawText: rawText };
}

async function postModelJson(url, headers, body, signal, apiType, limit) {
  const reservation = await reserveApiCall(limit);
  if (!reservation.allowed) {
    const err = new Error("今日 AI 请求已达上限（" + reservation.status.limit + " 次），已停止额外视觉请求");
    err.code = "budget_exceeded";
    throw err;
  }

  let success = false;
  let tokens = { inputTokens: 0, outputTokens: 0 };
  let responseData = null;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: headers,
      body: JSON.stringify(body),
      signal: signal
    });
    const parsed = await readModelResponse(resp);
    responseData = parsed.data;
    tokens = LustLogic.extractProviderUsage(apiType, responseData);
    success = true;
    return responseData;
  } catch (err) {
    if (err && err.name === "AbortError") {
      throw err;
    }
    if (err && !err.status && !err.errorMessage) {
      const blob = String(err.message || "").toLowerCase();
      if (blob.indexOf("failed to fetch") !== -1 || blob.indexOf("networkerror") !== -1) {
        err.code = "network_error";
      }
    }
    throw err;
  } finally {
    await finishApiCall({
      success: success,
      inputTokens: tokens ? tokens.inputTokens : 0,
      outputTokens: tokens ? tokens.outputTokens : 0
    });
  }
}

function createCombinedSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(function () {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  function forwardAbort() { controller.abort(); }
  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener("abort", forwardAbort, { once: true });
  }
  return {
    signal: controller.signal,
    didTimeout: function () { return timedOut; },
    cleanup: function () {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", forwardAbort);
    }
  };
}

function updateCooldown(failure) {
  if (!failure || failure.code === "cancelled" || failure.code === "budget_exceeded") return;
  if (cooldown.code === failure.code) cooldown.streak += 1;
  else cooldown = { code: failure.code, streak: 1, until: 0, message: failure.message };
  const ms = LustLogic.cooldownMsForError(failure.code, cooldown.streak, failure.retryAfterMs);
  if (ms > 0) {
    cooldown.until = Date.now() + ms;
    cooldown.message = failure.message;
  }
}

function resetCooldown() {
  cooldown = { code: "", streak: 0, until: 0, message: "" };
}

function framesOf(msg) {
  const frames = Array.isArray(msg.frames) ? msg.frames : [];
  return frames.filter(function (frame) {
    return typeof frame === "string" && frame.indexOf("data:image/") === 0;
  }).slice(0, 2);
}

async function classifyNow(msg, signal) {
  const settings = await readSettings();
  const now = Date.now();
  if (cooldown.until > now) {
    const seconds = Math.max(1, Math.ceil((cooldown.until - now) / 1000));
    return {
      status: "error",
      code: "cooldown",
      message: (cooldown.message || "服务暂时不可用") + "，冷却中，约 " + seconds + " 秒后再试"
    };
  }
  if (!settings.apiKey) {
    return { status: "no_key", code: "no_key", message: "未配置 API Key，仅使用关键词层" };
  }
  const frames = framesOf(msg);
  if (!frames.length) return { status: "error", code: "no_frame", message: "没有可识别的画面" };

  const timeoutMs = Math.max(3000, Math.min(Number(msg.timeoutMs) || 15000, 30000));
  const combined = createCombinedSignal(signal, timeoutMs);
  const caption = String(msg.caption || "").slice(0, 500);
  const riskHint = String(msg.riskHint || "").slice(0, 120);
  try {
    let result;
    if (settings.apiType === "gemini") {
      result = await callGemini(settings, frames, caption, riskHint, combined.signal);
    } else {
      result = await callOpenAI(settings, frames, caption, riskHint, combined.signal);
    }
    resetCooldown();
    return result;
  } catch (err) {
    if (combined.didTimeout()) {
      const timeoutError = new Error("请求超时");
      timeoutError.name = "AbortError";
      timeoutError.code = "timeout";
      err = timeoutError;
    } else if (err && err.name === "AbortError") {
      err.code = "cancelled";
    }
    if (err && err.code === "budget_exceeded") {
      return { status: "budget_exceeded", code: "budget_exceeded", message: err.message };
    }
    const failure = LustLogic.classifyApiFailure(err);
    if (failure.code === "cancelled") {
      return { status: "cancelled", code: "cancelled", message: failure.message };
    }
    updateCooldown(failure);
    return { status: "error", code: failure.code, message: redact(failure.message, settings.apiKey), retryAfterMs: failure.retryAfterMs };
  } finally {
    combined.cleanup();
  }
}

async function callOpenAI(settings, frames, caption, riskHint, signal) {
  const prompt = LustLogic.buildAuditPrompt(caption, { riskHint: riskHint });
  const content = [{ type: "text", text: prompt }];
  for (let i = 0; i < frames.length; i++) {
    content.push({ type: "image_url", image_url: { url: frames[i] } });
  }
  const body = {
    model: settings.model,
    temperature: 0,
    max_tokens: MAX_OUTPUT_TOKENS,
    messages: [
      { role: "system", content: "直接输出最终 JSON，不要输出任何思考过程、解释或额外文字。" },
      { role: "user", content: content }
    ],
    response_format: { type: "json_object" }
  };
  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + settings.apiKey
  };

  let data;
  try {
    data = await postModelJson(settings.apiUrl, headers, body, signal, "openai", settings.dailyRequestLimit);
  } catch (err) {
    if (!LustLogic.shouldRetryWithoutResponseFormat(err)) throw err;
    delete body.response_format;
    data = await postModelJson(settings.apiUrl, headers, body, signal, "openai", settings.dailyRequestLimit);
  }
  return readOpenAIResult(data);
}

function readOpenAIResult(data) {
  const choice = data && data.choices && data.choices[0];
  const message = choice && choice.message;
  const content = message && message.content;

  if ((choice && choice.finish_reason === "content_filter") || (message && message.refusal)) {
    return {
      status: "ok",
      result: {
        is_nsfw: true,
        category: "色情违规",
        reason: "平台内容安全拦截：" + ((message && message.refusal) || "内容未通过审核"),
        verdict: "BLOCK",
        needsSecondPass: false
      }
    };
  }

  if (choice && choice.finish_reason === "length") {
    if (content) {
      const parsed = LustLogic.parseResult(content);
      if (parsed.verdict !== "UNCERTAIN") return { status: "ok", result: parsed };
    }
    return { status: "truncated", code: "truncated", message: "模型输出被截断，未能得到完整结论" };
  }
  if (!content) {
    return {
      status: "ok",
      result: {
        is_nsfw: false,
        category: "无法判断",
        reason: "模型返回内容为空",
        verdict: "UNCERTAIN",
        needsSecondPass: true
      }
    };
  }
  return { status: "ok", result: LustLogic.parseResult(content) };
}

async function callGemini(settings, frames, caption, riskHint, signal) {
  const prompt = LustLogic.buildAuditPrompt(caption, { riskHint: riskHint });
  const parts = [{ text: prompt }];
  for (let i = 0; i < frames.length; i++) {
    const payload = imagePayload(frames[i]);
    if (!payload) continue;
    parts.push({ inline_data: { mime_type: "image/jpeg", data: payload } });
  }
  const url = GEMINI_BASE + "/models/" + encodeURIComponent(settings.model) + ":generateContent";
  const headers = {
    "Content-Type": "application/json",
    "x-goog-api-key": settings.apiKey
  };
  const body = {
    systemInstruction: {
      parts: [{ text: "直接输出最终 JSON，不要输出任何思考过程、解释或额外文字。" }]
    },
    contents: [{ role: "user", parts: parts }],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      responseMimeType: "application/json"
    }
  };

  let data;
  try {
    data = await postModelJson(url, headers, body, signal, "gemini", settings.dailyRequestLimit);
  } catch (err) {
    if (!LustLogic.shouldRetryWithoutResponseFormat(err)) throw err;
    delete body.generationConfig.responseMimeType;
    data = await postModelJson(url, headers, body, signal, "gemini", settings.dailyRequestLimit);
  }
  return readGeminiResult(data);
}

function readGeminiResult(data) {
  const candidate = data && data.candidates && data.candidates[0];
  const text = candidate && candidate.content && candidate.content.parts &&
    candidate.content.parts[0] && candidate.content.parts[0].text;
  if (candidate && candidate.finishReason === "MAX_TOKENS") {
    if (text) {
      const parsed = LustLogic.parseResult(text);
      if (parsed.verdict !== "UNCERTAIN") return { status: "ok", result: parsed };
    }
    return { status: "truncated", code: "truncated", message: "模型输出被截断，未能得到完整结论" };
  }
  if (!text) {
    return {
      status: "ok",
      result: {
        is_nsfw: false,
        category: "无法判断",
        reason: "模型返回内容为空",
        verdict: "UNCERTAIN",
        needsSecondPass: true
      }
    };
  }
  return { status: "ok", result: LustLogic.parseResult(text) };
}
