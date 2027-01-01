// 飞书连接器：自建应用 + 机器人进群 + 历史消息 API（PRD 附录 A.1）。
// GET /open-apis/im/v1/messages?container_id=<chat_id>，tenant_access_token 鉴权，按创建时间升序分页。

async function tenantToken(cfg) {
  const res = await fetch('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app_id: cfg.appId, app_secret: cfg.appSecret }),
  })
  if (!res.ok) throw Object.assign(new Error(`飞书 token HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书 token 失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return data.tenant_access_token
}

function normalizeText(item) {
  const msgType = item.msg_type
  try {
    if (msgType === 'text') return JSON.parse(item.body?.content || '{}').text || ''
    if (msgType === 'post') return extractPostText(JSON.parse(item.body?.content || '{}'))
    // S78-5：卡片 div 的文本在 e.text.content（lark_md）——旧形态只有 e.text.text（plain_text），两者都认
    if (msgType === 'interactive') return (JSON.parse(item.body?.content || '{}').elements || []).map((e) => e.text?.text || e.text?.content || e.tag || '').join(' ').slice(0, 2000)
  } catch {
    /* 原样降级 */
  }
  return item.body?.content ? String(item.body.content).slice(0, 2000) : ''
}

function flattenPostBlock(block) {
  if (!block || typeof block !== 'object') return []
  const lines = []
  const title = typeof block.title === 'string' ? block.title.trim() : ''
  if (title) lines.push(title)
  if (Array.isArray(block.content)) {
    for (const para of block.content) {
      if (!Array.isArray(para)) continue
      const line = para.map((run) => (typeof run?.text === 'string' ? run.text : '')).join('')
      if (line.trim()) lines.push(line)
    }
  }
  return lines
}

// K88（v0.99.6，S81-7）：飞书 im/v1/messages 返回的 post 为顶层 {title, content, content_v2}（无语言键），
// 同时兼容多语言包 {zh_cn:{title,content}, en_us:...} 形态；段内 runs 直接拼接、段落间 \n 换行，
// 与网关 extractMessageText 拍平语义统一，修复顶层 post 被提取为空串且丢失换行的缺陷。
function extractPostText(content) {
  if (!content || typeof content !== 'object') return ''
  if (Array.isArray(content.content)) return flattenPostBlock(content).join('\n').slice(0, 2000)
  const lines = []
  for (const lang of Object.values(content)) {
    if (lang && typeof lang === 'object' && !Array.isArray(lang)) lines.push(...flattenPostBlock(lang))
  }
  return lines.join('\n').slice(0, 2000)
}

/** S80（v0.94.1，K80）：提取消息内图片 image_key——image 消息（body.content.image_key）与
 *  post 富文本内嵌 img 元素（图文混排报单；v0.99.6 同时兼容顶层 content 与多语言包）；其余返回空数组。 */
export function extractImageKeys(item) {
  const keys = []
  const collectFromParas = (paras) => {
    if (!Array.isArray(paras)) return
    for (const para of paras) {
      for (const run of Array.isArray(para) ? para : []) {
        if (run?.tag === 'img' && run.image_key) keys.push(run.image_key)
      }
    }
  }
  try {
    const c = JSON.parse(item.body?.content || '{}')
    if (item.msg_type === 'image' && c.image_key) keys.push(c.image_key)
    if (item.msg_type === 'post') {
      if (Array.isArray(c.content)) {
        collectFromParas(c.content) // 顶层 post（不重复遍历 content_v2）
      } else {
        for (const lang of Object.values(c)) {
          if (lang && typeof lang === 'object' && !Array.isArray(lang)) collectFromParas(lang.content)
        }
      }
    }
  } catch { /* 原样降级：无图 */ }
  return keys
}

/**
 * 增量拉取一个群的消息。cursor = 上一批最后一条消息的创建时间（秒）。
 * 返回 { messages: [{ id, speakerId, text, ts(ms) }], nextCursor }
 */
export async function fetchMessages(cfg, channel, cursor) {
  const token = await tenantToken(cfg)
  const start = cursor ? Number(cursor) + 1 : Math.floor(Date.now() / 1000) - 7 * 86400
  const end = Math.floor(Date.now() / 1000)
  const messages = []
  let pageToken = ''
  let lastSec = 0
  do {
    const url = new URL('https://open.feishu.cn/open-apis/im/v1/messages')
    url.searchParams.set('container_id', channel.groupKey)
    url.searchParams.set('container_id_type', 'chat')
    url.searchParams.set('start_time', String(start))
    url.searchParams.set('end_time', String(end))
    url.searchParams.set('sort_type', 'ByCreateTimeAsc')
    url.searchParams.set('page_size', '50')
    if (pageToken) url.searchParams.set('page_token', pageToken)
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
    if (!res.ok) throw Object.assign(new Error(`飞书消息 HTTP ${res.status}`), { statusCode: 502 })
    const data = await res.json()
    if (data.code !== 0) throw Object.assign(new Error(`飞书消息失败(${data.code}): ${data.msg}`), { statusCode: 502 })
    for (const item of data.data?.items || []) {
      // create_time 口径不一致（K70 边界，gb-test 实证）：file/图片消息返回毫秒（13 位）、文本消息返回秒（10 位）——
      // 统一归一到秒（fetchChatHistory 同款），否则 lastSec 顶成毫秒 → nextCursor 以 13 位写入 channels.cursor，
      // 下轮 start=cursor+1 按秒解释溢出成公元 5 万年，渠道 API 拉取永久失败（v0.91，K70 修订）
      const raw = Number(item.create_time)
      const sec = raw > 1e11 ? Math.floor(raw / 1000) : raw
      const { parentId, quoteText, quoteSpeakerId } = await attachQuoteFields(cfg, item) // S78：引用关系与被引用原文
      messages.push({
        id: item.message_id,
        speakerId: item.sender?.id || '',
        text: normalizeText(item),
        imageKeys: extractImageKeys(item), // S80：报单凭证截图（image 消息与 post 内嵌图）
        ts: sec * 1000,
        parentId,
        quoteText,
        quoteSpeakerId,
      })
      lastSec = Math.max(lastSec, sec)
    }
    pageToken = data.data?.has_more ? data.data?.page_token : ''
  } while (pageToken)
  // 无新消息时游标推进到本次窗口终点，避免下次重复拉空窗口
  return { messages, nextCursor: String(messages.length ? lastSec : end) }
}

// —— S78（v0.92，K78）引用回复回查：飞书引用消息只带 parent_id，被引用原文需按 message_id 单条回查 ——

const QUOTE_CACHE_MAX = 2000 // 进程内缓存上限（防长驻进程膨胀；FIFO 驱逐）
const quoteCache = new Map()

/** 清空引用缓存（测试隔离用）。 */
export function clearQuoteCache() {
  quoteCache.clear()
}

/** 获取单条消息（GET /im/v1/messages/:message_id；响应消息对象在 data.items[0]，合并转发除外）。 */
export async function getMessage(cfg, messageId) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw Object.assign(new Error(`飞书单条消息 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书单条消息失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return data.data?.items?.[0] || null
}

/**
 * 回查被引用消息并拍平：{ messageId, text, speakerId } | null。
 * 永不抛错——引用已删除/无权限/网络失败一律降级 null（不阻断拉取与指令主链路）；空文本（含拍不出字的卡片）同 null。
 * 成功才缓存（失败下轮可重试）；图片/文件给占位，不漏原始 JSON。
 */
export async function resolveQuote(cfg, parentId) {
  if (!parentId) return null
  if (quoteCache.has(parentId)) return quoteCache.get(parentId)
  let out = null
  try {
    const item = await getMessage(cfg, parentId)
    const text = item
      ? (item.msg_type === 'image' ? '[图片]' : item.msg_type === 'file' ? '[文件]' : normalizeText(item)).trim()
      : ''
    if (text) out = { messageId: parentId, text: text.slice(0, 2000), speakerId: item?.sender?.id || '' }
  } catch {
    /* 降级：无引用照常走主链路 */
  }
  if (out) {
    if (quoteCache.size >= QUOTE_CACHE_MAX) quoteCache.delete(quoteCache.keys().next().value)
    quoteCache.set(parentId, out)
  }
  return out
}

/** 消息对象的引用字段组装（fetchMessages / fetchChatHistory 共用口径，S78）。 */
async function attachQuoteFields(cfg, item) {
  const parentId = item.parent_id || null
  const quote = parentId ? await resolveQuote(cfg, parentId) : null
  return { parentId, quoteText: quote?.text || null, quoteSpeakerId: quote?.speakerId || null }
}

export async function testConnection(cfg) {
  if (!cfg.appId || !cfg.appSecret) return { ok: false, reason: '未配置 appId/appSecret（申请流程见 PRD 附录 A.1）' }
  try {
    await tenantToken(cfg)
    return { ok: true }
  } catch (e) {
    return { ok: false, reason: e.message }
  }
}

// —— S26（v0.19）诊断台：长连接三段自检 ——

// ①凭证/网络 → ②WSClient 握手 → ③事件接收为人工段（回检查清单）。
// 未配置凭证时①即返回指引，不发外网；②用空分发器只验握手（autoReconnect=false 快速失败）。
export async function selfCheck(cfg, { waitMs = 8000 } = {}) {
  const stages = []
  if (!cfg.appId || !cfg.appSecret) {
    return { ok: false, stages: [{ stage: 'token', ok: false, reason: '未配置 appId/appSecret：请在配置台「外部依赖→飞书」保存凭证（附录 A.1）' }] }
  }
  try {
    await tenantToken(cfg)
    stages.push({ stage: 'token', ok: true, note: '凭证有效，open.feishu.cn 可达' })
  } catch (e) {
    return { ok: false, stages: [...stages, { stage: 'token', ok: false, reason: `${e.message}（appId/appSecret 错误或容器网络不通）` }] }
  }
  let sdk
  try {
    sdk = await import('@larksuiteoapi/node-sdk')
  } catch {
    return { ok: false, stages: [...stages, { stage: 'ws', ok: false, reason: '未安装 @larksuiteoapi/node-sdk（npm i 后重启进程）' }] }
  }
  const mod = sdk.default ?? sdk
  // SDK 语义（1.74 源码）：握手失败时 start() 正常 resolve、错误走 onError 回调，
  // 成功走 onReady——所以信号源必须是回调，不能依赖 promise reject 路径。
  const verdict = await new Promise((resolve) => {
    const ws = new mod.WSClient({
      appId: cfg.appId, appSecret: cfg.appSecret, loggerLevel: 'warn',
      autoReconnect: false, handshakeTimeoutMs: 15000,
      onReady: () => resolve({ ok: true, ws }),
      onError: (err) => resolve({ ok: false, reason: err?.message || String(err), ws }),
    })
    ws.start({ eventDispatcher: new mod.EventDispatcher({}) }).catch((err) => resolve({ ok: false, reason: err?.message || String(err), ws }))
    setTimeout(() => resolve({ ok: false, reason: `握手超时（${waitMs}ms 无结果）`, ws }), waitMs)
  })
  try { verdict.ws?.close?.() } catch { /* 已关闭 */ }
  if (!verdict.ok) {
    return { ok: false, stages: [...stages, { stage: 'ws', ok: false, reason: `长连接握手失败：${verdict.reason}（检查：事件与回调是否选「使用长连接接收事件」；应用是否已发布版本）` }] }
  }
  stages.push({
    stage: 'ws', ok: true,
    note: '长连接握手成功。第③段（收消息）需人工验证：私聊机器人发一句话应答即通；不通时依次检查——「接收消息 v2.0」事件已订阅（长连接方式）、im:message.p2p_msg:readonly 已开通并发布版本、发消息人在应用可用范围内。',
  })
  return { ok: true, stages }
}

// —— S20 机器人指令通道：以应用身份发消息/卡片 + 读群信息（判定外部群） ——

async function postMessage(cfg, receiveIdType, receiveId, msgType, content) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${receiveIdType}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ receive_id: receiveId, msg_type: msgType, content: JSON.stringify(content) }),
  })
  if (!res.ok) throw Object.assign(new Error(`飞书发送 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书发送失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return { messageId: data.data?.message_id || null }
}

/** 发文本（chat_id 定向：私聊会话与群均适用）。注意 receive_id_type 合法值是 chat_id，
 *  不是消息拉取接口的 container_id_type=chat——此前误传 'chat' 被飞书拒参，所有机器人回复发送失败（S20 排障）。 */
export async function sendText(cfg, chatId, text) {
  return postMessage(cfg, 'chat_id', chatId, 'text', { text })
}

/** S46（v0.51，K29）推送链路：应用身份私聊成员（receive_id_type=open_id）——日报/预警/梳理真实投递。 */
export async function sendTextToUser(cfg, openId, text) {
  return postMessage(cfg, 'open_id', openId, 'text', { text })
}

/** S46：私聊成员的 post 富文本形态（多行/粗体/链接，与 sendTextToUser 同通道）。 */
export async function sendPostToUser(cfg, openId, content) {
  return postMessage(cfg, 'open_id', openId, 'post', content)
}

/** S55（v0.60，K38）：私聊成员的交互卡片（建议确认卡——确认/驳回按钮）。 */
export async function sendCardToUser(cfg, openId, card) {
  return postMessage(cfg, 'open_id', openId, 'interactive', card)
}

/** 发 post 富文本（S45：段落/粗体/链接结构化渲染；content 由 bot/format.js 确定性生成）。 */
export async function sendPost(cfg, chatId, content) {
  return postMessage(cfg, 'chat_id', chatId, 'post', content)
}

/** 发消息卡片（S20 确认卡；S45 晨报/盘点卡）。 */
export async function sendCard(cfg, chatId, card) {
  return postMessage(cfg, 'chat_id', chatId, 'interactive', card)
}

/** 编辑应用已发送的消息（S20-19 私聊占位反馈：「收到，正在处理…」原地替换为最终答复）。
 *  「更新应用发送的消息内容」PUT /im/v1/messages/:message_id——仅应用自己发的 text/post 可编辑，
 *  需 im:message:update 权限；content 为全量替换（非增量）。失败 throw 由调用方降级为另发新消息。 */
async function patchMessage(cfg, messageId, msgType, content) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ msg_type: msgType, content: JSON.stringify(content) }),
  })
  if (!res.ok) throw Object.assign(new Error(`飞书编辑消息 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书编辑消息失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return { ok: true }
}

export async function patchText(cfg, messageId, text) {
  return patchMessage(cfg, messageId, 'text', { text })
}

/** 编辑为 post 富文本（S45-1：占位消息按最终答复类型同型编辑，text→text、post→post）。 */
export async function patchPost(cfg, messageId, content) {
  return patchMessage(cfg, messageId, 'post', content)
}

/** 群信息（external 字段供指令层按登记状态分流——S20-7/S88：未登记外部群拒答、外部专题群放行；调用方负责缓存）。 */
/** S81（v0.95，K81）：群成员分页拉取（名册初始化用）——返回 [{openId, name}]（含外部成员展示名）。 */
export async function fetchChatMembers(cfg, chatId, { pageSize = 50 } = {}) {
  const out = []
  let pageToken = ''
  do {
    const data = await feishuApi(cfg, `/im/v1/chats/${encodeURIComponent(chatId)}/members`, {
      query: { member_id_type: 'open_id', page_size: String(pageSize), ...(pageToken ? { page_token: pageToken } : {}) },
    })
    for (const it of data.items || []) {
      out.push({ openId: it.member_id ?? '', name: it.name ?? '' })
    }
    pageToken = data.page_token ?? ''
  } while (pageToken)
  return out
}

export async function getChat(cfg, chatId) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/chats/${chatId}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw Object.assign(new Error(`飞书群信息 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书群信息失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return data.data || {}
}

/** 机器人建群（S77 私聊快速立项从无到有，K77）。机器人为群主；需 im:chat:create 权限。返回 { chatId }。 */
export async function createChat(cfg, { name }) {
  const token = await tenantToken(cfg)
  const res = await fetch('https://open.feishu.cn/open-apis/im/v1/chats', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name, chat_mode: 'group', user_id_type: 'open_id' }),
  })
  if (!res.ok) throw Object.assign(new Error(`飞书建群 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书建群失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return { chatId: data.data?.chat_id || null }
}

/** 拉用户入群（S77 建群后拉发起人与默认成员，K77）。open_id 须为本应用上下文 id（members.feishu_id）；
 *  需「拉用户或机器人入群」权限（im:chat.members:write_only）。返回 { invalidIdList, notExistedIdList }。 */
export async function addChatMembers(cfg, chatId, openIds) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/chats/${chatId}/members?member_id_type=open_id`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ id_list: openIds }),
  })
  if (!res.ok) throw Object.assign(new Error(`飞书拉人入群 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书拉人入群失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return {
    invalidIdList: data.data?.invalid_id_list || [],
    notExistedIdList: data.data?.not_existed_id_list || [],
  }
}

/** 改群名（S76 结项给专题群名追加【已结项】，K76）。需应用 im:chat:update 权限且机器人在目标群
 *  有编辑权（群管理员，或群开「所有成员可编辑群信息」）；群已解散/无权限由调用方兜人话提示。 */
export async function renameChat(cfg, chatId, name) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/chats/${chatId}`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ name }),
  })
  if (!res.ok) throw Object.assign(new Error(`飞书群改名 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书群改名失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return data.data || {}
}

