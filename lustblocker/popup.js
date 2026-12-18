// 控制面板：总开关、接口设置、关键词、缓存、预算和今日统计。

const $ = (id) => document.getElementById(id);
let currentSettings = LustLogic.normalizeSettings(null, LustLogic.DEFAULTS);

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

function readList(id) {
  return $(id).value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function readForm(enabled) {
  const raw = Object.assign({}, currentSettings, {
    enabled: enabled,
    apiKey: $("apiKey").value.trim(),
    apiUrl: $("apiUrl").value.trim(),
    apiType: $("apiType").value,
    model: $("model").value.trim(),
    keywords: readList("keywords"),
    highRiskKeywords: readList("highRiskKeywords"),
    dailyRequestLimit: Number($("dailyRequestLimit").value),
    cacheTtlMinutes: Number($("cacheTtlMinutes").value)
  });
  return LustLogic.normalizeSettings(raw, LustLogic.DEFAULTS);
}

function fillForm(settings) {
  $("toggle").checked = settings.enabled !== false;
  $("apiKey").value = settings.apiKey || "";
  $("apiUrl").value = settings.apiUrl || "";
  $("apiType").value = settings.apiType === "gemini" ? "gemini" : "openai";
  $("model").value = settings.model || "";
  $("keywords").value = (settings.keywords || []).join("\n");
  $("highRiskKeywords").value = (settings.highRiskKeywords || []).join("\n");
  $("dailyRequestLimit").value = settings.dailyRequestLimit;
  $("cacheTtlMinutes").value = settings.cacheTtlMinutes;
}

function renderStats(stats) {
  const today = LustLogic.localDateString(new Date());
  $("todayBlocked").textContent = stats && stats.date === today ? stats.blocked : 0;
}

function renderUsage(usage, settings) {
  const status = LustLogic.getUsageBudgetStatus(usage, settings.dailyRequestLimit, new Date());
  const u = status.usage;
  $("usageCalls").textContent = u.calls;
  $("usageSuccessFailed").textContent = u.success + " / " + u.failed;
  $("usageInputTokens").textContent = u.inputTokens;
  $("usageOutputTokens").textContent = u.outputTokens;
  const box = $("budgetStatus");
  box.textContent = status.text;
  box.className = "budget";
  if (status.exhausted) box.className = "budget exhausted";
  else if (!status.unlimited && status.remaining <= Math.max(3, Math.ceil(status.limit * 0.15))) {
    box.className = "budget warn";
  }
}

async function load() {
  const results = await Promise.all([
    storageGet("lb_settings", null),
    storageGet("lb_stats", { date: "", blocked: 0 }),
    storageGet("lb_usage", null)
  ]);
  currentSettings = LustLogic.normalizeSettings(results[0], LustLogic.DEFAULTS);
  fillForm(currentSettings);
  renderStats(results[1]);
  renderUsage(results[2], currentSettings);
}

function setStatus(text) {
  $("status").textContent = text;
  setTimeout(() => {
    if ($("status").textContent === text) $("status").textContent = "";
  }, 2000);
}

$("toggle").addEventListener("change", async (event) => {
  const settings = readForm(event.target.checked);
  const ok = await storageSet({ lb_settings: settings });
  if (ok) currentSettings = settings;
  setStatus(ok ? (settings.enabled ? "拦截已开启" : "拦截已暂停") : "保存失败");
});

$("toggleKey").addEventListener("click", () => {
  const input = $("apiKey");
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  $("toggleKey").textContent = show ? "隐藏" : "显示";
});

$("save").addEventListener("click", async () => {
  const settings = readForm($("toggle").checked);
  const ok = await storageSet({ lb_settings: settings });
  if (ok) {
    currentSettings = settings;
    renderUsage(await storageGet("lb_usage", null), settings);
  }
  setStatus(ok ? "设置已保存" : "保存失败");
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.lb_settings || changes.lb_stats || changes.lb_usage) load();
});

load();
