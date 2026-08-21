/**
 * background service worker：
 *  - 聚合 content script 上报的会话/消息状态（chrome.storage.session，仅会话级）
 *  - 未读数计算 → 图标 badge
 *  - 路由：popup ↔ content；确保 douyin chat 标签页存在并等待 content 就绪
 *  - 已读游标管理（popup 打开会话 / 全部已读）
 */
// 注意：SW 会缓存 importScripts 子脚本（按文件名，查询参数无效），改协议文件需改文件名
importScripts('shared/protocol2.js');
importScripts('content/protobuf.js'); // 后台直连 imapi 复用（解析/拉取逻辑，无 DOM 依赖）

const PROTO = globalThis.DYIM;
const CHAT_URL = 'https://www.douyin.com/chat';
const BADGE_COLOR = '#FE2C55';
const MSGS_PER_CONV = 200; // 每会话缓存消息条数上限

const store = {
  async get(key, def) {
    try {
      const r = await chrome.storage.session.get(key);
      return r[key] !== undefined ? r[key] : def;
    } catch (e) {
      return def;
    }
  },
  async set(obj) {
    try { await chrome.storage.session.set(obj); } catch (e) {}
  },
};

// ── 状态 ────────────────────────────────────────────────────────
// sessions:  { [convId]: { nickname, avatarUrl, lastMsg, maxCreatedAtUs, unread } }
// readState: { [convId]: lastReadCreatedAtUs }
// msgsByConv:{ [convId]: [message] }（按时间升序缓存）
async function getSessions() { return store.get('sessions', {}); }
async function setSessions(s) {
  await store.set({ sessions: s });
  // 持久快照（storage.local）：浏览器重启后 popup 也能秒显列表
  try { await chrome.storage.local.set({ dyimSessionsSnapshot: s }); } catch (e) {}
}
async function getReadState() { return store.get('readState', {}); }
async function setReadState(r) { return store.set({ readState: r }); }
async function getMsgs() { return store.get('msgsByConv', {}); }
async function setMsgs(m) { return store.set({ msgsByConv: m }); }

async function updateBadge(sessions) {
  let total = 0;
  for (const s of Object.values(sessions)) total += s.unread || 0;
  const text = total > 0 ? (total > 99 ? '99+' : String(total)) : '';
  try {
    await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
    await chrome.action.setBadgeText({ text });
  } catch (e) {}
  return total;
}

/** 合并消息并重算未读。messages 为标准消息对象数组。opts.forceUnread 时无视页面 store 标记强制按消息重算（无页面直连场景） */
async function mergeMessages(convId, messages, opts) {
  if (!convId || !messages || !messages.length) return;
  const msgs = await getMsgs();
  const list = msgs[convId] || [];
  const byId = new Map(list.map((m) => [m.serverId, m]));
  let maxCreatedAtUs = 0n;
  for (const m of list) {
    if (BigInt(m.createdAtUs) > maxCreatedAtUs) maxCreatedAtUs = BigInt(m.createdAtUs);
  }
  for (const m of messages) {
    if (!m.serverId) continue;
    const prev = byId.get(m.serverId);
    byId.set(m.serverId, Object.assign(prev || {}, m));
    const u = BigInt(m.createdAtUs || '0');
    if (u > maxCreatedAtUs) maxCreatedAtUs = u;
  }
  let arr = [...byId.values()];
  arr.sort((a, b) => (BigInt(a.createdAtUs) > BigInt(b.createdAtUs) ? 1 : -1));
  if (arr.length > MSGS_PER_CONV) arr = arr.slice(arr.length - MSGS_PER_CONV);
  msgs[convId] = arr;
  await setMsgs(msgs);

  // 重算该会话未读：页面 store 已提供 unreadCount（页面真实未读）时以它为准，
  // 消息推算仅作为兜底（消息时间/游标可能因接口改版不可靠）
  const sessions = await getSessions();
  const readState = await getReadState();
  const conv = sessions[convId] || {};
  if ((opts && opts.forceUnread) || !conv.unreadFromStore) {
    const readCursor = readState[convId] || '0';
    let unread = 0;
    for (const m of arr) {
      if (m.isSelf || m.isRecalled || m.visible === 0) continue;
      if (BigInt(m.createdAtUs || '0') > BigInt(readCursor)) unread++;
    }
    conv.unread = unread;
  }
  conv.maxCreatedAtUs = maxCreatedAtUs.toString();
  const last = arr[arr.length - 1];
  if (last) conv.lastMsg = last.text || '[消息]';
  sessions[convId] = conv;
  await setSessions(sessions);
  await updateBadge(sessions);
}

