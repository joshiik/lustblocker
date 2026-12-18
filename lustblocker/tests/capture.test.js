const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const root = path.join(__dirname, "..");

function createContentHarness() {
  const overlay = { style: { display: "flex", visibility: "" } };
  const state = { visibilityDuringCapture: null, messages: [] };
  const sandbox = {
    console: { log() {}, warn() {}, error() {} },
    AbortController,
    WeakMap,
    setTimeout,
    clearTimeout,
    setInterval() { return 0; },
    clearInterval() {},
    requestAnimationFrame(fn) { fn(); return 0; },
    Element: function () {},
    location: { href: "https://www.douyin.com/video/123456789", pathname: "/video/123456789" },
    history: { pushState() {}, replaceState() {} },
    window: {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener() {},
      getComputedStyle() { return { display: "block", visibility: "visible" }; }
    },
    document: {
      body: null,
      visibilityState: "visible",
      addEventListener() {},
      querySelectorAll() { return []; },
      querySelector() { return null; },
      getElementById(id) { return id === "lust-blocker-overlay" ? overlay : null; },
      createElement() { return {}; }
    },
    MutationObserver: function () { this.observe = function () {}; },
    chrome: {
      runtime: {
        lastError: null,
        getURL(p) { return "chrome-extension://test/" + p; },
        sendMessage(msg, cb) {
          state.messages.push(msg.type);
          if (msg.type === "captureFrame") {
            state.visibilityDuringCapture = overlay.style.visibility;
            cb({ ok: true, dataUrl: "data:image/jpeg;base64,AAA", meanLuma: 80, contrast: 20 });
          } else {
            cb({ ok: true });
          }
        }
      },
      storage: {
        local: {
          get(q, cb) {
            const out = {};
            if (typeof q === "string") out[q] = null;
            else Object.keys(q).forEach((k) => { out[k] = null; });
            cb(out);
          },
          set(o, cb) { if (cb) cb(); },
          remove(k, cb) { if (cb) cb(); }
        },
        onChanged: { addListener() {} }
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "shared.js"), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, "content.js"), "utf8"), sandbox);
  return { sandbox, overlay, state };
}

function fakeVideo() {
  return {
    getBoundingClientRect() { return { x: 100, y: 40, width: 600, height: 600 }; },
    currentTime: 5.5
  };
}

test("visible-tab fallback hides overlay during capture and restores it afterwards", async () => {
  const h = createContentHarness();
  const profile = h.sandbox.LustLogic.frameProfileForStage("initial", 480);
  const shot = await h.sandbox.captureFrameVisible(fakeVideo(), profile);
  assert.equal(shot.source, "screenshot");
  assert.equal(h.state.visibilityDuringCapture, "hidden");
  assert.equal(h.overlay.style.visibility, "");
  assert.equal(h.state.messages.includes("captureFrame"), true);
});

test("recheck screenshot does not alter an already hidden overlay", async () => {
  const h = createContentHarness();
  h.overlay.style.display = "none";
  h.state.visibilityDuringCapture = "unset";
  const profile = h.sandbox.LustLogic.frameProfileForStage("initial", 480);
  const shot = await h.sandbox.captureFrameVisible(fakeVideo(), profile);
  assert.equal(shot.source, "screenshot");
  assert.equal(h.state.visibilityDuringCapture, "");
});
