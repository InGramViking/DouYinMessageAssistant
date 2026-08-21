/**
 * 抖音 chat 页面 DOM 层：会话列表读取（页面 store 优先、DOM 回退）、
 * 会话激活、文本输入、发送（回车）、引用回复操作。
 * 选择器来自 douyin-chat-export（已验证）；交互部分基于 React 事件监听特性
 * （pointerdown/mousedown），JS .click() 无法触发，必须派发真实事件序列。
 * 挂载到 globalThis.DYIM_DOM。
 */
(function () {
  'use strict';

  // ── 选择器（来自 douyin-chat-export，页面改版时需更新） ────────
  const SEL_CONV_LIST = 'div[class*="conversationConversationListwrapper"]';
  const SEL_CONV_ITEM = 'div[class*="conversationConversationItemwrapper"]';
  const SEL_CONV_TITLE = 'div[class*="conversationConversationItemtitle"]';
  const SEL_CONV_TIME = 'div[class*="ConversationItemTagNextToTitletimeStr"]';
  const SEL_CONV_PREVIEW = 'pre[class*="ConversationItemHinttextBox"]';
  const SEL_MSG_BOX = 'div[class*="messageMessageBoxmessageBox"]';
  const SEL_MSG_IS_SELF = 'messageMessageBoxisFromMe';
  const SEL_MSG_TEXT = 'span[class*="TextMessageTextpureText"]';
  const SEL_MSG_EMOJI = 'img[class*="MessageItemEmojiimage"]';
  const SEL_MSG_AVATAR = 'img[class*="avatar"]';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 轮询等待选择器出现 */
  async function waitFor(selector, timeout, root) {
    const deadline = Date.now() + (timeout || 8000);
    for (;;) {
      const el = (root || document).querySelector(selector);
      if (el) return el;
      if (Date.now() > deadline) return null;
      await sleep(200);
    }
  }

  // ── 事件派发工具（React 需要真实事件序列） ─────────────────────
  function fire(el, type, Ctor, props) {
    el.dispatchEvent(new Ctor(type, Object.assign({
      bubbles: true, cancelable: true, composed: true,
    }, props || {})));
  }
  function clickReal(el) {
    if (!el) return;
    fire(el, 'pointerdown', PointerEvent, { pointerType: 'mouse', button: 0 });
    fire(el, 'mousedown', MouseEvent, { button: 0 });
    fire(el, 'mouseup', MouseEvent, { button: 0 });
    fire(el, 'click', MouseEvent, { button: 0 });
  }
  function hover(el) {
    fire(el, 'mouseover', MouseEvent, {});
    fire(el, 'mouseenter', MouseEvent, {});
    fire(el, 'mousemove', MouseEvent, {});
  }

  /** 设置 React 受控组件（textarea/input）的值并触发 input 事件 */
  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : el instanceof HTMLInputElement ? HTMLInputElement.prototype : null;
    if (proto) {
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, value);
      fire(el, 'input', Event, {});
      fire(el, 'change', Event, {});
    } else {
      el.textContent = value;
      fire(el, 'input', Event, {});
    }
  }

  // ── 页面 store 探测（MAIN world 可访问 window.conversationStore 等） ──
  function walk(obj, depth, seen, out) {
    if (!obj || depth < 0 || seen.has(obj)) return;
    seen.add(obj);
    try {
      const keys = Object.keys(obj);
      for (const k of keys) {
        const v = obj[k];
        if (!v || typeof v !== 'object') continue;
        // MobX observable map：.data_ 是原生 Map
        const inner = (v.data_ instanceof Map) ? v.data_ : (v instanceof Map ? v : null);
        const arr = Array.isArray(v) ? v : (inner && Array.isArray(inner) ? inner : null);
        if (inner instanceof Map && inner.size > 0) {
          const sample = [...inner.values()][0];
          if (sample && (sample.conversation_id || sample.conv_id || sample.nickname)) {
            out.maps.push(inner);
          }
        }
        if (arr && arr.length > 0 && arr[0] && (arr[0].conversation_id || arr[0].conv_id || arr[0].nickname)) {
          out.arrays.push(arr);
        }
        walk(v, depth - 1, seen, out);
      }
    } catch (e) {}
  }

  /** 从页面 store 探测会话列表：返回 [{convId, nickname, avatarUrl, lastMsg, lastTs, unread}] 或 null */
  function probeConversationStore() {
    // 目标结构（2026-08 页面改版后）：
    //   conversationStore.conversationMap.data_              Map(convId -> MobX box { value_: 会话对象 })
    //   conversationStore.strangerConversationMap.data_      同上（陌生人会话）
    //   conversationStore.participantMapWithConversationId.data_  Map(convId -> ObservableMap(userId -> 参与者))
    //   userInfoStore.usersInfoMap.data_                     Map(userId -> 用户信息)
    //   会话对象：{ myLastVisibleMessage, lastVisibleMessage, sortOrder(ms), unreadCount }
    try {
      const cs = window.conversationStore;
      if (!cs || !cs.conversationMap || !(cs.conversationMap.data_ instanceof Map)) return null;
      const pMap = cs.participantMapWithConversationId && cs.participantMapWithConversationId.data_;
      const usersMap = window.userInfoStore && window.userInfoStore.usersInfoMap && window.userInfoStore.usersInfoMap.data_;
      const me = window.userInfoStore && window.userInfoStore.curLoginUserInfo;
      const meUid = me && me.uid ? String(me.uid) : null;

      const pick = (o, f) => {
        try { if (o && o[f] !== undefined) return o[f]; } catch (e) {}
        try { if (o && o.value_ && o.value_[f] !== undefined) return o.value_[f]; } catch (e) {}
        return undefined;
      };

      const raw = [];
      for (const m of [cs.conversationMap.data_, cs.strangerConversationMap && cs.strangerConversationMap.data_]) {
        if (m instanceof Map) for (const [k, v] of m) raw.push([k, v]);
      }

      const items = [];
      for (const [convId, boxed] of raw) {
        const c = boxed && boxed.value_ !== undefined ? boxed.value_ : boxed;
        if (!c || typeof c !== 'object') continue;

        // 成员 → 昵称/头像（排除自己）；参与者双重 MobX 包装：entry → box → ObservableMap → data_
        const pm = pMap instanceof Map ? pMap.get(convId) : null;
        const pmap = pm instanceof Map ? pm
          : (pm && pm.value_ && pm.value_.data_ instanceof Map ? pm.value_.data_
            : (pm && pm.data_ instanceof Map ? pm.data_ : null));
        const others = (pmap ? [...pmap.values()] : [])
          .filter((p) => !meUid || String(pick(p, 'userId')) !== meUid);
        const names = [];
        const avatars = [];
        for (const p of others) {
          let u = pick(p, 'nickname') !== undefined ? p : null;
          const uid = pick(p, 'userId');
          if (!u && usersMap instanceof Map && uid !== undefined) u = usersMap.get(uid) || usersMap.get(String(uid));
          const nickname = pick(u, 'nickname') || pick(p, 'alias') || String(uid || '');
          if (nickname) names.push(nickname);
          const av = pick(u, 'avatar_thumb') || pick(p, 'avatar_thumb');
          if (av && av.url_list && av.url_list[0]) avatars.push(av.url_list[0]);
        }
        const nickname = names.join(', ').slice(0, 60);
        if (!convId && !nickname) continue;

        // 最后一条消息预览（content 可能是 JSON 字符串）
        const last = pick(c, 'lastVisibleMessage') || pick(c, 'myLastMessage') || pick(c, 'myLastVisibleMessage') || {};
        let lastText = '';
        if (last && last.parsedContent) {
          const pc = last.parsedContent;
          lastText = String(pc.content_name || pc.display_name || pc.content_title || pc.content || pc.text || '');
        }
        if (!lastText && last && last.content) {
          if (typeof last.content === 'string') {
            try {
              const pc = JSON.parse(last.content);
              lastText = String(pc.content_name || pc.display_name || pc.content_title || pc.content || pc.text || '') || last.content.slice(0, 200);
            } catch (e) { lastText = last.content.slice(0, 200); }
          } else {
            lastText = String(last.content);
          }
        }

        const sortOrder = pick(c, 'sortOrder');
        const shortId = pick(c, 'shortId');
        items.push({
          convId: String(convId),
          nickname,
          avatarUrl: avatars[0] || '',
          lastMsg: lastText.slice(0, 200),
          lastTs: sortOrder ? String(sortOrder * 1000) : '', // ms → µs（与消息 createdAtUs 同单位）
          unread: Number(pick(c, 'unreadCount')) || 0,
          shortId: shortId ? String(shortId) : '',
        });
      }
      if (items.length) return items;
    } catch (e) {}
    // 兜底：通用 store 遍历（旧页面结构）
    const out = { maps: [], arrays: [] };
    walk(window, 4, new Set(), out);
    let items = [];
    for (const m of out.maps) {
      for (const v of m.values()) {
        if (v && (v.conversation_id || v.conv_id || v.nickname)) items.push(v);
      }
      if (items.length) break;
    }
    if (!items.length) {
      for (const a of out.arrays) {
        if (a.length) { items = a; break; }
      }
    }
    if (!items.length) return null;
    return items
      .map((c) => {
        const convId = String(c.conversation_id || c.conv_id || '');
        const nickname = String(c.nickname || '');
        if (!convId && !nickname) return null;
        let avatarUrl = '';
        if (c.avatar_thumb && c.avatar_thumb.url_list && c.avatar_thumb.url_list[0]) {
          avatarUrl = c.avatar_thumb.url_list[0];
        } else if (c.avatarUrl) avatarUrl = c.avatarUrl;
        else if (c.avatar_url) avatarUrl = c.avatar_url;
        const last = c.last_message || c.last_msg || c.lastMessage || c.last_msg_summary || {};
        return {
          convId,
          nickname,
          avatarUrl,
          lastMsg: String(last.content || last.text || last.msg || '') || '',
          lastTs: String(last.created_at_us || last.server_id || last.ts || '') || '',
        };
      })
      .filter(Boolean);
  }

  /** 当前登录用户（从 userInfoStore 探测） */
  function probeLoginUser() {
    try {
      const uis = window.userInfoStore;
      if (uis && uis.curLoginUserInfo) {
        const me = uis.curLoginUserInfo;
        return { uid: String(me.uid || ''), nickname: me.nickname || '', avatarUrl: me.avatarUrl || me.avatar300Url || '' };
      }
      // usersInfoMap 里找唯一非会话用户？不可靠，返回空让上层用 API
    } catch (e) {}
    return null;
  }

  // ── DOM 读取（回退方案） ───────────────────────────────────────
  /** 从会话列表 DOM 抓取 [{nickname, timeLabel, preview, avatarUrl}] */
  function readConvItemsFromDom() {
    const items = document.querySelectorAll(SEL_CONV_ITEM);
    const out = [];
    for (const el of items) {
      const titleEl = el.querySelector(SEL_CONV_TITLE);
      const timeEl = el.querySelector(SEL_CONV_TIME);
      const previewEl = el.querySelector(SEL_CONV_PREVIEW);
      if (!titleEl) continue;
      let nickname = '';
      const innerTitle = titleEl.querySelector(SEL_CONV_TITLE);
      if (innerTitle && innerTitle !== titleEl) {
        nickname = innerTitle.textContent.trim();
      } else {
        nickname = titleEl.textContent.trim();
      }
      if (!nickname) continue;
      const img = el.querySelector(SEL_MSG_AVATAR) || el.querySelector('img');
      out.push({
        nickname,
        timeLabel: timeEl ? timeEl.textContent.trim() : '',
        preview: previewEl ? previewEl.textContent.trim() : '',
        avatarUrl: img && img.src ? img.src : '',
      });
    }
    return out;
  }

  /** 读取当前激活会话的消息气泡：[{isSelf, text, mediaUrl, kind}] */
  function readActiveMessagesFromDom() {
    const boxes = document.querySelectorAll(SEL_MSG_BOX);
    const out = [];
    for (const box of boxes) {
      const isSelf = box.className.indexOf(SEL_MSG_IS_SELF) >= 0;
      const textEl = box.querySelector(SEL_MSG_TEXT);
      const emojiImg = box.querySelector(SEL_MSG_EMOJI);
      let text = textEl ? textEl.textContent.trim() : '';
      let mediaUrl = null;
      let kind = 'text';
      if (emojiImg) { kind = 'emoji'; mediaUrl = emojiImg.src; }
      if (!text && !mediaUrl) {
        const img = box.querySelector('img');
        if (img) { kind = 'image'; mediaUrl = img.src; }
      }
      if (!text && box.querySelector('[class*="ShareAweme"]')) {
        kind = 'share';
        text = box.textContent.trim().slice(0, 100);
      }
      out.push({ isSelf, text, mediaUrl, kind, fromDom: true });
    }
    return out;
  }

  /** 判断当前页面是否处于 chat 界面（有会话列表） */
  function isChatPage() {
    return !!document.querySelector(SEL_CONV_LIST) || !!document.querySelector(SEL_CONV_ITEM);
  }

  /** 从页面 store 直接读某会话的 short_id（无需激活会话，避免切换网页当前会话） */
  function probeShortId(convId) {
    try {
      const cs = window.conversationStore;
      if (!cs || !cs.conversationMap || !(cs.conversationMap.data_ instanceof Map)) return '';
      for (const m of [cs.conversationMap.data_, cs.strangerConversationMap && cs.strangerConversationMap.data_]) {
        if (!(m instanceof Map)) continue;
        const boxed = m.get(convId);
        if (!boxed) continue;
        const c = boxed.value_ !== undefined ? boxed.value_ : boxed;
        if (!c) continue;
        try { if (c.shortId !== undefined) return String(c.shortId); } catch (e) {}
        try { if (c.value_ && c.value_.shortId !== undefined) return String(c.value_.shortId); } catch (e) {}
      }
    } catch (e) {}
    return '';
  }

  // ── 交互 ───────────────────────────────────────────────────────
  /** 确保会话列表已加载（页面刷新后 SDK 异步渲染） */
  async function ensureConvListLoaded(timeout) {
    return !!(await waitFor(SEL_CONV_ITEM, timeout || 10000));
  }

  /** 从会话 DOM 项的 React fiber 提取 convId（页面显示名与 store 拼接名可能不一致，按 id 匹配最可靠） */
  function getConvIdFromDomItem(el) {
    try {
      const fk = Object.keys(el).find((k) => k.startsWith('__reactFiber') || k.startsWith('__reactInternalInstance'));
      if (!fk) return '';
      let fiber = el[fk];
      for (let i = 0; i < 10 && fiber; i++) {
        const props = fiber.memoizedProps;
        if (props && props.conversation) {
          const c = props.conversation;
          try { if (c.id) return String(c.id); } catch (e) {}
          try { if (c.value_ && c.value_.id) return String(c.value_.id); } catch (e) {}
          try { if (c.conversation_id) return String(c.conversation_id); } catch (e) {}
        }
        fiber = fiber.return;
      }
    } catch (e) {}
    return '';
  }

  /** 按 convId 激活会话（虚拟列表：滚动让目标项渲染后匹配点击），返回是否成功 */
  async function activateConversationByConvId(convId) {
    const listSel = () => document.querySelector(SEL_CONV_LIST);
    const tryMatch = () => {
      const items = document.querySelectorAll(SEL_CONV_ITEM);
      for (const el of items) {
        if (getConvIdFromDomItem(el) === String(convId)) {
          clickReal(el);
          return true;
        }
      }
      return false;
    };
    if (tryMatch()) { await sleep(600); return true; }
    // 虚拟列表只渲染可视区：从顶部向下逐段滚动匹配
    const sc = listSel();
    if (sc) sc.scrollTop = 0;
    await sleep(800);
    if (tryMatch()) { await sleep(600); return true; }
    for (let attempt = 0; attempt < 10; attempt++) {
      const s = listSel();
      if (s) s.scrollTop += 500;
      await sleep(500);
      if (tryMatch()) { await sleep(600); return true; }
    }
    // 兜底：滚回顶部再试一轮（懒加载可能刚完成）
    const s2 = listSel();
    if (s2) { s2.scrollTop = 0; await sleep(800); }
    if (tryMatch()) { await sleep(600); return true; }
    return false;
  }

  /** 按昵称激活会话（真实事件序列），返回是否成功 */
  async function activateConversation(nickname) {
    const norm = (s) => String(s || '').replace(/[\s ]+/g, ' ').trim();
    const target = norm(nickname);
    const list = document.querySelector(SEL_CONV_LIST);
    const scrollable = () => {
      const l = document.querySelector(SEL_CONV_LIST);
      return l ? (l.querySelector('[style*="overflow"]') || l) : null;
    };
    // 先滚回列表顶部：页面为虚拟滚动，只渲染可视区附近，
    // 目标会话（按最近活跃排序）可能在可视区上方的未渲染区域
    const sc0 = scrollable();
    if (sc0) { sc0.scrollTop = 0; await sleep(800); }
    const tryMatch = () => {
      const items = document.querySelectorAll(SEL_CONV_ITEM);
      for (const el of items) {
        const titleEl = el.querySelector(SEL_CONV_TITLE);
        if (!titleEl) continue;
        const full = norm(titleEl.textContent);
        if (full === target || full.includes(target) || target.includes(full)) {
          clickReal(el);
          return true;
        }
      }
      return false;
    };
    // 顶部 → 向下逐段滚动匹配（覆盖虚拟列表懒渲染）
    for (let attempt = 0; attempt < 8; attempt++) {
      if (tryMatch()) { await sleep(600); return true; }
      const sc = scrollable();
      if (sc) sc.scrollTop += 500;
      await sleep(500);
    }
    // 兜底：再滚回顶部试一轮（懒加载可能刚渲染完顶部项）
    const sc1 = scrollable();
    if (sc1) { sc1.scrollTop = 0; await sleep(800); }
    if (tryMatch()) { await sleep(600); return true; }
    return false;
  }

  /** 找到当前会话的消息输入框（textarea 或 contenteditable） */
  function findInput() {
    const candidates = [
      ...document.querySelectorAll('textarea'),
      ...document.querySelectorAll('div[contenteditable="true"]'),
      ...document.querySelectorAll('[class*="messageInput"] textarea, [class*="messageInput"][contenteditable="true"], textarea[class*="input"]'),
    ];
    // 优先 chat 区域可见的
    for (const el of candidates) {
      if (el.offsetParent !== null && !el.disabled) return el;
    }
    return candidates[0] || null;
  }

  /** 回车发送 */
  function pressEnter(el) {
    fire(el, 'keydown', KeyboardEvent, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, shiftKey: false });
    fire(el, 'keyup', KeyboardEvent, { key: 'Enter', code: 'Enter', keyCode: 13, which: 13 });
  }

  /** 找发送按钮（兜底，优先回车） */
  function findSendButton() {
    const btns = [...document.querySelectorAll('button, [role="button"]')].filter((b) => {
      const t = (b.getAttribute('aria-label') || b.title || b.textContent || '');
      return /发送|send/i.test(t) && b.offsetParent !== null;
    });
    return btns[btns.length - 1] || null;
  }

  /**
   * 找到要引用的消息气泡并点击其"引用"按钮。
   * 步骤：hover 目标气泡 → 操作栏出现 → 找引用/回复按钮点击。
   * 目标气泡定位：优先内容匹配（文本消息），失败尝试按 SDK store 顺序匹配。
   * @returns {Promise<boolean>}
   */
  async function clickQuoteOnMessage(refMsg, nickname) {
    // 1. 定位目标气泡
    const boxes = [...document.querySelectorAll(SEL_MSG_BOX)];
    let target = null;
    if (refMsg.text) {
      target = boxes.find((b) => {
        const t = b.querySelector(SEL_MSG_TEXT);
        return t && t.textContent.trim() === refMsg.text.trim();
      }) || boxes.find((b) => {
        const t = b.querySelector(SEL_MSG_TEXT);
        return t && t.textContent.includes(refMsg.text.slice(0, 20));
      });
    }
    if (!target && refMsg.contentJson) {
      // 顺序匹配：content 字符串 → DOM 顺序
      const text = (() => { try { return JSON.parse(refMsg.contentJson).text; } catch (e) { return null; } })();
      if (text) {
        target = boxes.find((b) => {
          const t = b.querySelector(SEL_MSG_TEXT);
          return t && t.textContent.trim() === text.trim();
        });
      }
    }
    if (!target) return false;

    hover(target);
    await sleep(300);

    // 2. 在气泡内/操作栏找引用按钮（中文"引用"/"回复"或英文 class）
    const btn = (() => {
      const aria = [...target.querySelectorAll('[aria-label], [title]')].find((b) => {
        const t = (b.getAttribute('aria-label') || b.title || '');
        return /引用|回复|quote|reply|Quote|Reply/i.test(t);
      });
      if (aria) return aria;
      const cls = [...target.querySelectorAll('[class*="Quote"],[class*="quote"],[class*="Reply"],[class*="reply"],[class*="MessageOperate"],[class*="OperateItem"]')];
      // 过滤：排除"复制"之类纯文本项，取最后一个可点元素
      return cls.filter((b) => b.tagName !== 'SPAN' || b.getAttribute('aria-label') || b.title).pop() || cls.pop() || null;
    })();
    if (!btn) {
      // 3. 兜底：操作栏可能在气泡外层容器（hover 后出现）
      const container = target.closest('[class*="messageMessageBoxwrapper"], [class*="MessageBoxwrapper"]') || target.parentElement;
      const outer = [...container.querySelectorAll('[class*="Quote"],[class*="quote"],[class*="Reply"],[class*="reply"],[class*="Operate"]')]
        .find((b) => b.offsetParent !== null || b.closest('[class*="toolbar"], [class*="ToolBar"], [class*="operate"]'));
      if (outer) { clickReal(outer); return true; }
      return false;
    }
    clickReal(btn);
    await sleep(400);
    return true;
  }

  /**
   * 在页面中激活会话并发送文本（可选引用）。
   * @param {object} opts { nickname, text, refMsg? }
   * @returns {Promise<{ok:boolean, error?:string}>}
   */
  async function activateAndSend(opts) {
    const { nickname, text, refMsg, convId } = opts;
    if (!(await ensureConvListLoaded(10000))) {
      return { ok: false, error: '会话列表未加载（可能未登录或页面异常）' };
    }
    // 激活目标会话，优先级：页面已激活 → 按 convId 匹配 DOM（fiber）→ 按昵称匹配兜底
    let activated = false;
    try {
      const cur = window.conversationStore && window.conversationStore.curConversationId;
      activated = !!(convId && cur && String(cur) === String(convId));
    } catch (e) {}
    if (!activated && convId) {
      activated = await activateConversationByConvId(convId);
    }
    if (!activated) {
      activated = await activateConversation(nickname);
    }
    if (!activated) {
      // 区分"会话被折叠/隐藏"与"会话不存在"：store 里有该会话但页面列表不渲染（bizType=2 等）
      let hiddenByPage = false;
      try {
        const probe = probeConversationStore();
        hiddenByPage = !!convId && !!(probe || []).some((c) => String(c.convId) === String(convId));
      } catch (e) {}
      return {
        ok: false,
        error: hiddenByPage
          ? '该会话在抖音网页版列表中不可见（可能被折叠或隐藏），无法在扩展内回复；请用抖音 App 回复'
          : '未在会话列表中找到「' + nickname + '」',
      };
    }
    await sleep(500);

    if (refMsg && refMsg.serverId) {
      const quoted = await clickQuoteOnMessage(refMsg, nickname);
      if (!quoted) {
        return { ok: false, error: '未找到引用消息（消息可能已被删除，或页面结构变化）' };
      }
    }

    const input = findInput();
    if (!input) {
      return { ok: false, error: '未找到输入框' };
    }
    input.focus();
    setNativeValue(input, text);
    await sleep(150);
    pressEnter(input);
    await sleep(600);

    // 发送成功标志：输入框被清空
    const empty = (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement)
      ? input.value.trim() === ''
      : input.textContent.trim() === '';
    return empty ? { ok: true } : { ok: true, warning: '输入框未清空，可能未发送成功' };
  }

  globalThis.DYIM_DOM = {
    probeConversationStore,
    probeLoginUser,
    probeShortId,
    getConvIdFromDomItem,
    activateConversationByConvId,
    readConvItemsFromDom,
    readActiveMessagesFromDom,
    isChatPage,
    ensureConvListLoaded,
    activateConversation,
    activateAndSend,
    findInput,
    waitFor,
    selectors: { SEL_CONV_ITEM, SEL_CONV_TITLE, SEL_CONV_LIST, SEL_MSG_BOX, SEL_MSG_TEXT },
  };
})();