/** 机器人自身信息（S20-16：open_id 用于群消息 @ 判定；调用方连接时取一次缓存）。 */
export async function getBotInfo(cfg) {
  const token = await tenantToken(cfg)
  const res = await fetch('https://open.feishu.cn/open-apis/bot/v3/info', {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) throw Object.assign(new Error(`飞书机器人信息 HTTP ${res.status}`), { statusCode: 502 })
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书机器人信息失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  const bot = data.bot || data.data?.bot || {}
  return { openId: bot.open_id || null, appName: bot.app_name || null }
}

// —— S22 项目日历：应用身份维护组织级日历与全日事件（calendar/v4，PRD §7.6）——

async function callApi(cfg, path, method, body) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!res.ok) {
    // 非 2xx 时飞书也在响应体里给 code/msg（如 400 field validation failed）——读出来别丢（S22-6）
    let detail = ''
    try {
      const j = await res.json()
      if (j && (j.code !== undefined || j.msg)) detail = `(${j.code ?? ''}): ${j.msg || ''}`
    } catch { /* 非 JSON 响应体，仅回状态码 */ }
    throw Object.assign(new Error(`飞书日历 HTTP ${res.status}${detail}`), { statusCode: 502 })
  }
  const data = await res.json()
  if (data.code !== 0) throw Object.assign(new Error(`飞书日历失败(${data.code}): ${data.msg}`), { statusCode: 502 })
  return data.data || {}
}

