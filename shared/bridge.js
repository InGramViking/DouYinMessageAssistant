/**
 * ISOLATED world 桥接脚本（manifest 中不带 world 字段 = 默认隔离世界）：
 *
 * MAIN world 的 content 脚本无法访问 chrome.runtime 等扩展 API（Chromium 平台限制），
 * 因此本脚本在隔离世界里持有扩展 API，通过 window.postMessage 双向转发：
 *
 *   页面(MAIN) → 扩展：  { __dyimBridge: 'p2e',   id?, payload }   可选 id 带回执
 *   扩展 → 页面(MAIN)：  { __dyimBridge: 'e2p',   id,  payload }
 *   回执（页面→扩展）：  { __dyimBridge: 'p2e-r', id,  payload }
 *   回执（扩展→页面）：  { __dyimBridge: 'e2p-r', id,  payload }
 *
 * 页面侧仅处理 e2p / e2p-r，扩展侧仅处理 p2e / p2e-r，标签互斥避免循环。
 */
(function () {
  'use strict';

  console.log('[dyim-bridge] loaded, chrome.runtime =', typeof chrome.runtime);

  const TAG = '__dyimBridge';

  // ── 页面(MAIN) → background ─────────────────────────────────
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d[TAG] !== 'p2e' || !d.payload) return;
    if (d.id) {
      // 需要回执：转发后把 background 的响应回投页面
      try {
        chrome.runtime.sendMessage(d.payload, (resp) => {
          if (chrome.runtime.lastError) resp = { ok: false, error: chrome.runtime.lastError.message };
          window.postMessage({ [TAG]: 'e2p-r', id: d.id, payload: resp || {} }, '*');
        });
      } catch (err) {
        window.postMessage({ [TAG]: 'e2p-r', id: d.id, payload: { ok: false, error: err.message } }, '*');
      }
    } else {
      // fire-and-forget（STATE / NEW_MSGS / READY / SHORT_ID）
      try { chrome.runtime.sendMessage(d.payload); } catch (err) {}
    }
  });

  // ── background → 页面(MAIN)，等待页面回执后 sendResponse ──────
  const pending = new Map(); // id -> { sendResponse, timer }
  let seq = 0;

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.type) return; // 非 content 消息，交给 background 自己处理
    const id = 'b' + (++seq) + '_' + Date.now();
    // PING 探活要快（background 每 500ms 重试），其他指令给足时间
    const timeoutMs = msg.type === 'dyim_ping' ? 1500 : 15000;
    window.postMessage({ [TAG]: 'e2p', id, payload: msg }, '*');
    pending.set(id, { sendResponse });
    const timer = setTimeout(() => {
      const p = pending.get(id);
      if (p) { pending.delete(id); p.sendResponse(null); }
    }, timeoutMs);
    pending.get(id).timer = timer;
    return true; // 异步回执
  });

  // 页面回执 → 完成 background 的 sendResponse
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d[TAG] !== 'p2e-r' || !d.id) return;
    const p = pending.get(d.id);
    if (!p) return; // 已超时或重复回执
    pending.delete(d.id);
    clearTimeout(p.timer);
    p.sendResponse(d.payload || {});
  });
})();