/** content 上报会话列表 → 更新元数据（昵称/头像），保留 unread/游标 */
async function applySessions(sessions) {
  if (!sessions || !sessions.length) return; // 空上报不覆盖（页面 SDK 未加载完成的场景）
  const cur = await getSessions();
  for (const s of sessions) {
    if (!s.convId && !s.nickname) continue;
    const key = s.convId || 'dom:' + s.nickname;
    const old = cur[key] || {};
    cur[key] = {
      convId: s.convId || old.convId || '',
      nickname: s.nickname || old.nickname || '',
      avatarUrl: s.avatarUrl || old.avatarUrl || '',
      lastMsg: s.lastMsg || old.lastMsg || '',
      maxCreatedAtUs: s.lastCreatedAtUs || old.maxCreatedAtUs || '0',
      unread: s.unread !== undefined ? s.unread : (old.unread || 0),
      unreadFromStore: s.unread !== undefined || !!old.unreadFromStore,
      fromDom: !!(s.fromDom || old.fromDom),
    };
  }
  // 删除 content 已不存在的会话（页面上消失的），保留已读游标
  const alive = new Set(sessions.map((s) => s.convId || 'dom:' + s.nickname));
  for (const k of Object.keys(cur)) {
    if (!alive.has(k)) delete cur[k];
  }
  await setSessions(cur);
  await updateBadge(cur);
  return cur;
}

// ── 标签页管理 ──────────────────────────────────────────────────
async function findChatTab() {
  const tabs = await chrome.tabs.query({ url: 'https://www.douyin.com/*' });
  const chat = tabs.find((t) => t.url && t.url.indexOf('/chat') >= 0);
  return chat || (tabs.length ? tabs[0] : null);
}

async function ensureChatTab() {
  const found = await findChatTab();
  if (found) return found.id;
  // 已有抖音标签页但不在 chat → 静默导航（active:false，不抢 popup 焦点）
  const tabs = await chrome.tabs.query({ url: 'https://www.douyin.com/*' }).catch(() => []);
  if (tabs.length) {
    const tab = tabs[0];
    try { await chrome.tabs.update(tab.id, { url: CHAT_URL, active: false }); } catch (e) {}
    return tab.id;
  }
  // 后台静默打开：popup 保持焦点，消息通过 tabs.sendMessage 后台直达
  const tab = await chrome.tabs.create({ url: CHAT_URL, active: false });
  return tab.id;
}

/** 向 tab 发消息并等待 content 就绪（PING → PONG），返回 sendMessage 结果 */
async function sendToContent(tabId, msg, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 25000);
  for (;;) {
    try {
      const resp = await chrome.tabs.sendMessage(tabId, { type: PROTO.PING });
      if (resp && resp.type === PROTO.PONG) {
        return await chrome.tabs.sendMessage(tabId, msg);
      }
    } catch (e) {}
    if (Date.now() > deadline) throw new Error('content 未就绪（抖音页面可能未加载完成）');
    await new Promise((r) => setTimeout(r, 500));
  }
}