/**
 * 创建组织级日历（组织内可搜索订阅）。v0.21：飞书 v4 的 permissions 已改枚举字符串
 * （private / show_only_free_busy / public），旧对象格式（share_tenant_permission 等）被 400 拒绝；
 * public = 组织内可搜索订阅、他人可查看日程详情（PRD §7.6 语义）。
 * 返回 { calendarId }。
 */
export async function createCalendar(cfg, { summary, description }) {
  const data = await callApi(cfg, '/calendar/v4/calendars', 'POST', {
    summary, description,
    permissions: 'public',
  })
  return { calendarId: data.calendar?.calendar_id || null }
}

/** 全日事件时间体：飞书全天日程起止=首日/末日（闭区间，单日两者相同）。 */
const allDay = (day) => ({ date: day, timestamp: '' })

/** 在日历上创建全日事件，返回 { eventId }。content = { summary, description, startDay, endDay }。 */
export async function createEvent(cfg, calendarId, content) {
  const data = await callApi(cfg, `/calendar/v4/calendars/${calendarId}/events`, 'POST', {
    summary: content.summary,
    description: content.description,
    start_time: allDay(content.startDay),
    end_time: allDay(content.endDay),
    need_notification: false,
  })
  return { eventId: data.event?.event_id || null }
}

