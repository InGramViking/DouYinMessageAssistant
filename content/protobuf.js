/**
 * 抖音 IM protobuf 编解码 + imapi 调用（content MAIN world 专用）。
 * 请求/响应协议移植自开源项目 douyin-chat-export（TeamBreakerr）web_scraper.py 的
 * _inject_api_tools，该实现已在生产环境验证可用。挂载到 globalThis.DYIM_API。
 *
 * 端点：
 *   POST https://imapi.douyin.com/v1/message/get_by_conversation  （仅认 sessionid cookie，无需签名）
 *   POST https://www.douyin.com/aweme/v1/web/im/user/info/        （仅认 cookies）
 */
(function () {
  'use strict';

  const GET_BY_CONV = 'https://imapi.douyin.com/v1/message/get_by_conversation';
  const USER_INFO_API = 'https://www.douyin.com/aweme/v1/web/im/user/info/';

  // ── protobuf 编码 ────────────────────────────────────────────
  function encodeVarint(value) {
    const bytes = [];
    let v = typeof value === 'bigint' ? value : BigInt(value);
    do {
      let b = Number(v & 0x7fn);
      v >>= 7n;
      if (v > 0n) b |= 0x80;
      bytes.push(b);
    } while (v > 0n);
    if (bytes.length === 0) bytes.push(0);
    return new Uint8Array(bytes);
  }
  function encodeTag(fn, wt) { return encodeVarint((fn << 3) | wt); }
  function encodeString(fn, s) {
    const e = new TextEncoder().encode(s);
    return concatArrays([encodeTag(fn, 2), encodeVarint(e.length), e]);
  }
  function encodeVarintField(fn, v) { return concatArrays([encodeTag(fn, 0), encodeVarint(v)]); }
  function encodeBytes(fn, d) { return concatArrays([encodeTag(fn, 2), encodeVarint(d.length), d]); }
  function concatArrays(arrs) {
    const t = arrs.reduce((s, a) => s + a.length, 0);
    const r = new Uint8Array(t);
    let o = 0;
    for (const a of arrs) { r.set(a, o); o += a.length; }
    return r;
  }

  // ── protobuf 解码 ────────────────────────────────────────────
  function decodeVarint(buf, pos) {
    let result = 0, shift = 0;
    while (pos < buf.length) {
      const b = buf[pos++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) break;
    }
    return [result, pos];
  }
  function decodeVarintBig(buf, pos) {
    let result = 0n, shift = 0n;
    while (pos < buf.length) {
      const b = buf[pos++];
      result |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    return [result, pos];
  }
  function extractField(buf, targetField) {
    let pos = 0;
    while (pos < buf.length) {
      let tag; [tag, pos] = decodeVarint(buf, pos);
      const fn = tag >> 3, wt = tag & 7;
      if (fn === 0 || fn > 500) break;
      if (wt === 0) { let v; [v, pos] = decodeVarintBig(buf, pos); }
      else if (wt === 2) {
        let len; [len, pos] = decodeVarint(buf, pos);
        if (fn === targetField) return buf.slice(pos, pos + len);
        pos += len;
      } else if (wt === 1) pos += 8;
      else if (wt === 5) pos += 4;
      else break;
    }
    return null;
  }
  /** 通用递归解析（引用消息等嵌套结构用） */
  function parseProto(buf, depth) {
    if (!depth) depth = 0;
    const fields = {};
    let pos = 0;
    while (pos < buf.length) {
      let tag; [tag, pos] = decodeVarint(buf, pos);
      const fn = tag >> 3, wt = tag & 7;
      if (fn === 0 || fn > 200) break;
      if (wt === 0) {
        let v; [v, pos] = decodeVarintBig(buf, pos);
        fields['f' + fn] = v.toString();
      } else if (wt === 2) {
        let len; [len, pos] = decodeVarint(buf, pos);
        if (pos + len > buf.length) break;
        const slice = buf.slice(pos, pos + len);
        let text = null;
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(slice); } catch (e) {}
        if (text !== null && text.length < 5000) {
          fields['f' + fn] = text;
        } else if (depth < 3 && len > 4) {
          try {
            const sub = parseProto(slice, depth + 1);
            if (Object.keys(sub).length > 0) fields['f' + fn] = sub;
          } catch (e) {}
        }
        pos += len;
      } else if (wt === 1) pos += 8;
      else if (wt === 5) pos += 4;
      else break;
    }
    return fields;
  }
  /** 单条消息解析（2026-08 接口改版后的字段布局）：
      field 3=server_id, 4=order/分页游标, 6=type_code, 7=sender_uid,
      8=content_json, 10=created_at_us（真实消息时间）, 14=sender_sec_uid,
      18=引用消息（f1=被引用 server_id, f2=JSON{nickname,refmsg_content,...}）。
      注意：原 schema 的 11=is_recalled / 12=visible 已变更（现为时间戳/计数），
      撤回与可见性字段位置未知，统一按默认值处理（is_recalled=0, visible=1）。 */
  function parseMessage(buf) {
    const r = {};
    let pos = 0;
    while (pos < buf.length) {
      let tag; [tag, pos] = decodeVarint(buf, pos);
      const fn = tag >> 3, wt = tag & 7;
      if (fn === 0 || fn > 500) break;
      if (wt === 0) {
        let v; [v, pos] = decodeVarintBig(buf, pos);
        if (fn === 3) r.server_id = v.toString();
        else if (fn === 4) r.order = v.toString();
        // f10 为毫秒时间戳（与会话 sortOrder 同源），统一转 µs
        else if (fn === 10) r.created_at_us = (v * 1000n).toString();
        else if (fn === 6) r.type_code = Number(v);
        else if (fn === 7) r.sender_uid = v.toString();
      } else if (wt === 2) {
        let len; [len, pos] = decodeVarint(buf, pos);
        const slice = buf.slice(pos, pos + len);
        if (fn === 1) { try { r.conv_id = new TextDecoder().decode(slice); } catch (e) {} }
        else if (fn === 8) { try { r.content_json = new TextDecoder().decode(slice); } catch (e) {} }
        else if (fn === 14) { try { r.sender_sec_uid = new TextDecoder().decode(slice); } catch (e) {} }
        else if (fn === 18) {
          try {
            const refProto = parseProto(slice, 0);
            if (refProto.f1 && refProto.f2) {
              const refJson = JSON.parse(refProto.f2);
              r._ref_msg = {
                server_id: refProto.f1,
                content: refJson.content || '',
                nickname: refJson.nickname || '',
                sec_uid: refJson.refmsg_sec_uid || '',
                refmsg_content: refJson.refmsg_content || '',
              };
            }
          } catch (e) {}
        }
        pos += len;
      } else if (wt === 1) pos += 8;
      else if (wt === 5) pos += 4;
      else break;
    }
    return r;
  }
  /** 响应解析：f6 → f301 → f1=msgs, f2=nextTs, f3=hasMore */
  function parseResponse(data) {
    const f6 = extractField(data, 6);
    if (!f6) return { msgs: [], hasMore: 0, nextTs: null };
    const f301 = extractField(f6, 301);
    if (!f301) return { msgs: [], hasMore: 0, nextTs: null };
    let pos = 0;
    const msgs = [];
    let nextTs = null, hasMore = 0;
    while (pos < f301.length) {
      let tag; [tag, pos] = decodeVarint(f301, pos);
      const fn = tag >> 3, wt = tag & 7;
      if (fn === 0 || fn > 500) break;
      if (wt === 0) {
        let v; [v, pos] = decodeVarintBig(f301, pos);
        if (fn === 2) nextTs = v.toString();
        if (fn === 3) hasMore = Number(v);
      } else if (wt === 2) {
        let len; [len, pos] = decodeVarint(f301, pos);
        if (fn === 1) msgs.push(parseMessage(f301.slice(pos, pos + len)));
        pos += len;
      } else if (wt === 1) pos += 8;
      else if (wt === 5) pos += 4;
      else break;
    }
    return { msgs, nextTs, hasMore };
  }

  /** 构造 get_by_conversation 请求体。cursor 是会话 short_id，timestamp 从最新向旧翻页。 */
  function buildRequest(convId, cursor, timestamp, count) {
    const inner = concatArrays([
      encodeString(1, convId), encodeVarintField(2, 1),
      encodeVarintField(3, cursor), encodeVarintField(4, 1),
      encodeVarintField(5, timestamp), encodeVarintField(6, count || 50),
    ]);
    const queryMsg = encodeBytes(301, inner);
    return concatArrays([
      encodeVarintField(1, 301), encodeVarintField(2, 10027),
      encodeString(3, '0.1.6'), encodeString(4, ''),
      encodeVarintField(5, 3), encodeVarintField(6, 0),
      encodeString(7, 'fef1a80:p/lzg/store'),
      encodeBytes(8, queryMsg), encodeString(9, '0'),
      encodeString(11, 'douyin_pc'), encodeString(14, '360000'),
      encodeVarintField(18, 1), encodeString(21, 'douyin_pc'),
    ]);
  }

  /**
   * 直调 imapi：页面环境用 XHR（withCredentials 自动带 cookie）；
   * background SW 无 XHR，改用 fetch + 手动 Cookie（DYIM_API_COOKIE）。
   */
  function call(convId, cursor, timestamp, count, timeout) {
    const reqBody = buildRequest(convId, cursor, timestamp, count);
    const cookie = globalThis.DYIM_API_COOKIE || '';
    if (typeof XMLHttpRequest !== 'undefined') {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', GET_BY_CONV);
        xhr.setRequestHeader('Content-Type', 'application/x-protobuf');
        xhr.setRequestHeader('Accept', 'application/x-protobuf');
        xhr.responseType = 'arraybuffer';
        if (cookie) xhr.setRequestHeader('Cookie', cookie);
        xhr.withCredentials = !cookie;
        xhr.timeout = timeout || 30000;
        xhr.onload = () => resolve({ status: xhr.status, data: new Uint8Array(xhr.response) });
        xhr.onerror = () => reject(new Error('XHR failed'));
        xhr.ontimeout = () => reject(new Error('XHR timeout'));
        xhr.send(reqBody.buffer);
      });
    }
    // SW 环境：fetch + 手动 Cookie
    return fetch(GET_BY_CONV, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-protobuf',
        'Accept': 'application/x-protobuf',
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: reqBody.buffer,
      credentials: cookie ? 'omit' : 'include',
      signal: AbortSignal.timeout(timeout || 30000),
    }).then(async (resp) => {
      const buf = await resp.arrayBuffer();
      return { status: resp.status, data: new Uint8Array(buf) };
    });
  }

  /**
   * 拉取会话消息（最新在前）。
   * @param {string} convId 会话 ID
   * @param {string} cursor 会话 short_id（群聊=convId 本身；单聊需先拦截 SDK 请求获取）
   * @param {string|bigint} fromTs 起始时间戳（初始 '9999999999999999'）
   * @param {number} pages 最多翻几页（每页 count 条）
   * @param {number} count 每页条数
   * @returns {Promise<{messages: object[], nextTs: string|null, hasMore: boolean, error?: string}>}
   */
  async function fetchMessages(convId, cursor, fromTs, pages, count) {
    let ts = typeof fromTs === 'bigint' ? fromTs.toString() : String(fromTs);
    const all = [];
    let hasMore = 1;
    let consecutiveErrors = 0;
    const maxPages = pages || 3;
    for (let i = 0; i < maxPages && hasMore; i++) {
      try {
        const r = await call(convId, cursor, ts, count || 50);
        if (r.status !== 200) {
          consecutiveErrors++;
          if (consecutiveErrors >= 3) break;
          await new Promise((res) => setTimeout(res, 3000));
          continue;
        }
        consecutiveErrors = 0;
        const p = parseResponse(r.data);
        if (!p.msgs || p.msgs.length === 0) break;
        for (const m of p.msgs) all.push(m);
        hasMore = p.hasMore;
        if (p.nextTs) ts = p.nextTs;
        if (i % 10 === 9) await new Promise((res) => setTimeout(res, 50));
      } catch (e) {
        consecutiveErrors++;
        if (consecutiveErrors >= 3) {
          return { messages: all, nextTs: ts, hasMore: hasMore === 1, error: e.message };
        }
        await new Promise((res) => setTimeout(res, 3000));
      }
    }
    return { messages: all, nextTs: ts, hasMore: hasMore === 1 };
  }

  // ── 消息标准化 ────────────────────────────────────────────────
  const EMOJI_TYPES = [500, 501, 507, 508, 510, 514, 516];
  const IMAGE_TYPES = [2702, 2703, 2704];
  const SHARE_VIDEO_TYPES = [11054, 11055, 11063, 11066, 11067, 11069, 11070];
  const SHARE_OTHER_TYPES = [11029, 10500, 10401, 800, 801, 803];

  function firstUrl(obj) {
    if (!obj || !Array.isArray(obj.url_list)) return null;
    return obj.url_list.find((u) => typeof u === 'string' && u) || null;
  }

  /**
   * 解析 content_json，输出结构化的消息展示数据。
   * @returns {{kind:'text'|'emoji'|'image'|'share'|'voice'|'video'|'system'|'other',
   *            text:string, mediaUrl:string|null, shareUrl:string|null, shareTitle:string,
   *            itemId:string|null, shareKind:'video'|'note'|'live'|'product'|'other'|null,
   *            duration:number|null, inlinePic:string|null}}
   */
  function parseContent(contentJson, raw) {
    let cj = null;
    try { cj = JSON.parse(contentJson || '{}'); } catch (e) { cj = {}; }

    const out = {
      kind: 'other', text: '', mediaUrl: null,
      shareUrl: null, shareTitle: '', itemId: null,
      shareKind: null, duration: null, inlinePic: null,
    };
    const aweType = cj.aweType === undefined ? -1 : Number(cj.aweType);
    const pushDetail = cj.push_detail || cj.display_name || '';

    // 文本
    if ([700, 701, 703, 0].includes(aweType) || (typeof aweType === 'number' && aweType >= 0 && aweType < 100 && cj.text !== undefined)) {
      // aweType=700 且带 related_share_video 时是"引用视频评论"卡片
      if (aweType === 700 && cj.related_share_video && cj.related_share_video.itemId) {
        out.kind = 'share'; out.shareKind = 'video';
        out.text = cj.comment || cj.text || '';
        out.itemId = String(cj.related_share_video.itemId);
        out.mediaUrl = firstUrl(cj.cover_url);
        out.shareUrl = 'https://www.douyin.com/video/' + out.itemId;
        out.shareTitle = cj.content_title || cj.aweme_title || '';
        return out;
      }
      out.kind = 'text';
      out.text = cj.text || '';
      return out;
    }
    // 表情包/贴纸
    if (EMOJI_TYPES.includes(aweType)) {
      out.kind = 'emoji';
      out.text = cj.display_name || '[表情]';
      out.mediaUrl = firstUrl(cj.url);
      return out;
    }
    // 图片
    if (IMAGE_TYPES.includes(aweType)) {
      out.kind = 'image';
      out.text = '[图片]';
      const ru = cj.resource_url || {};
      out.mediaUrl = firstUrl(ru.large_url_list) || firstUrl(ru.medium_url_list) || firstUrl(ru.origin_url_list) || firstUrl(ru.thumb_url_list);
      if (!out.mediaUrl && cj.inline_pic) out.inlinePic = cj.inline_pic;
      return out;
    }
    // 分享视频/直播
    if (SHARE_VIDEO_TYPES.includes(aweType)) {
      out.kind = 'share';
      out.shareKind = aweType === 11063 || aweType === 11066 ? 'live' : 'video';
      out.text = cj.content_title || cj.aweme_title || pushDetail || '[分享视频]';
      out.itemId = String(cj.itemId || cj.shareId || cj.aweme_id || '');
      out.mediaUrl = firstUrl(cj.cover_url);
      // 图文：content_json 带 images / image_list 列表
      const isNote = !!(cj.images && cj.images.length) || !!(cj.image_list && cj.image_list.length);
      if (isNote) out.shareKind = 'note';
      if (out.itemId) {
        out.shareUrl = (out.shareKind === 'note' ? 'https://www.douyin.com/note/' : 'https://www.douyin.com/video/') + out.itemId;
      }
      return out;
    }
    // 商品/评论等分享
    if (SHARE_OTHER_TYPES.includes(aweType) || (aweType === 700 && cj.content_title)) {
      out.kind = 'share';
      out.text = cj.comment || cj.content_title || cj.aweme_title || pushDetail || '[分享]';
      out.mediaUrl = firstUrl(cj.cover_url);
      if (aweType === 11029) {
        out.shareKind = 'product';
        const patch = cj.im_dynamic_patch;
        if (patch && patch.raw_data) {
          let pr = patch.raw_data;
          if (typeof pr === 'string') { try { pr = JSON.parse(pr); } catch (e) {} }
          if (pr && typeof pr === 'object') {
            out.text = (pr.content_top && pr.content_top.content) || out.text;
            if (!out.mediaUrl && pr.top && pr.top.content) out.mediaUrl = pr.top.content;
            const actions = pr.whole_card && pr.whole_card.action_info;
            if (actions && actions[0] && actions[0].params && actions[0].params.schema) {
              const m = String(actions[0].params.schema).match(/commodity_id=(\d+)/);
              if (m) out.shareUrl = 'https://www.douyin.com/product/' + m[1];
            }
          }
        }
      } else if (aweType === 10500) {
        out.shareKind = 'video';
        const rv = cj.related_share_video || {};
        out.itemId = String(cj.itemId || rv.itemId || '');
        if (out.itemId) out.shareUrl = 'https://www.douyin.com/video/' + out.itemId;
        out.shareTitle = cj.aweme_title || cj.content_title || '';
        out.text = cj.comment || cj.comment_user_name ? (cj.comment_user_name || '') + '：' + (cj.comment || '') : out.text;
      } else {
        out.shareKind = 'video';
        out.itemId = String(cj.itemId || cj.shareId || '');
        if (out.itemId) out.shareUrl = 'https://www.douyin.com/video/' + out.itemId;
      }
      return out;
    }
    // 语音
    if (cj.resource_url && cj.duration !== undefined) {
      out.kind = 'voice';
      out.duration = Number(cj.duration) || 0;
      out.mediaUrl = firstUrl(cj.resource_url);
      out.text = '[语音 ' + Math.round(out.duration / 1000) + 's]';
      return out;
    }
    // 视频消息（cj.video.vid + poster）
    if (cj.video && cj.video.vid && cj.poster) {
      out.kind = 'video';
      out.duration = Number(cj.duration) || 0;
      out.text = '[视频]';
      out.mediaUrl = firstUrl(cj.poster);
      if (cj.inline_pic) out.inlinePic = cj.inline_pic;
      return out;
    }
    // 一起看视频等系统卡片
    if (aweType === 9000) {
      out.kind = 'system';
      out.text = cj.title || cj.hint || '[一起看视频]';
      out.mediaUrl = firstUrl(cj.cover_url);
      return out;
    }
    // 系统消息（tips 模板）
    if (aweType >= 100000 || cj.tips || cj.hint_text) {
      out.kind = 'system';
      out.text = cj.hint_text || '';
      if (cj.tips) {
        out.text = cj.tips;
        if (Array.isArray(cj.template)) {
          for (const t of cj.template) out.text = out.text.replace('{{' + t.key + '}}', t.name || '');
        }
      }
      out.text = out.text || '[系统消息]';
      return out;
    }
    // 兜底：有 inline_pic 当图片
    if (cj.inline_pic) {
      out.kind = 'image';
      out.text = '[图片]';
      out.inlinePic = cj.inline_pic;
      return out;
    }
    // 纯文本兜底
    if (cj.text || cj.description) {
      out.kind = 'text';
      out.text = cj.text || cj.description;
      return out;
    }
    out.text = pushDetail || (contentJson && contentJson.length < 200 ? contentJson : '[消息]');
    return out;
  }

  /** raw protobuf 消息 → 标准消息对象（content script / background / popup 通用） */
  function standardize(raw, convId) {
    const parsed = parseContent(raw.content_json, raw);
    const serverId = raw.server_id || '';
    let ts = 0;
    if (serverId && serverId !== '0') {
      try { ts = Number(BigInt(serverId) >> 32n); } catch (e) {}
    }
    const m = {
      serverId,
      convId: raw.conv_id || convId || '',
      createdAtUs: raw.created_at_us || '0',
      order: raw.order || '0',
      typeCode: raw.type_code || 0,
      senderUid: raw.sender_uid || '',
      senderSecUid: raw.sender_sec_uid || '',
      isRecalled: !!raw.is_recalled,
      visible: raw.visible === undefined ? 1 : raw.visible,
      isSelf: false, // 由调用方根据当前登录用户标记
      ref: raw._ref_msg || null,
      ts,
      kind: parsed.kind,
      text: parsed.text,
      mediaUrl: parsed.mediaUrl,
      shareUrl: parsed.shareUrl,
      shareTitle: parsed.shareTitle,
      itemId: parsed.itemId,
      shareKind: parsed.shareKind,
      duration: parsed.duration,
      inlinePic: parsed.inlinePic ? parsed.inlinePic.replace(/\r?\n/g, '') : null,
    };
    return m;
  }

  // ── 用户信息 ──────────────────────────────────────────────────
  /** 按 sec_uid 批量补全用户昵称/头像（POST form，只认 cookies） */
  async function fetchUsers(secUids) {
    if (!secUids || !secUids.length) return [];
    const out = [];
    for (let i = 0; i < secUids.length; i += 20) {
      const batch = secUids.slice(i, i + 20);
      try {
        const r = await fetch(USER_INFO_API, {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'sec_user_ids=' + encodeURIComponent(JSON.stringify(batch)),
        });
        if (!r.ok) continue;
        const j = await r.json();
        for (const u of (j.data || [])) {
          if (!u || !u.uid) continue;
          out.push({
            uid: String(u.uid),
            secUid: batch.find((s) => s === u.sec_uid) || u.sec_uid || '',
            nickname: u.nickname || '',
            uniqueId: u.unique_id || '',
            avatarUrl: (u.avatar_thumb && u.avatar_thumb.url_list && u.avatar_thumb.url_list[0]) || '',
          });
        }
      } catch (e) {}
    }
    return out;
  }

  globalThis.DYIM_API = {
    fetchMessages,
    parseResponse,
    parseMessage,
    parseContent,
    standardize,
    fetchUsers,
    _internals: { buildRequest, call, extractField, decodeVarint, decodeVarintBig, parseProto },
  };
})();
