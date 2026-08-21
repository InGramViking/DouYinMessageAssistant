/**
 * content 主脚本（MAIN world，注入 douyin.com 所有页面）：
 *  - fetch/XHR 拦截器：从 SDK 的 get_by_conversation 请求中"偷"单聊 short_id，
 *    并截获 SDK 拉取的最新消息（实时性来源）
 *  - 轮询：会话列表 + 每会话最近消息 → 上报 background（badge 计数）
 *  - 消息路由：响应 background 的拉消息/发送/激活会话/用户信息指令
 */
(function () {
  'use strict';

  const P = globalThis.DYIM_API;
  const D = globalThis.DYIM_DOM;
  const PROTO = globalThis.DYIM;

  // MAIN world 无 chrome.runtime，通过 shared/bridge.js（隔离世界）postMessage 中转
  const BRIDGE = '__dyimBridge';

  const POLL_INTERVAL = 20000; // 会话/消息轮询周期
  const CONV_PROBE_INTERVAL = 30000; // store 探测缓存周期

  const state = {
    me: null,
    shortIds: {},       // convId -> shortId（拦截器捕获）
    convs: [],          // 最近一次会话列表（含昵称/头像等）
    lastConvProbe: 0,
    ready: false,
    loggedIn: null,
    isChat: false,
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ── 拦截器 ────────────────────────────────────────────────────
  function tryParseShortIdFromBody(body) {
    try {
      const buf = body instanceof Uint8Array ? body : new Uint8Array(body);
      if (!buf.length) return null;
      const f8 = P._internals.extractField(buf, 8);
      if (!f8) return null;
      const f301 = P._internals.extractField(f8, 301);
      if (!f301) return null;
      // f301 内：f1=conv_id (string), f3=cursor/short_id (varint)
      let convId = null, shortId = null, pos = 0;
      while (pos < f301.length) {
        let tag; [tag, pos] = P._internals.decodeVarint(f301, pos);
        const fn = tag >> 3, wt = tag & 7;
        if (wt === 0) {
          let v; [v, pos] = P._internals.decodeVarintBig(f301, pos);
          if (fn === 3) shortId = v.toString();
        } else if (wt === 2) {
          let len; [len, pos] = P._internals.decodeVarint(f301, pos);
          if (fn === 1) {
            try { convId = new TextDecoder().decode(f301.slice(pos, pos + len)); } catch (e) {}
          }
          pos += len;
        } else if (wt === 1) pos += 8;
        else if (wt === 5) pos += 4;
        else break;
      }
      if (shortId && shortId !== '0' && convId) {
        state.shortIds[convId] = shortId;
        reportShortId(convId, shortId);
        return { convId, shortId };
      }
    } catch (e) {}
    return null;
  }

  function handleConvResponse(convId, data) {
    try {
      const p = P.parseResponse(data);
      if (!p.msgs || !p.msgs.length) return;
      const msgs = p.msgs.map((m) => P.standardize(m, convId));
      markSelf(msgs);
      post({ type: PROTO.NEW_MSGS, convId, messages: msgs });
    } catch (e) {}
  }

  function installInterceptor() {
    // ── XMLHttpRequest ──
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      this._dyimUrl = typeof url === 'string' ? url : String(url);
      return origOpen.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (body) {
      const url = this._dyimUrl || '';
      if (url.indexOf('get_by_conversation') >= 0 && body) {
        const parsed = tryParseShortIdFromBody(body);
        if (parsed) {
          const convId = parsed.convId;
          const onLoad = () => {
            try {
              if (this.response && this.response.byteLength) {
                handleConvResponse(convId, new Uint8Array(this.response));
              }
            } catch (e) {}
          };
          if (this.addEventListener) this.addEventListener('load', onLoad);
        }
      }
      return origSend.apply(this, arguments);
    };

    // ── fetch ──
    const origFetch = window.fetch;
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('get_by_conversation') >= 0) {
        const bodyP = (() => {
          if (init && init.body) {
            if (init.body instanceof ArrayBuffer) return Promise.resolve(init.body);
            if (typeof init.body.arrayBuffer === 'function') return Promise.resolve(init.body.arrayBuffer());
          }
          return Promise.resolve(null);
        })();
        bodyP.then((b) => { if (b) tryParseShortIdFromBody(b); }).catch(() => {});
      }
      const respP = origFetch.apply(this, arguments);
      if (url.indexOf('get_by_conversation') >= 0) {
        respP.then((resp) => {
          resp.clone().arrayBuffer().then((b) => {
            // 响应里的 convId 未知，从请求侧记录
            if (init && init.body) {
              if (init.body instanceof ArrayBuffer) {
                const p = tryParseShortIdFromBody(init.body);
                if (p) handleConvResponse(p.convId, new Uint8Array(b));
              } else if (typeof init.body.arrayBuffer === 'function') {
                init.body.arrayBuffer().then((bb) => {
                  const p = tryParseShortIdFromBody(bb);
                  if (p) handleConvResponse(p.convId, new Uint8Array(b));
                }).catch(() => {});
              }
            }
          }).catch(() => {});
        }).catch(() => {});
      }
      return respP;
    };
  }

  // ── 状态与上报 ────────────────────────────────────────────────
  function markSelf(msgs) {
    const me = state.me;
    if (me && me.uid) {
      for (const m of msgs) m.isSelf = String(m.senderUid) === String(me.uid);
    }
  }

  function reportShortId(convId, shortId) {
    post({ type: PROTO.SHORT_ID, convId, shortId });
  }

  function post(msg) {
    try { window.postMessage({ [BRIDGE]: 'p2e', payload: msg }, '*'); } catch (e) {}
  }

  /** 三态登录检测：true=已登录 / false=明确未登录 / null=未知（页面 SDK 未加载，不要下结论） */
  function detectLogin() {
    try {
      const uis = window.userInfoStore;
      if (uis && uis.curLoginUserInfo) {
        const me = uis.curLoginUserInfo;
        state.me = { uid: String(me.uid || ''), nickname: me.nickname || '', avatarUrl: me.avatarUrl || me.avatar300Url || '' };
        state.loggedIn = true;
        return true;
      }
      if (document.querySelector('img[src*="qrcode"], [class*="QrCode"], [class*="qrcode"]')) {
        state.loggedIn = false;
        state.me = null;
        return false;
      }
      if (window.conversationStore && window.conversationStore.curConversationId) {
        state.loggedIn = true;
        return true;
      }
      if (document.querySelector(D.selectors.SEL_CONV_ITEM)) {
        state.loggedIn = true;
        return true;
      }
      // SDK 尚未加载完成（页面加载早期）→ 未知，保持上次结论
      return state.loggedIn;
    } catch (e) {
      return state.loggedIn;
    }
  }

  /** 会话列表：store 优先（带缓存），DOM 回退 */
  async function getConversations() {
    const now = Date.now();
    if (now - state.lastConvProbe > CONV_PROBE_INTERVAL) {
      const fromStore = D.probeConversationStore();
      state.lastConvProbe = now;
      if (fromStore && fromStore.length) {
        state.convs = fromStore;
        return state.convs;
      }
    }
    if (state.convs.length) return state.convs; // store 无数据时用上次结果
    const fromDom = D.readConvItemsFromDom();
    if (fromDom.length) {
      state.convs = fromDom.map((d) => ({
        convId: '',
        nickname: d.nickname,
        avatarUrl: d.avatarUrl,
        lastMsg: d.preview,
        lastCreatedAtUs: '',
        fromDom: true,
      }));
      return state.convs;
    }
    return [];
  }

  /** 单会话拉取最近消息（有 shortId 时） */
  async function fetchRecentForConv(conv) {
    if (!conv.convId) return [];
    let shortId = state.shortIds[conv.convId];
    if (!shortId && /^\d+$/.test(conv.convId)) shortId = conv.convId;
    if (!shortId && conv.shortId) shortId = conv.shortId; // store 探测所得，无需激活会话
    if (!shortId && typeof D.probeShortId === 'function') shortId = D.probeShortId(conv.convId);
    if (!shortId) return []; // 单聊且未偷到 short_id：等用户打开会话或拦截器捕获
    try {
      const r = await P.fetchMessages(conv.convId, shortId, '9999999999999999', 1, 20);
      if (r.error) return [];
      const msgs = (r.messages || []).map((m) => P.standardize(m, conv.convId));
      markSelf(msgs);
      return msgs;
    } catch (e) {
      return [];
    }
  }

  let polling = false;
  async function poll() {
    if (polling) return;
    polling = true;
    try {
      state.isChat = D.isChatPage() || location.pathname.indexOf('/chat') >= 0;
      const loggedIn = detectLogin();
      if (loggedIn === false) {
        state.me = null;
        post({ type: PROTO.STATE, me: null, sessions: [], loggedIn: false, isChat: state.isChat, ready: state.ready });
        return;
      }
      if (loggedIn === null) return; // 页面 SDK 未就绪，等下一轮
      const convs = await getConversations();
      const sessions = convs.map((c) => ({
        convId: c.convId,
        nickname: c.nickname,
        avatarUrl: c.avatarUrl || '',
        lastMsg: c.lastMsg || '',
        lastCreatedAtUs: c.lastCreatedAtUs || c.lastTs || '',
        unread: c.unread || 0,
        fromDom: !!c.fromDom,
      }));
      post({
        type: PROTO.STATE,
        me: state.me,
        sessions,
        loggedIn: true,
        isChat: state.isChat,
        ready: state.ready,
      });
      // 只对"有未读"的会话拉最近消息预热缓存（全量拉易触发风控；其余会话在 popup 打开时按需拉取）
      let i = 0;
      for (const conv of convs) {
        if (!(conv.unread > 0)) continue;
        await sleep(800 * i);
        const msgs = await fetchRecentForConv(conv);
        if (msgs.length) post({ type: PROTO.NEW_MSGS, convId: conv.convId, messages: msgs });
        i++;
      }
    } catch (e) {
    } finally {
      polling = false;
    }
  }

  /** 预取所有会话的最近消息（popup 打开时触发，交错请求降低风控风险） */
  let prefetching = false;
  async function prefetchAll() {
    if (prefetching) return;
    prefetching = true;
    try {
      const convs = await getConversations();
      let i = 0;
      for (const conv of convs) {
        if (!conv.convId) continue;
        await sleep(250 * i); // 每 250ms 一个，16 个会话约 4 秒内完成
        const msgs = await fetchRecentForConv(conv);
        if (msgs.length) post({ type: PROTO.NEW_MSGS, convId: conv.convId, messages: msgs });
        i++;
      }
    } catch (e) {
    } finally {
      prefetching = false;
    }
  }

  // ── 路由：响应 background ─────────────────────────────────────
  /**
   * 获取会话 short_id（用于拉消息），优先级：
   * 1. 拦截器捕获的 short_id
   * 2. 数字 convId 本身（部分会话可直接作 cursor）
   * 3. 页面 store 直读（无需激活会话、不切换网页当前会话）
   * 4. 兜底：激活会话触发 SDK 拉取（会切换网页，仅发送/极端场景使用）
   */
  async function ensureShortId(convId, nickname, allowActivate) {
    if (state.shortIds[convId]) return state.shortIds[convId];
    if (/^\d+$/.test(convId)) return convId;
    const fromStore = typeof D.probeShortId === 'function' ? D.probeShortId(convId) : '';
    if (fromStore) return fromStore;
    if (nickname && allowActivate) {
      await D.activateConversation(nickname); // 触发 SDK 拉消息 → 拦截器捕获 short_id
      const deadline = Date.now() + 8000;
      while (!state.shortIds[convId] && Date.now() < deadline) await sleep(200);
    }
    return state.shortIds[convId] || null;
  }

  async function handleGetMessages(convId, nickname, limit) {
    const msgs = [];
    // 查看消息：不激活会话（避免切换网页当前会话），store 直读 short_id 即可
    const shortId = await ensureShortId(convId, nickname, false);
    if (shortId) {
      // 单页 50 条：一个 imapi 请求即可，减少打开会话的等待
      const r = await P.fetchMessages(convId, shortId, '9999999999999999', 1, Math.max(limit || 30, 50));
      if (!r.error) {
        for (const m of r.messages) msgs.push(P.standardize(m, convId));
      }
    }
    markSelf(msgs);
    // API 拉不到（无 short_id / 失败）→ 仅当页面当前已激活该会话时回退 DOM（不主动切换网页）
    if (!msgs.length && nickname) {
      const curConv = (() => {
        try { return window.conversationStore && window.conversationStore.curConversationId; } catch (e) { return null; }
      })();
      if (curConv && String(curConv) === String(convId)) {
        await sleep(800);
        const domMsgs = D.readActiveMessagesFromDom();
        for (const m of domMsgs) {
          msgs.push(Object.assign({
            fromDom: true, convId,
            serverId: '', createdAtUs: '0', order: '0', isSelf: !!m.isSelf,
            isRecalled: false, visible: 1, ts: 0, ref: null, shareUrl: null,
            shareTitle: '', itemId: null, shareKind: null, duration: null,
            inlinePic: null, senderUid: '', senderSecUid: '',
          }, m));
        }
      }
    }
    return { messages: msgs };
  }

  // 指令路由：background → bridge(隔离世界) → postMessage → 本页(MAIN world)
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (!d || d[BRIDGE] !== 'e2p' || !d.payload) return;
    const msg = d.payload;
    const resp = (v) => {
      try { window.postMessage({ [BRIDGE]: 'p2e-r', id: d.id, payload: v || {} }, '*'); } catch (err) {}
    };
    if (!msg || !msg.type) return;
    const t = msg.type;
    if (t === PROTO.PING) {
      resp({ type: PROTO.PONG, ready: state.ready, isChat: state.isChat, loggedIn: state.loggedIn });
      return;
    }
    if (t === PROTO.GET_SESSIONS) {
      getConversations().then((convs) => {
        resp({
          sessions: convs.map((c) => ({
            convId: c.convId, nickname: c.nickname, avatarUrl: c.avatarUrl || '',
            lastMsg: c.lastMsg || '', lastCreatedAtUs: c.lastCreatedAtUs || '',
          })),
          me: state.me,
        });
      });
      return;
    }
    if (t === PROTO.GET_MESSAGES) {
      handleGetMessages(msg.convId, msg.nickname, msg.limit).then(resp);
      return;
    }
    if (t === PROTO.POPUP_PREFETCH) {
      prefetchAll().then(() => resp({ ok: true }));
      return;
    }
    if (t === PROTO.ACTIVATE_CONV) {
      D.activateConversation(msg.nickname).then((ok) => resp({ ok }));
      return;
    }
    if (t === PROTO.SEND) {
      D.activateAndSend({
        convId: msg.convId,
        nickname: msg.nickname,
        text: msg.text,
        refMsg: msg.refMsg || null,
      }).then(resp);
      return;
    }
    if (t === PROTO.GET_USERS) {
      P.fetchUsers(msg.secUids || []).then((users) => resp({ users }));
      return;
    }
  });

  // ── 启动 ──────────────────────────────────────────────────────
  installInterceptor();
  detectLogin();

  // 页面是 chat 页才轮询（其他 douyin 页面仅拦截）
  const isChatPage = D.isChatPage() || location.pathname.indexOf('/chat') >= 0;
  if (isChatPage) {
    state.ready = true;
    poll();
    setInterval(poll, POLL_INTERVAL);
  } else {
    // 非 chat 页面：等 hash/路由变化进入 chat（SPA）
    let lastHref = location.href;
    const watch = setInterval(() => {
      if (location.href !== lastHref) {
        lastHref = location.href;
        if (location.pathname.indexOf('/chat') >= 0 && !state.ready) {
          state.ready = true;
          poll();
          setInterval(poll, POLL_INTERVAL);
          clearInterval(watch);
        }
      }
    }, 1500);
  }
  post({ type: PROTO.READY, version: globalThis.DYIM_VERSION });
})();
