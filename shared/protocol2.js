/**
 * 消息协议定义：content(MAIN world) ↔ background ↔ popup 共用的消息类型常量。
 * 以普通脚本方式引入（content_scripts js 数组 / background importScripts / popup <script>），
 * 不依赖 chrome.* API，挂载到 globalThis.DYIM。
 */
(function () {
  const DYIM = {
    // ── content → background ──────────────────────────────
    READY: 'dyim_ready',            // { version } content script 就绪（页面可服务）
    STATE: 'dyim_state',            // { sessions, me } 会话列表 + 当前登录用户
    NEW_MSGS: 'dyim_new_msgs',      // { convId, messages } 某会话的新消息（轮询/拦截所得）
    SHORT_ID: 'dyim_short_id',      // { convId, shortId } 拦截 SDK 请求偷到 short_id
    LOGIN_LOST: 'dyim_login_lost',  // {} 登录态失效（页面出现登录墙）

    // ── background → content ─────────────────────────────
    PING: 'dyim_ping',                              // {} 探活，回复 { type: PONG }
    PONG: 'dyim_pong',
    GET_SESSIONS: 'dyim_get_sessions',              // {} 请求会话列表
    GET_MESSAGES: 'dyim_get_messages',              // { convId, limit } 拉会话最近消息
    SEND: 'dyim_send',                              // { convId, text, refServerId? } 发送消息
    ACTIVATE_CONV: 'dyim_activate_conv',            // { convId, nickname } 页面内激活会话（为发送做准备）
    GET_USERS: 'dyim_get_users',                    // { secUids: [] } 用户信息补全

    // ── popup → background ───────────────────────────────
    POPUP_GET_STATE: 'dyim_popup_get_state',        // {} 返回 { sessions, unreadTotal, ready }
    POPUP_OPEN_CONV: 'dyim_popup_open_conv',        // { convId } 打开会话：标记已读 + 返回消息
    POPUP_SEND: 'dyim_popup_send',                  // { convId, text, refServerId? }
    POPUP_REFRESH: 'dyim_popup_refresh',            // {} 手动刷新会话列表
    POPUP_PREFETCH: 'dyim_popup_prefetch',          // {} popup 打开后后台预取所有会话消息（点击时秒开）
    OPEN_TAB: 'dyim_open_tab',                      // { url } 新标签页打开（视频/图文跳转）
    MARK_ALL_READ: 'dyim_mark_all_read',            // {} 全部标记已读
  };

  globalThis.DYIM = DYIM;
  globalThis.DYIM_VERSION = '0.1.0';
})();
