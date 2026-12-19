// prefsync.js: keeps each user's preferences on the server.
//
// The rest of the UI reads and writes its preferences in localStorage under
// keys starting with "clickview." (see the list in app.js). This file runs
// first and:
//
//   1. fetches the user's saved preferences (GET /api/prefs) and copies them
//      into localStorage, so every page reads them as before;
//   2. the first time a user has nothing saved on the server, uploads what
//      this browser already has instead (nothing is lost on upgrade);
//   3. sends every later change of a "clickview." key to the server
//      (PATCH /api/prefs), batched, so it follows the user to any browser;
//   4. then loads the UI scripts listed in its data-load attribute, in order.
//
// If the server cannot be reached the UI still works from localStorage.
// window.clickviewPrefs says who the preferences are saved for, once synced.
(async () => {
  const PREFIX = "clickview.";
  const me = document.currentScript;
  const scripts = (me?.dataset.load || "").split(/\s+/).filter(Boolean);
  const headers = { "X-Clickview-Request": "1", "Content-Type": "application/json" };
  const store = window.localStorage;
  const proto = Object.getPrototypeOf(store);
  const set = proto.setItem, remove = proto.removeItem, clear = proto.clear;

  const ownKeys = () => {
    const out = [];
    try { for (let i = 0; i < store.length; i++) { const k = store.key(i); if (k?.startsWith(PREFIX)) out.push(k); } } catch (_) { /* storage blocked */ }
    return out;
  };
  const send = (body, keepalive = false) =>
    fetch("/api/prefs", { method: "PATCH", headers, credentials: "same-origin", keepalive, body: JSON.stringify(body) })
      .then((r) => { if (!r.ok) r.text().then((t) => console.warn("clickview: preferences not saved:", t)); })
      .catch((e) => console.warn("clickview: preferences not saved:", e));

  let synced = false;
  try {
    const r = await fetch("/api/prefs", { headers, credentials: "same-origin" });
    if (r.ok) {
      const server = await r.json();
      if (!server.saved) {
        const all = {};
        ownKeys().forEach((k) => (all[k] = store.getItem(k)));
        if (Object.keys(all).length) await send({ set: all, replace: true });
      } else {
        const vals = server.values || {};
        ownKeys().forEach((k) => { if (!(k in vals)) remove.call(store, k); });
        Object.entries(vals).forEach(([k, v]) => { try { set.call(store, k, v); } catch (_) { /* full */ } });
      }
      synced = true;
      window.clickviewPrefs = { user: server.user, storage: server.storage, flush: async () => {} };
    }
  } catch (_) { /* offline or not signed in yet: keep the browser's copy */ }

  if (synced) {
    // Batch changes: the UI may write the same key many times in a row.
    let pending = {}, timer = null;
    // keepalive (when the page goes away) is limited to 64 KB by browsers.
    const flush = async (keepalive = false) => {
      clearTimeout(timer); timer = null;
      if (!Object.keys(pending).length) return;
      const body = { set: pending };
      pending = {};
      await send(body, keepalive && JSON.stringify(body).length < 60000);
    };
    // Call before reloading the page so a large change is not cut off.
    window.clickviewPrefs.flush = () => flush();
    const queue = (k, v) => {
      if (typeof k !== "string" || !k.startsWith(PREFIX)) return;
      pending[k] = v;
      if (!timer) timer = setTimeout(flush, 500);
    };
    proto.setItem = function (k, v) {
      set.call(this, k, v);
      if (this === store) queue(String(k), String(v));
    };
    proto.removeItem = function (k) {
      remove.call(this, k);
      if (this === store) queue(String(k), null);
    };
    proto.clear = function () {
      const keys = this === store ? ownKeys() : [];
      clear.call(this);
      keys.forEach((k) => queue(k, null));
    };
    addEventListener("pagehide", () => flush(true));
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(true); });
  }

  for (const src of scripts) {
    await new Promise((resolve) => {
      const s = document.createElement("script");
      s.src = src;
      s.onload = s.onerror = resolve;
      document.body.appendChild(s);
    });
  }
})();