// ── 路由 ────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const t = msg && msg.type;
  (async () => {
    // content → background
    if (t === PROTO.STATE) {
      if (msg.loggedIn === false) {
        await store.set({ sessions: {}, readState: {}, msgsByConv: {} });
        await updateBadge({});
      } else if (msg.sessions) {
        await applySessions(msg.sessions);
      }
      sendResponse({ ok: true });
      return;
    }
    if (t === PROTO.NEW_MSGS) {
      await mergeMessages(msg.convId, msg.messages || []);
      sendResponse({ ok: true });
      return;
    }
    if (t === PROTO.SHORT_ID) {
      // 持久化 short_id（storage.local，重启不丢）：供后台直连轮询（无页面时收通知）使用
      if (msg.convId && msg.shortId) {
        try {
          const d = await chrome.storage.local.get('dyimShortIds');
          const shortIds = d.dyimShortIds || {};
          shortIds[msg.convId] = msg.shortId;
          await chrome.storage.local.set({ dyimShortIds: shortIds });
        } catch (e) {}
      }
      sendResponse({ ok: true });
      return;
    }
    if (t === PROTO.READY) {
      sendResponse({ ok: true });
      return;
    }

    // popup → background
    if (t === PROTO.POPUP_GET_STATE) {
      const sessions = await getSessions();
      const total = Object.values(sessions).reduce((s, v) => s + (v.unread || 0), 0);
      const tab = await findChatTab().catch(() => null);
      // popup 打开即静默准备 douyin 页（后台创建/导航，不抢焦点），点击会话时无需等待
      if (!tab) {
        ensureChatTab().catch(() => {});
      }
      // 主动触发一次刷新（让 content 重新上报）
      if (tab) {
        sendToContent(tab.id, { type: PROTO.GET_SESSIONS }, 5000)
          .then((r) => {
            if (r && r.sessions) applySessions(r.sessions);
          })
          .catch(() => {});
      }
      const list = Object.values(sessions).sort((a, b) =>
        (BigInt(a.maxCreatedAtUs || '0') > BigInt(b.maxCreatedAtUs || '0') ? -1 : 1));
      sendResponse({ sessions: list, unreadTotal: total, chatTabOpen: !!tab });
      return;
    }
    if (t === PROTO.POPUP_OPEN_CONV) {
      const tabId = await ensureChatTab();
      let messages = [];
      let error = '';
      try {
        const resp = await sendToContent(tabId, {
          type: PROTO.GET_MESSAGES,
          convId: msg.convId,
          nickname: msg.nickname,
          limit: 50,
        });
        messages = (resp && resp.messages) || [];
      } catch (e) {
        // 页面未就绪：回退本地缓存，保证 popup 能立即进入对话
        error = e.message;
        const msgs = await getMsgs();
        messages = (msgs[msg.convId] || []).slice(-50);
      }
      await mergeMessages(msg.convId, messages);
      // 标记已读（页面未就绪时也标记，不阻塞）
      const readState = await getReadState();
      const sessions = await getSessions();
      const cur = sessions[msg.convId] || {};
      readState[msg.convId] = cur.maxCreatedAtUs || '9999999999999999';
      await setReadState(readState);
      const conv = sessions[msg.convId];
      if (conv) { conv.unread = 0; await setSessions(sessions); await updateBadge(sessions); }
      // 返回 content 实时拉取的消息（升序）；DOM 兜底消息同样可见
      messages.sort((a, b) => (BigInt(a.createdAtUs || '0') > BigInt(b.createdAtUs || '0') ? 1 : -1));
      sendResponse({ messages, convId: msg.convId, nickname: msg.nickname, error: error || '' });
      return;
    }
    if (t === PROTO.POPUP_SEND) {
      const tabId = await ensureChatTab();
      const resp = await sendToContent(tabId, {
        type: PROTO.SEND,
        convId: msg.convId,
        nickname: msg.nickname,
        text: msg.text,
        refMsg: msg.refMsg || null,
      });
      sendResponse({ ok: !!(resp && resp.ok), error: (resp && resp.error) || '', warning: (resp && resp.warning) || '' });
      return;
    }
    if (t === PROTO.POPUP_REFRESH) {
      const tab = await findChatTab().catch(() => null);
      if (tab) {
        sendToContent(tab.id, { type: PROTO.GET_SESSIONS }, 8000)
          .then((r) => { if (r && r.sessions) applySessions(r.sessions); })
          .catch(() => {});
        sendResponse({ ok: true });
      } else {
        sendResponse({ ok: false, error: '未找到打开的抖音页面' });
      }
      return;
    }
    if (t === PROTO.POPUP_PREFETCH) {
      // 后台预取所有会话消息（fire-and-forget，不阻塞 popup）
      const tab = await findChatTab().catch(() => null);
      if (tab) {
        sendToContent(tab.id, { type: PROTO.POPUP_PREFETCH }, 60000)
          .then((r) => { if (r && r.sessions) applySessions(r.sessions); })
          .catch(() => {});
      }
      sendResponse({ ok: true });
      return;
    }
    if (t === PROTO.MARK_ALL_READ) {
      const sessions = await getSessions();
      const readState = await getReadState();
      for (const k of Object.keys(sessions)) {
        readState[k] = sessions[k].maxCreatedAtUs || '9999999999999999';
        sessions[k].unread = 0;
      }
      await setReadState(readState);
      await setSessions(sessions);
      await updateBadge(sessions);
      sendResponse({ ok: true });
      return;
    }
    if (t === PROTO.OPEN_TAB) {
      await chrome.tabs.create({ url: msg.url });
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false, error: 'unknown message type: ' + t });
  })().catch((e) => {
    sendResponse({ ok: false, error: e.message });
  });
  return true; // 异步 sendResponse
});

