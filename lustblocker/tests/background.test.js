const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const root = path.join(__dirname, "..");

function createBackgroundHarness(initialSettings) {
  let listener = null;
  const store = {
    lb_settings: Object.assign({
      enabled: true,
      apiKey: "test-key",
      apiUrl: "https://api.deepseek.com/chat/completions",
      apiType: "openai",
      model: "deepseek-flash",
      dailyRequestLimit: 10
    }, initialSettings || {})
  };
  const state = { fetchCalls: 0, fetchMode: "ok" };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    AbortController,
    setTimeout,
    clearTimeout,
    URL,
    btoa: (s) => Buffer.from(s, "binary").toString("base64"),
    chrome: {
      runtime: {
        lastError: null,
        onMessage: { addListener(fn) { listener = fn; } }
      },
      storage: {
        local: {
          get(key, cb) {
            const out = {};
            if (typeof key === "string") out[key] = store[key];
            else Object.assign(out, key);
            cb(out);
          },
          set(obj, cb) { Object.assign(store, obj); if (cb) cb(); }
        }
      },
      tabs: { captureVisibleTab() {} }
    },
    fetch: async (url, opts) => {
      state.fetchCalls++;
      if (state.fetchMode === "abort") {
        return await new Promise((resolve, reject) => {
          opts.signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          }, { once: true });
        });
      }
      await new Promise((r) => setTimeout(r, 5));
      if (state.fetchMode === "retry_format" && state.fetchCalls === 1) {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({
            error: { message: "response_format json_object is not supported", param: "response_format", type: "invalid_request_error" }
          }),
          headers: { get() { return null; } }
        };
      }
      if (state.fetchMode === "bad400") {
        return {
          ok: false,
          status: 400,
          text: async () => JSON.stringify({ error: { message: "invalid model name", type: "invalid_request_error" } }),
          headers: { get() { return null; } }
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '{"category":"合规","reason":"正常"}' }, finish_reason: "stop" }],
          usage: { prompt_tokens: 100, completion_tokens: 20 }
        }),
        headers: { get() { return null; } }
      };
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  sandbox.importScripts = (file) => vm.runInContext(fs.readFileSync(path.join(root, file), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "background.js"), "utf8"), sandbox);
  return {
    store,
    state,
    send(msg) {
      return new Promise((resolve) => {
        const keep = listener(msg, { tab: { active: true, windowId: 1 } }, resolve);
        assert.equal(keep, true);
      });
    }
  };
}

function classifyMessage(requestId, videoKey) {
  return {
    type: "classify",
    requestId,
    videoKey,
    stage: "initial",
    frames: ["data:image/jpeg;base64,AAAA"],
    caption: "测试",
    timeoutMs: 3000
  };
}

test("background coalesces identical requests, counts once and records tokens", async () => {
  const h = createBackgroundHarness();
  const [a, b] = await Promise.all([
    h.send(classifyMessage(1, "aweme:1")),
    h.send(classifyMessage(2, "aweme:1"))
  ]);
  assert.equal(h.state.fetchCalls, 1);
  assert.equal(a.status, "ok");
  assert.equal(a.result.verdict, "SAFE");
  assert.deepEqual(a, b);
  assert.equal(h.store.lb_usage.calls, 1);
  assert.equal(h.store.lb_usage.success, 1);
  assert.equal(h.store.lb_usage.failed, 0);
  assert.equal(h.store.lb_usage.inputTokens, 100);
  assert.equal(h.store.lb_usage.outputTokens, 20);
});

test("background retries only response_format 400 and accounts both attempts", async () => {
  const h = createBackgroundHarness();
  h.state.fetchMode = "retry_format";
  const result = await h.send(classifyMessage(3, "aweme:2"));
  assert.equal(result.status, "ok");
  assert.equal(h.state.fetchCalls, 2);
  assert.equal(h.store.lb_usage.calls, 2);
  assert.equal(h.store.lb_usage.success, 1);
  assert.equal(h.store.lb_usage.failed, 1);

  const h2 = createBackgroundHarness();
  h2.state.fetchMode = "bad400";
  const bad = await h2.send(classifyMessage(4, "aweme:3"));
  assert.equal(bad.status, "error");
  assert.equal(bad.code, "bad_request");
  assert.equal(h2.state.fetchCalls, 1);
});

test("background stops at the daily budget without sending another API call", async () => {
  const h = createBackgroundHarness({ dailyRequestLimit: 1 });
  const first = await h.send(classifyMessage(5, "aweme:4"));
  assert.equal(first.status, "ok");
  h.state.fetchCalls = 0;
  const second = await h.send(classifyMessage(6, "aweme:5"));
  assert.equal(second.status, "budget_exceeded");
  assert.equal(h.state.fetchCalls, 0);
  assert.equal(h.store.lb_usage.calls, 1);
});

test("background cancellation aborts the in-flight fetch", async () => {
  const h = createBackgroundHarness({ dailyRequestLimit: 0 });
  h.state.fetchMode = "abort";
  const pending = h.send(classifyMessage(7, "aweme:6"));
  await new Promise((r) => setTimeout(r, 10));
  const cancel = await h.send({ type: "cancel", requestId: 7 });
  const response = await pending;
  assert.equal(cancel.cancelled, true);
  assert.equal(response.status, "cancelled");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(h.store.lb_usage.failed, 1);
});
