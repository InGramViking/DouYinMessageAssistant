/**
 * popup 逻辑：会话列表 → 会话详情（消息渲染、发送、视频跳转）。
 */
(function () {
  'use strict';

  const PROTO = globalThis.DYIM;

  const $ = (id) => document.getElementById(id);
  const els = {
    viewList: $('view-list'),
    viewDetail: $('view-detail'),
    convList: $('conv-list'),
    listStatus: $('list-status'),
    listEmpty: $('list-empty'),
    btnRefresh: $('btn-refresh'),
    btnMarkAllRead: $('btn-mark-all-read'),
    btnBack: $('btn-back'),
    detailTitle: $('detail-title'),
    detailBadge: $('detail-badge'),
    detailRefresh: $('btn-detail-refresh'),
    msgList: $('msg-list'),
    detailStatus: $('detail-status'),
    input: $('composer-input'),
    btnSend: $('btn-send'),
    sendStatus: $('send-status'),
  };

  const state = {
    sessions: [],
    conv: null,      // 当前会话 { convId, nickname, avatarUrl }
    messages: [],
    sending: false,
  };

  function bg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (r) => {
          if (chrome.runtime.lastError) resolve({ ok: false, error: chrome.runtime.lastError.message });
          else resolve(r || {});
        });
      } catch (e) {
        resolve({ ok: false, error: e.message });
      }
    });
  }

  // ── 工具 ──────────────────────────────────────────────────────
  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts * 1000);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return hm;
    return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function avatarEl(conv, size) {
    const img = el('img', 'conv-avatar');
    if (conv.avatarUrl) {
      img.src = conv.avatarUrl;
      img.onerror = () => { img.replaceWith(avatarPlaceholder(conv.nickname)); };
    } else {
      return avatarPlaceholder(conv.nickname);
    }
    return img;
  }
  function avatarPlaceholder(nickname) {
    const d = el('div', 'conv-avatar placeholder');
    d.textContent = (nickname || '?').charAt(0).toUpperCase();
    return d;
  }

  function showStatus(el, text, color) {
    if (!text) { el.hidden = true; return; }
    el.textContent = text;
    el.style.color = color || '';
    el.hidden = false;
  }

  // ── 视图切换 ──────────────────────────────────────────────────
  function showList() {
    els.viewDetail.hidden = true;
    els.viewList.hidden = false;
    els.detailBadge.hidden = true;
  }
  function showDetail(conv) {
    state.conv = conv;
    state.messages = [];
    els.detailTitle.textContent = conv.nickname || '会话';
    els.msgList.innerHTML = '';
    els.viewList.hidden = true;
    els.viewDetail.hidden = false;
    els.detailBadge.hidden = false; // 「会话中」徽章
    // 先用本地缓存立即渲染（页面未就绪也能秒进对话），再异步拉取最新
    renderCachedMessages(conv);
    loadMessages(conv);
  }

  /** 用 chrome.storage.session 里的缓存消息立即渲染，不等页面 */
  async function renderCachedMessages(conv) {
    try {
      const r = await chrome.storage.session.get('msgsByConv');
      const cached = (r.msgsByConv || {})[conv.convId] || [];
      if (cached.length) {
        state.messages = cached;
        renderMessages();
      }
    } catch (e) {
    }
  }

  // ── 会话列表 ──────────────────────────────────────────────────
  async function loadSessions(showSpinner) {
    // 1) 本地缓存秒显（local 持久快照 → session 会话缓存），不等后台
    try {
      const l = await chrome.storage.local.get('dyimSessionsSnapshot');
      const cached = Object.values(l.dyimSessionsSnapshot || {});
      if (cached.length) {
        state.sessions = cached;
        const total = cached.reduce((s, v) => s + (v.unread || 0), 0);
        renderSessions(cached, total, true);
        showStatus(els.listStatus, '', '');
      }
    } catch (e) {}
    try {
      const c = await chrome.storage.session.get('sessions');
      const cached = Object.values(c.sessions || {});
      if (cached.length && cached.length !== state.sessions.length) {
        state.sessions = cached;
        const total = cached.reduce((s, v) => s + (v.unread || 0), 0);
        renderSessions(cached, total, true);
      }
    } catch (e) {}
    // 2) 后台刷新最新列表
    if (!state.sessions.length) showStatus(els.listStatus, showSpinner ? '加载中…' : '', '');
    const r = await bg({ type: PROTO.POPUP_GET_STATE });
    if (!r || !r.sessions) {
      if (!state.sessions.length) showStatus(els.listStatus, '无法获取会话（后台未就绪）');
      return;
    }
    state.sessions = r.sessions;
    renderSessions(r.sessions, r.unreadTotal || 0, !!r.chatTabOpen);
    // 后台预取所有会话消息：点击会话时缓存秒开，无需等待网络
    try { bg({ type: PROTO.POPUP_PREFETCH }); } catch (e) {}
  }

  function renderSessions(sessions, unreadTotal, chatTabOpen) {
    els.convList.innerHTML = '';
    if (!sessions.length) {
      els.listEmpty.hidden = false;
      els.listStatus.hidden = true;
      return;
    }
    els.listEmpty.hidden = true;
    for (const s of sessions) {
      const li = el('li', 'conv-item');
      li.appendChild(avatarEl(s, 40));

      const main = el('div', 'conv-main');
      const row = el('div', 'conv-row');
      row.appendChild(el('span', 'conv-name', s.nickname || '未知用户'));
      row.appendChild(el('span', 'conv-time', fmtTime(lastTsSeconds(s))));
      main.appendChild(row);
      main.appendChild(el('div', 'conv-preview', previewText(s)));
      li.appendChild(main);

      if (s.unread > 0) li.appendChild(el('span', 'conv-badge', s.unread > 99 ? '99+' : String(s.unread)));
      li.addEventListener('click', () => showDetail(s));
      els.convList.appendChild(li);
    }
    if (!chatTabOpen) {
      showStatus(els.listStatus, '提示：未检测到抖音聊天页面，点击会话将自动打开');
    }
  }

  function lastTsSeconds(s) {
    const us = s.maxCreatedAtUs || s.lastCreatedAtUs || '0';
    try { return Math.floor(Number(BigInt(us) / 1000000n)); } catch (e) { return 0; }
  }
  function previewText(s) {
    if (s.lastMsg) return s.lastMsg;
    return '暂无消息';
  }

  // ── 消息 ──────────────────────────────────────────────────────
  async function loadMessages(conv) {
    // 有缓存（已秒显）时静默刷新，不显示"加载中"；无缓存才提示
    if (!state.messages.length) showStatus(els.detailStatus, '加载消息中…');
    let r;
    try {
      r = await bg({ type: PROTO.POPUP_OPEN_CONV, convId: conv.convId, nickname: conv.nickname });
    } catch (e) {
      r = { error: e.message };
    }
    if (!r || r.error) {
      const err = (r && r.error) || '未知错误';
      // 有缓存时保留缓存视图，仅提示；无缓存则明确引导
      if (state.messages.length) {
        showStatus(els.detailStatus, '页面未就绪，当前为本地缓存，可点 ⟳ 重试');
      } else {
        showStatus(els.detailStatus, err.indexOf('未就绪') >= 0
          ? '抖音页正在后台加载：稍候会自动刷新；若需登录/验证码，请切到抖音标签页处理后点 ⟳ 重试'
          : '加载失败：' + err);
      }
      return;
    }
    showStatus(els.detailStatus, '');
    state.messages = r.messages || [];
    renderMessages();
  }

  function renderMessages() {
    els.msgList.innerHTML = '';
    if (!state.messages.length) {
      els.msgList.appendChild(el('div', 'empty', '暂无消息'));
      return;
    }
    for (const m of state.messages) els.msgList.appendChild(messageEl(m));
    els.msgList.scrollTop = els.msgList.scrollHeight;
  }

  function refSummary(m) {
    if (!m.ref) return '';
    const c = m.ref.content || (m.ref.refmsgContent ? (() => { try { return JSON.parse(m.ref.refmsgContent).text || ''; } catch (e) { return ''; } })() : '');
    return c || '[消息]';
  }

  function messageEl(m) {
    const row = el('div', 'msg-row ' + (m.isRecalled ? 'other' : m.isSelf ? 'self' : 'other'));
    if (m.kind === 'system') row.className = 'msg-row system';

    const bubble = el('div', 'msg-bubble');

    // 引用块
    if (m.ref && m.ref.serverId) {
      const q = el('div', 'msg-quote');
      q.appendChild(el('span', 'q-name', m.ref.nickname || ''));
      q.appendChild(document.createTextNode(refSummary(m)));
      bubble.appendChild(q);
    }

    if (m.isRecalled) {
      bubble.appendChild(el('span', 'msg-recalled', '[消息已撤回]'));
    } else if (m.kind === 'text') {
      bubble.appendChild(document.createTextNode(m.text));
    } else if (m.kind === 'emoji') {
      const img = el('img', 'msg-emoji');
      img.src = m.mediaUrl || '';
      bubble.appendChild(img);
    } else if (m.kind === 'image') {
      const img = el('img', 'msg-media');
      img.src = m.inlinePic ? 'data:image/webp;base64,' + m.inlinePic : (m.mediaUrl || '');
      img.onerror = () => { img.replaceWith(document.createTextNode('[图片]')); };
      bubble.appendChild(img);
    } else if (m.kind === 'share' && m.shareUrl) {
      bubble.appendChild(shareCardEl(m));
    } else if (m.kind === 'voice') {
      const v = el('div', 'msg-voice');
      v.appendChild(el('span', 'mic', '🎤'));
      v.appendChild(document.createTextNode('语音 ' + Math.round((m.duration || 0) / 1000) + '″'));
      bubble.appendChild(v);
    } else if (m.kind === 'video') {
      bubble.appendChild(document.createTextNode(m.text || '[视频]'));
    } else if (m.kind === 'system') {
      bubble.appendChild(document.createTextNode(m.text || '[系统消息]'));
    } else {
      bubble.appendChild(document.createTextNode(m.text || '[消息]'));
    }

    row.appendChild(bubble);
    row.appendChild(el('div', 'msg-time', fmtTime(m.ts)));
    return row;
  }

  function shareCardEl(m) {
    const tagMap = { video: '视频', note: '图文', live: '直播', product: '商品', other: '分享' };
    const card = el('div', 'share-card');
    if (m.mediaUrl) {
      const img = el('img');
      img.src = m.mediaUrl;
      img.onerror = () => img.remove();
      card.appendChild(img);
    }
    const main = el('div', 'share-main');
    main.appendChild(el('span', 'share-tag', tagMap[m.shareKind] || '分享'));
    main.appendChild(el('div', 'share-title', m.shareTitle || m.text || '分享内容'));
    main.appendChild(el('div', 'share-open', '点击查看 →'));
    card.appendChild(main);
    card.addEventListener('click', () => {
      bg({ type: PROTO.OPEN_TAB, url: m.shareUrl });
    });
    return card;
  }

  // ── 发送 ──────────────────────────────────────────────────────
  async function send() {
    const text = els.input.value.trim();
    if (!text || state.sending || !state.conv) return;
    state.sending = true;
    els.btnSend.disabled = true;
    showStatus(els.sendStatus, '发送中…');
    const r = await bg({
      type: PROTO.POPUP_SEND,
      convId: state.conv.convId,
      nickname: state.conv.nickname,
      text,
    });
    state.sending = false;
    els.btnSend.disabled = false;
    if (r.ok) {
      showStatus(els.sendStatus, '已发送' + (r.warning ? '（' + r.warning + '）' : ''), '#07c160');
      els.input.value = '';
      setTimeout(() => showStatus(els.sendStatus, ''), 2000);
      // 静默刷新消息列表（不显示加载状态）
      bg({ type: PROTO.POPUP_OPEN_CONV, convId: state.conv.convId, nickname: state.conv.nickname })
        .then((rr) => {
          if (rr && !rr.error) {
            state.messages = rr.messages || [];
            renderMessages();
          }
        });
    } else {
      showStatus(els.sendStatus, '发送失败：' + (r.error || '未知错误'), '#fe2c55');
    }
  }

  // ── 事件绑定（含行为日志） ────────────────────────────────────
  els.btnRefresh.addEventListener('click', () => loadSessions(true));
  els.btnMarkAllRead.addEventListener('click', async () => {
    await bg({ type: PROTO.MARK_ALL_READ });
    loadSessions(false);
  });
  els.btnBack.addEventListener('click', () => { showList(); loadSessions(false); });
  els.detailRefresh.addEventListener('click', () => loadMessages(state.conv));
  els.btnSend.addEventListener('click', send);
  els.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
  // 输入框自动增高
  els.input.addEventListener('input', () => {
    els.input.style.height = 'auto';
    els.input.style.height = Math.min(els.input.scrollHeight, 90) + 'px';
  });

  // ── 启动 ──────────────────────────────────────────────────────
  loadSessions(true);
  // popup 存活期间定时刷新未读
  setInterval(() => { if (!els.viewDetail.hidden) return; loadSessions(false); }, 10000);
})();