// ── 后台直连轮询（无 douyin 页面时也能收新消息通知） ────────────
let directPolling = false;

/** 组装 imapi 需要的完整 Cookie（sessionid + 其余 douyin 域 cookie） */
async function buildImapiCookie() {
  try {
    const parts = [];
    const sid = await chrome.cookies.get({ url: 'https://imapi.douyin.com', name: 'sessionid' });
    if (sid && sid.value) parts.push('sessionid=' + sid.value);
    const others = await chrome.cookies.getAll({ domain: 'douyin.com' });
    for (const c of others) {
      if (c.name === 'sessionid') continue;
      parts.push(c.name + '=' + c.value);
    }
    return parts.join('; ');
  } catch (e) {
    return '';
  }
}

/** 直连 imapi 拉取某会话最近消息（复用 protobuf.js 的解析，手动带登录 cookie） */
async function fetchDirect(convId, shortId) {
  try {
    const cookie = await buildImapiCookie();
    if (!cookie) return { error: 'no cookie' };
    globalThis.DYIM_API_COOKIE = cookie;
    const r = await globalThis.DYIM_API.fetchMessages(convId, shortId, '9999999999999999', 1, 20);
    globalThis.DYIM_API_COOKIE = '';
    if (r.error) return { error: r.error };
    return { messages: (r.messages || []).map((m) => globalThis.DYIM_API.standardize(m, convId)) };
  } catch (e) {
    return { error: e.message };
  }
}

/** 后台直连轮询：拉所有已知会话的最新消息 → badge → 新消息通知 */
async function pollDirect() {
  if (directPolling) return;
  directPolling = true;
  try {
    const sd = await chrome.storage.local.get('dyimShortIds');
    const shortIds = sd.dyimShortIds || {};
    const convs = Object.keys(shortIds);
    if (!convs.length) return; // 尚无 shortId（需要先打开过一次页面/扩展）
    const msgs = await getMsgs();
    for (const convId of convs) {
      const shortId = shortIds[convId];
      if (!shortId) continue;
      const r = await fetchDirect(convId, shortId);
      if (r.error || !r.messages || !r.messages.length) continue;
      await mergeMessages(convId, r.messages, { forceUnread: true });
    }
  } catch (e) {
  } finally {
    directPolling = false;
  }
}

// 注：扩展 SW 无法携带站点 cookie 直连 imapi（Chromium 禁止 fetch 手动 Cookie 头、credentials 不带站点 cookie），
// 直连轮询不可行；数据源依赖后台 douyin 页面（扩展自动维护）。保留 pollDirect 供将来 API 变化时使用，但不注册周期。
// chrome.alarms.create('dyim-direct-poll', { periodInMinutes: 1 });
// chrome.alarms.onAlarm.addListener((a) => { if (a.name === 'dyim-direct-poll') pollDirect(); });

// ── 兜底：清理失效的标签页引用 ──────────────────────────────────
chrome.tabs.onRemoved.addListener(async () => {
  // 无持久 tab 引用，无需处理；保留接口供后续扩展
});

chrome.runtime.onInstalled.addListener(async () => {
  await store.set({ sessions: {}, readState: {}, msgsByConv: {} });
  await updateBadge({});
  // SW 保活：每 30 秒唤醒一次，避免点击扩展图标时冷启动延迟
  chrome.alarms.create('dyim-keepalive', { periodInMinutes: 0.5 });
});

// 保活心跳：顺手刷新 badge（轻量）
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'dyim-keepalive') {
    getSessions().then(updateBadge).catch(() => {});
  }
});

// SW 唤醒时保证 badge 正确
chrome.runtime.onStartup.addListener(async () => {
  const sessions = await getSessions();
  await updateBadge(sessions);
});