/** 更新既有全日事件（对账 hash 变化时 patch 同一 event_id）。 */
export async function patchEvent(cfg, calendarId, eventId, content) {
  await callApi(cfg, `/calendar/v4/calendars/${calendarId}/events/${eventId}`, 'PATCH', {
    summary: content.summary,
    description: content.description,
    start_time: allDay(content.startDay),
    end_time: allDay(content.endDay),
  })
  return { eventId }
}

// —— S61（v0.66，K45）知识库 Wiki/Docx：通用请求助手 + 绑定/建页/写内容 ——

/**
 * 通用飞书 API 助手（wiki/docx 共用）：tenant_token 鉴权，支持 query string。
 * 权限不足（403 / 131006）统一翻成中文指引——机器人需先被加进知识库。
 */
export async function feishuApi(cfg, path, { method = 'GET', body, query } = {}) {
  const token = await tenantToken(cfg)
  const qs = query ? `?${new URLSearchParams(query).toString()}` : ''
  const res = await fetch(`https://open.feishu.cn/open-apis${path}${qs}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let data = null
  try { data = await res.json() } catch { /* 非 JSON */ }
  if (!res.ok || (data && data.code !== 0)) {
    const code = data?.code ?? res.status
    const msg = data?.msg || ''
    // 权限类错误给可执行指引（知识库资源授权是硬前提，K45）
    const permHint = res.status === 403 || code === 131006 || code === 131004
      ? '——请知识库管理员把机器人加进知识库（知识库设置→成员设置→添加成员/管理员），或对目标页面单独授权'
      : ''
    throw Object.assign(new Error(`飞书知识库失败(${code}): ${msg}${permHint}`), { statusCode: 502 })
  }
  return data?.data || {}
}

// —— S83（v0.98，K86）位表读原语：多维表格 records 全量拉取（连接器首个位表读路径）——

/**
 * 拉取一张位表数据表的全量记录（page_size 500 + page_token 分页；S83 目标设定表等小表一页即尽）。
 * 返回 [{ recordId, fields }]——fields 键为位表字段名（中文表头原样）；datetime 格元为 epoch ms。
 * 错误沿 feishuApi 上抛（statusCode 502），调用方决定降级语义。
 */
export async function bitableListRecords(cfg, baseToken, tableId) {
  const out = []
  let pageToken = ''
  do {
    const query = { page_size: '500' }
    if (pageToken) query.page_token = pageToken
    const data = await feishuApi(cfg, `/bitable/v1/apps/${baseToken}/tables/${tableId}/records`, { query })
    for (const r of data.items || []) out.push({ recordId: r.record_id, fields: r.fields || {} }) // 真实形态 = items（v0.99.2 线上实证：读 records 恒空、回灌扫 0 行）
    pageToken = data.has_more ? data.page_token : ''
  } while (pageToken)
  return out
}

/** 飞书返回 snake_case（node_token/obj_token/obj_type/space_id）——归一为 camelCase 供引擎使用。 */
function normalizeWikiNode(node) {
  if (!node) return null
  return {
    nodeToken: node.node_token ?? node.nodeToken ?? null,
    objToken: node.obj_token ?? node.objToken ?? null,
    objType: node.obj_type ?? node.objType ?? null,
    title: node.title ?? null,
    spaceId: node.space_id ?? node.spaceId ?? null,
  }
}

/** 用 node_token 换节点详情（验证存在 + 换出 obj_token=document_id）。 */
export async function getWikiNode(cfg, nodeToken) {
  const data = await feishuApi(cfg, '/wiki/v2/spaces/get_node', { query: { token: nodeToken } })
  return normalizeWikiNode(data.node)
}

/** 列出空间某父节点下的子节点（新建子页前定位父节点用；省略 parentNodeToken = 空间根）。 */
export async function listWikiNodes(cfg, spaceId, parentNodeToken) {
  const query = { page_size: '50' }
  if (parentNodeToken) query.parent_node_token = parentNodeToken
  const data = await feishuApi(cfg, `/wiki/v2/spaces/${spaceId}/nodes`, { query })
  return data.items || []
}

/** 在指定父节点下新建 docx 子页（父节点缺省 = 空间根）。返回新节点（含 nodeToken/objToken）。 */
export async function createWikiNode(cfg, spaceId, { parentNodeToken, title } = {}) {
  const body = { obj_type: 'docx', node_type: 'origin' }
  if (parentNodeToken) body.parent_node_token = parentNodeToken
  if (title) body.title = title
  const data = await feishuApi(cfg, `/wiki/v2/spaces/${spaceId}/nodes`, { method: 'POST', body })
  return normalizeWikiNode(data.node)
}

/** 改 wiki 节点标题（知识库树里的显示名，不动 docx 内文标题块；K73 结项标记用）。
 *  官方端点是 POST …/nodes/:node_token/update_title——不存在对节点本身的 PATCH；
 *  K73 曾错调 PATCH /nodes/:node_token 被网关 404（离线桩测不出来，线上从未成功），v0.88.1 修正。 */
export async function renameWikiNode(cfg, spaceId, nodeToken, title) {
  const data = await feishuApi(cfg, `/wiki/v2/spaces/${spaceId}/nodes/${nodeToken}/update_title`, { method: 'POST', body: { title } })
  return normalizeWikiNode(data.node)
}

/** 往 docx 文档根追加一组 block（heading/text 等）；document_id 即 wiki 节点的 obj_token。 */
export async function appendDocBlocks(cfg, documentId, blocks) {
  return feishuApi(cfg, `/docx/v1/documents/${documentId}/blocks/${documentId}/children`, {
    method: 'POST', body: { children: blocks },
  })
}

// —— S63（v0.68，K48）项目群全量汇总：全量回读 + 文档章节写入 + 图片归档 ——

/**
 * 全量回读一个群的历史消息（归档一次性回读，区别于增量 fetchMessages——不挪游标语义）。
 * 降序分页（ByCreateTimeDesc）：超 maxMessages 时保留最近段并标 truncated（K48：归档场景近期密度最高，
 * 全程骨架由事件流兜底）。返回翻正为时间正序的 { messages, truncated }，
 * 消息带类型：{ id, speakerId, speakerType, msgType, text, imageKey, fileKey, fileName, ts }；
 * image 消息 text 置空、imageKey 解析自 body；file 附件消息带 fileKey/fileName（file_name 缺失时以 file_key 兜底命名）。
 */
export async function fetchChatHistory(cfg, groupKey, { startSec = 0, maxMessages = 20000 } = {}) {
  const token = await tenantToken(cfg)
  const end = Math.floor(Date.now() / 1000)
  const items = []
  let pageToken = ''
  let truncated = false
  do {
    const url = new URL('https://open.feishu.cn/open-apis/im/v1/messages')
    url.searchParams.set('container_id', groupKey)
    url.searchParams.set('container_id_type', 'chat')
    url.searchParams.set('start_time', String(startSec))
    url.searchParams.set('end_time', String(end))
    url.searchParams.set('sort_type', 'ByCreateTimeDesc')
    url.searchParams.set('page_size', '50')
    if (pageToken) url.searchParams.set('page_token', pageToken)
    const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } })
    if (!res.ok) throw Object.assign(new Error(`飞书消息 HTTP ${res.status}`), { statusCode: 502 })
    const data = await res.json()
    if (data.code !== 0) throw Object.assign(new Error(`飞书消息失败(${data.code}): ${data.msg}`), { statusCode: 502 })
    for (const item of data.data?.items || []) {
      // create_time 口径不一致（gb-test 实证）：file/图片消息返回毫秒（13 位）、文本消息返回秒（10 位）——
      // 统一归一到秒，否则 ts×1000 溢出成天文数字（图注日期 '+058774-01'、排序被污染）
      const raw = Number(item.create_time)
      const sec = raw > 1e11 ? Math.floor(raw / 1000) : raw
      const msgType = item.msg_type
      let imageKey = null
      let fileKey = null
      let fileName = null
      if (msgType === 'image') {
        try { imageKey = JSON.parse(item.body?.content || '{}').image_key || null } catch { /* 忽略坏载荷 */ }
      }
      if (msgType === 'file') {
        try {
          const content = JSON.parse(item.body?.content || '{}')
          fileKey = content.file_key || null
          fileName = content.file_name || fileKey
        } catch { /* 忽略坏载荷 */ }
      }
      items.push({
        id: item.message_id,
        speakerId: item.sender?.id || '',
        speakerType: item.sender?.sender_type || '',
        msgType,
        text: msgType === 'image' || msgType === 'file' ? '' : normalizeText(item),
        imageKey,
        fileKey,
        fileName,
        ts: sec * 1000,
        ...(await attachQuoteFields(cfg, item)), // S78：引用关系与被引用原文（消费者按需取用）
      })
    }
    pageToken = data.data?.has_more ? data.data?.page_token : ''
    if (items.length >= maxMessages) { truncated = Boolean(pageToken); pageToken = '' }
  } while (pageToken)
  const capped = items.length > maxMessages ? items.slice(0, maxMessages) : items
  capped.sort((a, b) => a.ts - b.ts || String(a.id).localeCompare(String(b.id))) // 时间正序；同秒按 message_id 稳定排序，归档顺序确定
  return { messages: capped, truncated: truncated || items.length > maxMessages }
}

/** 列文档根级子块（分页拉完）：S63 章节定位与幂等替换用（blockId 缺省=文档根块）。 */
export async function listDocRootBlocks(cfg, documentId) {
  return listBlockChildren(cfg, documentId, documentId)
}

/** 列任意块的子块（分页拉完）。v0.85.1：file 占位块自动包一层 view(33)，真附件块(23)是 view 子块——按块拉取用。 */
export async function listBlockChildren(cfg, documentId, blockId) {
  const items = []
  let pageToken = ''
  do {
    const data = await feishuApi(cfg, `/docx/v1/documents/${documentId}/blocks/${blockId}/children`, {
      query: { page_size: '500', ...(pageToken ? { page_token: pageToken } : {}) },
    })
    items.push(...(data.items || []))
    pageToken = data.has_more ? data.page_token : ''
  } while (pageToken)
  return items
}

/** 批量更新块（docx batch_update）：v0.85.1 素材挂块两段式的第二步——replace_image/replace_file 换入 token。 */
export async function batchUpdateDocBlocks(cfg, documentId, requests) {
  return feishuApi(cfg, `/docx/v1/documents/${documentId}/blocks/batch_update`, {
    method: 'PATCH', body: { requests },
  })
}

/** 飞书 docx 批量建块单次 children 硬上限：超限整包被拒——99992402 field validation failed
 *  （v0.80.1 工程防线：gb-test 线上 run#1 实证，~80 块一次 POST；分批 ≤50 逐次提交）。 */
export const DOCX_CHILDREN_BATCH = 50

/** 在文档根 index 处插入一组 block（index 省略=追加末尾）；超单次上限自动分批（每批 ≤50、index 随批递增）。
 *  返回按序拼接的创建结果（含 block_id，首块即幂等锚点——分批后仍为首批首块）。 */
export async function insertDocBlocks(cfg, documentId, blocks, index) {
  const created = []
  for (let offset = 0; offset < blocks.length; offset += DOCX_CHILDREN_BATCH) {
    const batch = blocks.slice(offset, offset + DOCX_CHILDREN_BATCH)
    const body = { children: batch }
    if (index !== undefined) body.index = index + offset
    const data = await feishuApi(cfg, `/docx/v1/documents/${documentId}/blocks/${documentId}/children`, { method: 'POST', body })
    created.push(...(data.children || []))
  }
  return created
}

/** 删除文档根 [startIndex, endIndex) 区间子块（S63 重跑先删旧生成区再原位写新版）。 */
export async function deleteDocChildren(cfg, documentId, startIndex, endIndex) {
  return feishuApi(cfg, `/docx/v1/documents/${documentId}/blocks/${documentId}/children/batch_delete`, {
    method: 'DELETE', body: { start_index: startIndex, end_index: endIndex },
  })
}

/**
 * 下载群消息图片。v0.85.2：走消息资源接口（与附件同款，GET /im/v1/messages/:id/resources/:key?type=image）——
 * 旧 /im/v1/images/:key 对 img_v3 键一律 234001 invalid param（gb-test 项目 4 群 25 张全失败实证），resources 接口正常。
 * 返回 { bytes, contentType }；失败抛中文错误（403 提示 im:resource 权限）。
 */
export async function downloadChatImage(cfg, { messageId, imageKey }) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const contentType = res.headers?.get?.('content-type') || ''
  if (!res.ok || !contentType.includes('image')) {
    let code = res.status
    let msg = ''
    try { const j = await res.json(); code = j.code ?? res.status; msg = j.msg || '' } catch { /* 非 JSON 响应体 */ }
    const permHint = res.status === 403 ? '——需给飞书应用开通 im:resource 权限（下载消息中的图片）' : ''
    throw Object.assign(new Error(`飞书图片下载失败(${code}): ${msg}${permHint}`), { statusCode: 502 })
  }
  return { bytes: Buffer.from(await res.arrayBuffer()), contentType }
}

/**
 * 上传 docx 素材的公共实现：parent_type=docx_image|docx_file（docx_file 单文件上限 20MB，超限由下载侧边界截断）；
 * 返回 fileToken。v0.85.1（官方口径实证）：parent_node 必须传**目标块的 block_id**——素材挂在块上，
 * 挂 document 的 token 无法用于块内容（children 创建载荷携带 token 会被 1770001 invalid param 整包拒掉）。
 */
async function uploadDocMedia(cfg, parentId, { parentType, fileName, bytes, contentType }) {
  const token = await tenantToken(cfg)
  const form = new FormData()
  form.append('file_name', fileName)
  form.append('parent_type', parentType)
  form.append('parent_node', parentId)
  form.append('size', String(bytes.length))
  form.append('file', new Blob([bytes], { type: contentType || 'application/octet-stream' }), fileName)
  const res = await fetch('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: form,
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || data.code !== 0) {
    const code = data?.code ?? res.status
    const permHint = res.status === 403 ? '——需给飞书应用开通云文档素材上传权限' : ''
    throw Object.assign(new Error(`飞书素材上传失败(${code}): ${data?.msg || ''}${permHint}`), { statusCode: 502 })
  }
  return data.data?.file_token || null
}

/** 上传图片为文档素材（drive/v1/medias/upload_all，parent_type=docx_image），parent=目标 image 块 id；返回 fileToken。 */
export async function uploadDocImage(cfg, imageBlockId, { fileName, bytes, contentType }) {
  return uploadDocMedia(cfg, imageBlockId, { parentType: 'docx_image', fileName, bytes, contentType })
}

/** S80（v0.94.1，K80）：上传文件为多维表格附件素材（parent_type=bitable_file，parent_node=base_token）；
 *  返回 fileToken（写入记录「成交凭证」附件字段用）。权限族与表格读写不同，不足时 403 带中文指引。 */
export async function uploadBitableFile(cfg, baseToken, { fileName, bytes, contentType }) {
  return uploadDocMedia(cfg, baseToken, { parentType: 'bitable_file', fileName, bytes, contentType })
}

/**
 * 下载群消息附件（file 消息，GET /im/v1/messages/:message_id/resources/:file_key?type=file）。
 * 消息体拿不到体积，边下边计数，超过 maxBytes 即中止并抛「超出大小上限」——20MB 边界只认下载到的字节数。
 * 403 附 im:resource 中文指引；成功返回 { bytes, contentType }。
 */
export async function downloadChatFile(cfg, { messageId, fileKey }, { maxBytes = 20 * 1024 * 1024 } = {}) {
  const token = await tenantToken(cfg)
  const res = await fetch(`https://open.feishu.cn/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=file`, {
    headers: { authorization: `Bearer ${token}` },
  })
  if (!res.ok) {
    let code = res.status
    let msg = ''
    try { const j = await res.json(); code = j.code ?? res.status; msg = j.msg || '' } catch { /* 非 JSON 响应体 */ }
    const permHint = res.status === 403 ? '——需给飞书应用开通 im:resource 权限（下载消息中的文件）' : ''
    throw Object.assign(new Error(`飞书附件下载失败(${code}): ${msg}${permHint}`), { statusCode: 502 })
  }
  const chunks = []
  let total = 0
  for await (const chunk of res.body) {
    const buf = Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      try { res.body?.cancel?.() } catch { /* 已中止 */ }
      throw Object.assign(new Error(`附件超过 ${Math.round(maxBytes / 1024 / 1024)}MB，未归档`), { statusCode: 413 })
    }
    chunks.push(buf)
  }
  const bytes = Buffer.concat(chunks)
  if (!bytes.length) throw Object.assign(new Error('附件下载为空'), { statusCode: 502 })
  return { bytes, contentType: res.headers?.get?.('content-type') || 'application/octet-stream' }
}

/** 上传附件为文档文件素材（drive/v1/medias/upload_all，parent_type=docx_file），parent=目标 file 块 id；返回 fileToken。 */
export async function uploadDocFile(cfg, fileBlockId, { fileName, bytes, contentType }) {
  return uploadDocMedia(cfg, fileBlockId, { parentType: 'docx_file', fileName, bytes, contentType })
}
