// K12（v0.25）统一会话管线：门禁后的编排收敛为单管线——斜杠命令注册表（按 surface 声明可用性）、
// 每日限额（各面只计自己）、LLM 解析降级、历史注入的有界循环、出口归一化。管线只返回结构化结果不投递；
// 飞书（command.js）/web（chat.js）适配器保留各自的门禁、身份解析、投递与持久化（对外签名不变）。
// 信封差异刻意收敛为：web 恒有身份（member 必填）、channel 仅 IM 群聊——「私聊 bot ≈ web 会话」。

import crypto from 'node:crypto'
import { getSetting } from '../../engine/settings.js'
import { getLlm } from '../llm.js'
import { updateMember } from '../../engine/members.js'
import { bjDayStartMs } from '../../db/time.js'
import { morningReport } from '../../engine/morning.js'
import { tasksInventory } from '../../engine/tasks.js'
import { consumeInvite, INVITE_CODE_LEN } from '../../engine/externalUsers.js' // S82：/join 外部用户邀请码
import { myWork, weekAhead, riskBoard } from '../../engine/statusBoard.js' // S53
import { runAgentLoop } from './agent.js'
import { runQueryTool, runMetricTool, runWriteTool, runBriefTool, runRecentChatTool, runMinutesTool, runQuickCreate } from './tools.js'

// —— 帮助文案（按 surface；/bind 仅飞书私聊，web 清单不出现） ——

const HELP_IM = `我是项目大脑机器人，可以直接用自然语言使唤我：
· 查询/汇总：「我的任务」「A 项目现在怎么样」「逾期有哪些」「总结一下 A 项目」
· 快捷命令（零等待）：/my（我的任务+明日到期+待确认）、/week（本周到期任务与里程碑）、/risk（全局风险板）、/morning（今日晨报）、/tasks（任务盘点）
· 快速立项：新项目群里 @我 发 /init [类型码]——群名做项目名、你当牵头人，一条链建项目（类型任务清单）+ 绑本群 + 在默认父页面下建知识页
· 登记：「登记进展：接口联调完成」「登记风险：等客户环境」（记录型，直接生效）
· 变更：「把任务 #12 标为完成」「任务 #12 推迟到 2026-10-05」「任务 #12 转给小王」（直接生效并回执；一条指令可含多个变更，批量一次办完）
· 项目维护：「建个任务：XXX」「加个里程碑：XX 验收」「更新项目优先级为高」（牵头人/管理员直接生效；一条消息列多个任务会一次建完）；「取消项目」「结项」会出确认卡，牵头人/管理员点按后才生效
· 群登记：管理员或牵头人在群里 @我 说「这是 XX 项目的群」（直接登记生效）
· 记忆：我记得本会话最近的对话（约 2 小时内、群聊含他人发言），发 /new 立刻清空重新开始
· 命令：/bind <绑定码>（绑定飞书账号，仅私聊）、/new（开新话题）、/init [类型码]（新群快速立项）、/morning、/tasks、/my、/week、/risk、/help`

const HELP_WEB = `我是项目大脑 AI 助手，直接用自然语言使唤我：
· 查询/汇总：「我的任务」「A 项目现在怎么样」「逾期有哪些」「总结一下 A 项目」
· 快捷命令（零等待）：/my（我的任务+明日到期+待确认）、/week（本周到期）、/risk（全局风险板）、/morning（今日晨报）、/tasks（任务盘点）
· 登记：「登记进展：接口联调完成」「登记风险：等客户环境」（记录型，直接生效）
· 变更：「把任务 #12 标为完成」「任务 #12 推迟到 2026-10-05」（直接生效并回执；一条指令可含多个变更，批量一次办完）；「取消项目」「结项」会生成待确认提议，页面上点「生效/驳回」后变更
· 记忆：我记得本会话最近的对话，发 /new 立刻清空重新开始（也可左侧新建会话）
· 命令：/new（别名 /clear，开新话题，清空上下文）、/morning、/tasks、/my、/week、/risk、/help`

// S82（v0.97，K85）：外部用户专属帮助——白名单能力（打卡 / 登记进展 / 加入其他项目），不出现成员命令；
// S88（K93）：读能力加本项目 Brief
const HELP_EXTERNAL = `我是项目大脑机器人。你是本项目的**外部用户**，可以用：
· 打卡：直接在群里说「看资讯打卡」「今天跳过 XX」（不用@我，我会自动记）；或 @我 说「XX打卡」「#12 完成」「今天 XX 跳过」（一条消息多项可一起说）
· 登记进展：@我 说「登记进展：今天的素材已入库」「登记风险：…」（直接生效，记在你名下）
· 看项目概况：@我 说「项目现在怎么样」「看下 Brief」——本项目的概况、进行中、近期进展、风险（只读）
· 加入其他项目：发 /join <邀请码> [称呼]（向该项目牵头人索取，24 小时内有效）
改任务状态、排期、建任务、查询其他项目或成员信息等操作仅项目成员可用。`

// S88（K93）：外部专题群成员帮助——成员能力去掉跨项目视图（/my /risk）与立项类，并标明外部群规则
const HELP_IM_SCOPED = `我是项目大脑机器人。本群是**外部群**（含其他公司成员），我只能处理**本群项目**的事：
· 查询/汇总：「项目现在怎么样」「列出任务」「今天的情况」（都只看本群项目）
· 快捷命令（零等待）：/morning（本项目晨报）、/tasks（本项目任务盘点）、/week（本项目本周到期）
· 登记：「登记进展：接口联调完成」「登记风险：等客户环境」（记录型，直接生效）
· 变更：「把任务 #12 标为完成」「任务 #12 推迟到 2026-10-05」「任务 #12 转给小王」（直接生效并回执；一条指令可含多个变更，批量一次办完）
· 项目维护：「建个任务：XXX」「加个里程碑：XX 验收」「更新项目优先级为高」（牵头人/管理员直接生效）；「取消项目」「结项」按既有口径生效
· 记忆：我记得本会话最近的对话（约 2 小时内、群聊含他人发言），发 /new 立刻清空重新开始
· 命令：/new（开新话题）、/morning、/tasks、/week、/help
全库查询、其他项目、我的任务、全局风险、立项等：本群不可用（群里的回执外部人员都看得到），请到内部群或网页操作。`

// S88（K93）：未登记外部群成员帮助——登记模式只做登记 / 快速立项，登记前无任何读能力
const HELP_EXTERNAL_GROUP_BIND = `本群是**尚未登记的外部群**（含其他公司成员）。登记前我只能做两件事：
· 登记为已有项目的专题群：该项目牵头人 / 系统管理员 @我 说「这是 XX 项目的群」——直接登记生效，之后群消息开始定时抽取归档
· 快速立项：@我 发 /init [类型码]——群名做项目名、你当牵头人，一条链建项目 + 绑本群 + 建知识页
· 其他：/new（开新话题）、/help
查询、登记进展、变更任务等，要等本群登记为项目专题群之后才可用。`

export function helpText(surface, { external = false, scoped = false, bindMode = false } = {}) {
  if (external) return HELP_EXTERNAL // S82：外部用户只列其可用能力（不含成员命令）
  if (bindMode) return HELP_EXTERNAL_GROUP_BIND // S88：未登记外部群成员——登记模式
  if (scoped) return HELP_IM_SCOPED // S88：外部专题群成员——项目内收口
  return surface === 'web' ? HELP_WEB : HELP_IM
}

// —— 绑定码（web 生成 / 飞书私聊 /bind 消费；只存 hash，不进 LLM 与日志） ——

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex')
}

export function issueBindCode(db, memberId, { ttlMs = 10 * 60_000, now = Date.now() } = {}) {
  const code = String(100000 + crypto.randomInt(0, 900000))
  db.prepare('INSERT INTO bot_bind_codes (member_id, code_hash, expires_at, created_at) VALUES (?, ?, ?, ?)')
    .run(memberId, sha256(code), now + ttlMs, now)
  return { code, expiresAt: now + ttlMs }
}

export function consumeBindCode(db, code, openId, { now = Date.now() } = {}) {
  const row = typeof code === 'string' && /^\d{6}$/.test(code.trim())
    ? db.prepare('SELECT * FROM bot_bind_codes WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? ORDER BY id DESC').get(sha256(code.trim()), now)
    : null
  if (!row) return { ok: false, reason: 'invalid' }
  try {
    const member = updateMember(db, row.member_id, { feishuId: openId }, row.member_id)
    db.prepare('UPDATE bot_bind_codes SET used_at = ? WHERE id = ?').run(now, row.id)
    return { ok: true, member }
  } catch {
    // open_id 已绑定其他成员（feishu_id UNIQUE）
    return { ok: false, reason: 'conflict' }
  }
}

// —— 斜杠命令注册表：确定性文法，进 LLM 之前（零 LLM 成本，限额/LLM 未配置不影响） ——

async function slashBind(db, env, reply) {
  if (env.chatType !== 'p2p') {
    return reply('绑定码是个人凭证，请私聊我发送 /bind <绑定码>（不要在群里晒）。', { intent: 'bind', result: 'replied' }) // S20-11
  }
  if (env.member) return reply(`你已绑定为成员「${env.member.name}」，无需重复绑定。`, { memberId: env.member.id, intent: 'bind', result: 'bound' })
  const consumed = consumeBindCode(db, env.args, env.senderOpenId)
  if (consumed.ok) {
    return reply(`绑定成功，你是「${consumed.member.name}」。现在直接对我说话就行，发 /help 看能力清单。`, { memberId: consumed.member.id, intent: 'bind', result: 'bound' })
  }
  const hint = consumed.reason === 'conflict' ? '（该飞书账号似乎已绑定其他成员，请联系管理员处理）' : ''
  return reply(`绑定码无效或已过期${hint}。请在系统 web 端登录后重新生成（10 分钟内有效），再私聊我发送 /bind <绑定码>。`, { intent: 'bind', result: 'guidance' })
}

// S82（v0.97，K85）：外部用户邀请码加入——/join <邀请码> [称呼]（私聊与群内均可；零 LLM；码只存 hash、24 小时有效、
// 次数有限）。成员账号不参与（成员走 /bind）；判定与落库在 engine/externalUsers.consumeInvite，此处只管回执。
async function slashJoin(db, env, reply) {
  if (env.member) {
    return reply(`你已是系统成员「${env.member.name}」，无需加入——外部用户邀请码面向不在成员表里的协作者。`, { memberId: env.member.id, intent: 'join', result: 'replied' })
  }
  // 码可被手打成「abcd efgh」（连字符打成空格）：从前向后拼接 token 直到码位凑满，其余 token 作为称呼
  const tokens = env.args.trim().split(/\s+/).filter(Boolean)
  let rawCode = ''
  let i = 0
  while (i < tokens.length && rawCode.replace(/-/g, '').length < INVITE_CODE_LEN) rawCode += tokens[i++]
  const consumed = consumeInvite(db, rawCode, {
    platform: env.platform, openId: env.senderOpenId, name: tokens.slice(i).join(' '), via: env.chatType, chatId: env.chatId,
  })
  const project = consumed.project
  if (consumed.ok) {
    return reply(
      `已加入项目「${project.name}」✓ 你的称呼：${consumed.externalUser.name}。\n现在可以直接在项目「${project.name}」的群里说「XX打卡」（不用@我），或 @我 说「XX打卡 / 今天跳过 XX」；说「登记进展：…」可记录进展。发 /help 看你能做什么。`,
      { intent: 'join', result: 'bound' },
    )
  }
  if (consumed.reason === 'already') {
    return reply(`你已是项目「${project.name}」的外部用户（称呼：${consumed.externalUser.name}），无需重复加入。`, { intent: 'join', result: 'bound' })
  }
  if (consumed.reason === 'member') return reply('你已是系统成员，无需加入。', { intent: 'join', result: 'replied' })
  if (consumed.reason === 'closed') {
    return reply(`项目「${project?.name ?? ''}」已结项或取消，邀请码失效。`, { intent: 'join', result: 'guidance' })
  }
  return reply('邀请码无效、已过期或已被停用，请向项目牵头人重新索取。', { intent: 'join', result: 'guidance' })
}

async function slashNew(db, env, reply) {
  // S20-14（web 同构，v0.25 S24-6）：开新话题——落水位线立即清空当前会话上下文（append-only，审计行不删）
  if (!env.member) {
    return reply('还未识别你的飞书账号，暂时没有对话记忆可清空。请先在系统 web 端登录生成飞书绑定码，再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'context', result: 'guidance' })
  }
  db.prepare('INSERT INTO bot_context_resets (platform, chat_id, member_id, message_id, cleared_at) VALUES (?, ?, ?, ?, ?)')
    .run(env.platform, env.chatId || '', env.member.id, env.messageId || null, Date.now())
  return reply('已开启新话题：我不再引用此前的对话（之前的登记与提议不受影响）。', { memberId: env.member.id, intent: 'context', result: 'reset' })
}

// —— 今日晨报（S28）：定域由会话决定——专题群=本群项目，其余=全部在跑项目 ——

function morningScopeProjectId(db, env) {
  if (env.chatType !== 'group') return null
  const ch = db.prepare('SELECT channel_type, project_id FROM channels WHERE platform = ? AND group_key = ?').get(env.platform, env.chatId)
  return ch?.channel_type === 'dedicated' ? ch.project_id : null
}

async function slashMorning(db, env, reply) {
  if (!env.member) {
    return reply('还未识别你的飞书账号。请先在系统 web 端登录生成飞书绑定码（10 分钟内有效），再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'morning', result: 'guidance' })
  }
  try {
    const r = morningReport(db, { projectId: morningScopeProjectId(db, env) })
    // S45：structured 随 reply 透传——IM 适配器渲染消息卡片；web reply 忽略该字段，仍收纯文本（双入口契约）
    return reply(r.text, { memberId: env.member.id, intent: 'morning', result: 'replied', structured: { kind: 'morning', data: r } })
  } catch (e) {
    return reply(`晨报生成失败：${e.message}`, { memberId: env.member.id, intent: 'morning', result: 'error' })
  }
}

// S20-17（v0.34）任务盘点：定域与晨报同构——专题群=本群项目全部未完任务（未分配置顶），其余=全部在跑项目的未分配任务
async function slashTasks(db, env, reply) {
  if (!env.member) {
    return reply('还未识别你的飞书账号。请先在系统 web 端登录生成飞书绑定码（10 分钟内有效），再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'tasks', result: 'guidance' })
  }
  try {
    const r = tasksInventory(db, { projectId: morningScopeProjectId(db, env) })
    return reply(r.text, { memberId: env.member.id, intent: 'tasks', result: 'replied', structured: { kind: 'tasks', data: r } })
  } catch (e) {
    return reply(`任务盘点生成失败：${e.message}`, { memberId: env.member.id, intent: 'tasks', result: 'error' })
  }
}

// —— S53（v0.58，K36）高频问询确定性斜杠：/my /week /risk（零 LLM、不占限额、未配置也可用） ——

async function slashMy(db, env, reply) {
  if (!env.member) {
    return reply('还未识别你的飞书账号。请先在系统 web 端登录生成飞书绑定码（10 分钟内有效），再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'my', result: 'guidance' })
  }
  try {
    const r = myWork(db, env.member.id)
    return reply(r.text, { memberId: env.member.id, intent: 'my', result: 'replied' })
  } catch (e) {
    return reply(`生成失败：${e.message}`, { memberId: env.member.id, intent: 'my', result: 'error' })
  }
}

async function slashWeek(db, env, reply) {
  if (!env.member) {
    return reply('还未识别你的飞书账号。请先在系统 web 端登录生成飞书绑定码（10 分钟内有效），再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'week', result: 'guidance' })
  }
  try {
    const r = weekAhead(db, { projectId: morningScopeProjectId(db, env) })
    return reply(r.text, { memberId: env.member.id, intent: 'week', result: 'replied' })
  } catch (e) {
    return reply(`生成失败：${e.message}`, { memberId: env.member.id, intent: 'week', result: 'error' })
  }
}

async function slashRisk(db, env, reply) {
  if (!env.member) {
    return reply('还未识别你的飞书账号。请先在系统 web 端登录生成飞书绑定码（10 分钟内有效），再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'risk', result: 'guidance' })
  }
  try {
    const r = riskBoard(db)
    return reply(r.text, { memberId: env.member.id, intent: 'risk', result: 'replied' })
  } catch (e) {
    return reply(`生成失败：${e.message}`, { memberId: env.member.id, intent: 'risk', result: 'error' })
  }
}

// S70（v0.82，K66）：新群快速立项——零 LLM 斜杠（先于未登记群开关/限额/LLM 配置分发）：
// 项目名=群名、牵头人=发起人、类型=参数 → projects.quickCreateTypeCode → 拒绝列候选。
async function slashInit(db, env, reply) {
  if (!env.member) {
    return reply('还未识别你的飞书账号。请先在系统 web 端登录生成飞书绑定码（10 分钟内有效），再私聊我发送 /bind <绑定码> 完成绑定。', { intent: 'init', result: 'guidance' })
  }
  if (env.chatType !== 'group') {
    return reply('快速立项只在群聊里可用——在新项目群里 @我 发 /init [类型码]。', { memberId: env.member.id, intent: 'init', result: 'replied' })
  }
  const typeCode = env.args.trim().split(/\s+/)[0] || undefined
  const r = await runQuickCreate(db, { typeCode }, { member: env.member, evt: env.evt, platform: env.platform })
  return reply(r.text, { memberId: env.member.id, intent: 'init', result: r.result || 'replied' })
}

const SLASH_COMMANDS = {
  '/bind': { surfaces: ['im'], run: slashBind },
  '/join': { surfaces: ['im'], aliases: ['/加入'], run: slashJoin }, // S82 外部用户邀请码加入（成员 /bind 之外的平行通道）
  '/new': { surfaces: ['im', 'web'], aliases: ['/clear'], run: slashNew },
  '/init': { surfaces: ['im'], aliases: ['/立项', '/快速立项'], run: slashInit }, // S70 快速立项
  '/morning': { surfaces: ['im', 'web'], aliases: ['/晨报', '/today'], run: slashMorning },
  '/tasks': { surfaces: ['im', 'web'], aliases: ['/任务', '/盘点'], run: slashTasks },
  '/my': { surfaces: ['im', 'web'], aliases: ['/我的'], run: slashMy }, // S53
  '/week': { surfaces: ['im', 'web'], aliases: ['/本周'], run: slashWeek }, // S53
  '/risk': { surfaces: ['im', 'web'], aliases: ['/风险'], run: slashRisk }, // S53
  '/help': {
    surfaces: ['im', 'web'],
    run: (db, env, reply) => {
      const text = helpText(env.surface, { external: Boolean(env.external || env.externalBound), scoped: env.scopeProjectId != null, bindMode: Boolean(env.bindMode) })
      // S88：未登记外部群附本群 chat_id——供牵头人 / 管理员改走网页项目页「绑定渠道」手填
      const chatIdLine = env.bindMode && env.chatType === 'group' ? `\n本群 chat_id：${env.chatId}（也可在网页项目页「绑定渠道」填入）` : ''
      return reply(text + chatIdLine, { memberId: env.member?.id, intent: 'help', result: 'replied' })
    },
  },
}

// S88（K93）：登记模式（未登记外部群·成员）可用的斜杠命令；其余回登记引导（不进成员处理器、不查库）
const BIND_MODE_SLASHES = new Set(['/init', '/help', '/new'])
const BIND_MODE_GUIDE = '本群是尚未登记的外部群：登记前只支持 /init（快速立项）、/new、/help。请该项目牵头人或系统管理员 @我 说「这是 XX 项目的群」登记为项目专题群，之后即可使用其余命令。'
// S88（K93）：外部专题群成员不提供的跨项目视图命令
const SCOPED_DENIED_SLASHES = new Set(['/my', '/risk'])

/** 斜杠分发：确定性文法（绑定码等凭据不进 LLM）；不认识的命令回提示 + 本面能力清单。文本出口经 reply 投递。 */
export async function runSlash(db, env, reply) {
  const parts = env.text.split(/\s+/)
  const cmd = parts[0].toLowerCase()
  const entry = Object.entries(SLASH_COMMANDS).find(([name, spec]) => name === cmd || spec.aliases?.includes(cmd))
  const externalView = { external: Boolean(env.external || env.externalBound), scoped: env.scopeProjectId != null, bindMode: Boolean(env.bindMode) }
  if (entry && !entry[1].surfaces.includes(env.surface)) {
    return reply(`命令 ${cmd} 在本入口不可用。${helpText(env.surface, externalView)}`, { memberId: env.member?.id, intent: 'help', result: 'replied' })
  }
  if (!entry) {
    return reply(`不认识的命令 ${cmd}。${helpText(env.surface, externalView)}`, { memberId: env.member?.id, intent: 'help', result: 'replied' })
  }
  // S82：项目外部用户只开放 /join 与 /help——成员斜杠（/my /morning /init …）不进其处理器（否则会回成员绑定引导）
  if (env.external && !env.member && entry[0] !== '/join' && entry[0] !== '/help') {
    return reply(`外部用户仅支持打卡与登记进展（自然语言 @我 即可），命令 ${cmd} 不可用。发 /help 看你能做什么。`, { intent: cmd, result: 'refused_permission' })
  }
  // S88：未登记外部群成员（登记模式）只开 /init /help /new——其余命令没有读能力可支撑，回登记引导
  if (env.bindMode && !BIND_MODE_SLASHES.has(entry[0])) {
    return reply(BIND_MODE_GUIDE, { memberId: env.member?.id, intent: cmd, result: 'replied' })
  }
  // S88：外部专题群成员——/my /risk 是跨项目视图（个人全部项目 / 全局风险板），外部群里不提供
  if (env.scopeProjectId != null && SCOPED_DENIED_SLASHES.has(entry[0])) {
    return reply('外部群不提供跨项目视图（/my、/risk）——请到内部群或网页查看。', { memberId: env.member?.id, intent: cmd, result: 'refused_permission' })
  }
  return entry[1].run(db, { ...env, args: parts.slice(1).join(' ') }, reply)
}

// —— 每日限额（北京日）：各面只计自己（v0.25 口径对称）——IM 面计 platform != 'web'，web 面计 platform='web' ——

export function countDailyCommands(db, memberId, surface, { now = Date.now() } = {}) {
  const scope = surface === 'web' ? "AND platform = 'web'" : "AND platform != 'web'"
  return db.prepare(
    `SELECT COUNT(*) AS n FROM bot_commands WHERE member_id = ? AND kind = 'command' AND created_at >= ? ${scope}`
  ).get(memberId, bjDayStartMs(now)).n
}

/** S82：外部用户每日限额——无 member_id，按平台账号（sender_open_id）计 IM 面，限额与成员同值。 */
export function countDailyExternalCommands(db, platform, openId, { now = Date.now() } = {}) {
  return db.prepare(
    `SELECT COUNT(*) AS n FROM bot_commands WHERE platform = ? AND sender_open_id = ? AND kind = 'command' AND created_at >= ?`
  ).get(platform, openId, bjDayStartMs(now)).n
}

export function quotaLimit(db, surface) {
  return surface === 'web'
    ? getSetting(db, 'chat').quotaPerDay
    : getSetting(db, 'im.feishu').commandQuotaPerDay
}

const noLlmText = (surface) => surface === 'web'
  ? '系统未配置 LLM，AI 助手暂不可用。管理员可在配置台「外部依赖 → LLM」配置任一类别（DeepSeek / GLM 国内 Coding Plan）后再来。'
  : '系统未配置 LLM，自然语言指令暂不可用（管理员可在配置台填写 DeepSeek 参数）。可用命令：/help'

// —— 工具执行器（读自由写收敛；两入口共用，此前在两个编排层逐字重复） ——

// S82（v0.97，K85）：外部用户工具白名单（代码层，不依赖提示词）——读仅 inventory / brief（定域到绑定项目，S88 加 brief），
// 写仅 checkin_task / record_event（tools.runWriteTool 二次把守 + 项目强制定域）；其余读工具一律回「不可用」说明，
// 其余写类型返回 refused 回执（不执行）。模型被诱导输出这些动作也不会产生任何副作用。
const EXTERNAL_DENIED_READ = '外部用户不可用该动作：你只能查看本项目任务清单（inventory）与项目 Brief、打卡（checkin_task）与登记进展（record_event）。请如实告知用户该操作仅项目成员可用。'
const EXTERNAL_WRITE_KINDS = new Set(['checkin_task', 'record_event'])
// S88（K93）：未登记外部群成员「登记模式」——零读工具，写仅登记 / 快速立项；越界动作回说明（不执行）
const BIND_MODE_WRITE_KINDS = new Set(['bind_channel', 'quick_create_project'])
const BIND_MODE_DENIED = '本群是尚未登记的外部群：只能把本群登记为已有项目的专题群（bind_channel）或快速立项（quick_create_project），该动作不可用。请如实告知用户本群尚未登记。'
// S88（K93）：外部专题群成员「项目内收口」——全库 SQL / 指标不可用；brief / inventory / morning 强制或校验本群项目
const SCOPED_DENIED_READ = '外部群不可用该动作：本群含其他公司成员，不能跑全库 SQL 或全局指标——只能看本群项目（brief / inventory / morning）。请如实告知用户，跨项目查询请到内部群或网页。'
const SCOPED_READ_KINDS = new Set(['brief', 'inventory', 'morning'])

export function makeExecTool(db, env, { llm, sqlLog = [], fetchChat, push, botSecret } = {}) {
  return async (parsed) => {
    if (env.external && !env.member) {
      if (parsed.action === 'inventory') {
        try {
          return tasksInventory(db, { projectId: env.external.projectId }).text.slice(0, 4000)
        } catch (e) {
          return `任务盘点失败：${e.message}`
        }
      }
      if (parsed.action === 'brief') { // S88：外部用户读能力加项目 Brief——强制定域绑定项目，显式给了别的 projectId 也忽略
        try {
          return JSON.stringify(runBriefTool(db, env.external.projectId)).slice(0, 6000)
        } catch (e) {
          return `Brief 失败：${e.message}`
        }
      }
      if (parsed.action === 'query' || parsed.action === 'metric' || parsed.action === 'morning' || parsed.action === 'recent_chat' || parsed.action === 'minutes') {
        return EXTERNAL_DENIED_READ
      }
      if (parsed.action === 'write') {
        if (!EXTERNAL_WRITE_KINDS.has(parsed.kind)) {
          return { type: 'refused', text: '外部用户仅支持打卡与登记进展，该操作不可用（仅项目成员可用）。', result: 'refused_permission' }
        }
        return runWriteTool(db, { kind: parsed.kind, payload: parsed.payload }, {
          member: null, external: env.external, evt: env.evt, sourcePlatform: env.platform,
        })
      }
      return '未知动作'
    }
    // S88 登记模式（未登记外部群·成员）：工具白名单只有两类写，任何读动作与其余写类型一律回说明——模型被诱导也无数据可泄。
    //      注意写动作在 agent 循环里即终止、工具返回值直接作回执，故拒绝写必须返回结构化 refused（字符串会被当成「操作完成」）
    if (env.bindMode) {
      if (parsed.action === 'write') {
        if (!BIND_MODE_WRITE_KINDS.has(parsed.kind)) return { type: 'refused', text: BIND_MODE_DENIED, result: 'refused_permission' }
        return runWriteTool(db, { kind: parsed.kind, payload: parsed.payload }, {
          member: env.member, evt: env.evt, llm, sourcePlatform: env.platform,
        })
      }
      return BIND_MODE_DENIED
    }
    // S88 收口模式（外部专题群·成员）：全库 SQL / 指标不可用；brief / inventory / morning 显式指向他项目即拒绝，否则强制本群项目。
    //      写类型的项目作用域在 tools.runWriteTool 的 scopeWriteGuard 把守（ctx.scopeProjectId）
    if (env.scopeProjectId != null) {
      if (parsed.action === 'query' || parsed.action === 'metric') return SCOPED_DENIED_READ
      if (SCOPED_READ_KINDS.has(parsed.action)) {
        if (parsed.projectId !== undefined && parsed.projectId !== null && Number(parsed.projectId) !== Number(env.scopeProjectId)) {
          return `外部群里只能查看本群项目（id=${env.scopeProjectId}）的数据，已拒绝跨项目读取。请如实告知用户，其他项目请到内部群或网页查看。`
        }
        parsed = { ...parsed, projectId: env.scopeProjectId }
      }
    }
    if (parsed.action === 'query') {
      try {
        const r = runQueryTool(db, parsed.sql)
        sqlLog.push(String(parsed.sql).slice(0, 500))
        return `${JSON.stringify(r.rows).slice(0, 4000)}（${r.count} 行${r.truncated ? '，已截断' : ''}）`
      } catch (e) {
        return `查询失败：${e.message}（修正 SQL 重试，或基于已有信息 reply）`
      }
    }
    if (parsed.action === 'metric') {
      try {
        return JSON.stringify(runMetricTool(db, parsed.id, parsed.params)).slice(0, 4000)
      } catch (e) {
        return `指标失败：${e.message}`
      }
    }
    if (parsed.action === 'recent_chat') {
      try {
        return await runRecentChatTool(db, env, { fetchChat, limit: parsed.limit })
      } catch (e) {
        return `recent_chat 失败：${e.message}（可改用 query 查已抽取事件，或让用户直接复述讨论结论）`
      }
    }
    if (parsed.action === 'minutes') { // S54：群讨论纪要拉取（仅专题群；计入查询限额）
      try {
        return await runMinutesTool(db, env, { fetchChat, limit: parsed.limit, hours: parsed.hours })
      } catch (e) {
        return `minutes 失败：${e.message}`
      }
    }
    if (parsed.action === 'brief') {
      try {
        return JSON.stringify(runBriefTool(db, parsed.projectId)).slice(0, 6000)
      } catch (e) {
        return `Brief 失败：${e.message}（先 query 确认项目 id）`
      }
    }
    if (parsed.action === 'inventory') { // S20-24（v0.96.2，K83）：NL 列任务 → 确定性统一格式（定域同晨报）
      try {
        const projectId = parsed.projectId !== undefined && parsed.projectId !== null ? Number(parsed.projectId) : morningScopeProjectId(db, env)
        return tasksInventory(db, { projectId }).text.slice(0, 4000)
      } catch (e) {
        return `任务盘点失败：${e.message}（先 query 确认项目 id，或基于已有信息 reply）`
      }
    }
    if (parsed.action === 'morning') {
      try {
        // 定域：显式 projectId 优先，其次会话上下文（专题群=本群项目，其余=全部在跑项目）
        const projectId = parsed.projectId !== undefined && parsed.projectId !== null ? Number(parsed.projectId) : morningScopeProjectId(db, env)
        return morningReport(db, { projectId }).text.slice(0, 6000)
      } catch (e) {
        return `晨报失败：${e.message}`
      }
    }
    if (parsed.action === 'write') {
      // S64：push/botSecret 仅 IM 适配器注入（web 会话无——init_assign 等异步回推工具据此判面）
      // S88：scopeProjectId——外部专题群成员的项目内收口作用域（tools.runWriteTool 据此把守，内部群为 null 不生效）
      return runWriteTool(db, { kind: parsed.kind, payload: parsed.payload }, {
        member: env.member, evt: env.evt, llm, sourcePlatform: env.platform, push, botSecret, scopeProjectId: env.scopeProjectId ?? null,
      })
    }
    return '未知动作'
  }
}

// —— 主入口：统一会话管线 ——

/**
 * @param {object} env   会话信封 { surface:'im'|'web', platform, chatId, chatType, member, channel?, external?(S82 外部用户),
 *                       scopeProjectId?(S88 外部专题群成员收口作用域), bindMode?(S88 未登记外部群成员登记模式),
 *                       text, ts, messageId?, senderOpenId?, evt?(原始 IM 事件，写工具取快照/引用) }
 * @param {object} opts  { llm(测试注入), history(适配器装配的多轮上下文), reply(text,patch)→Promise,
 *                       systemPrompt(字符串), detailExtra(适配器附加审计细节，如 historyDegraded),
 *                       fetchChat?(S20-18 recent_chat 的消息拉取注入，缺省用平台连接器),
 *                       onLlmStart?(S20-19 慢路径开始回调——限额/LLM 检查通过后、进循环前，飞书私聊占位反馈用) }
 * @returns 文本出口（斜杠/限额/降级/答复/写回执）经 opts.reply 投递并透传其返回值；
 *          卡片出口返回 { type:'card', writeResult, llmCalls, detail }，由适配器渲染（飞书发卡、web 页面按钮）。
 */
export async function runConversation(db, env, opts = {}) {
  // ① 斜杠命令：确定性文法，零 LLM 成本（限额与 LLM 未配置不影响）
  if (env.text.startsWith('/')) return await runSlash(db, env, opts.reply)

  // ② 每日限额（北京日，各面只计自己）；S82：外部用户无 member_id，按平台账号计、限额与成员同值
  const limit = quotaLimit(db, env.surface)
  const actor = env.member ? { memberId: env.member.id } : {}
  const used = env.member
    ? countDailyCommands(db, env.member.id, env.surface)
    : countDailyExternalCommands(db, env.platform, env.senderOpenId)
  if (used > limit) {
    return await opts.reply(`今天的指令额度（${limit} 条）已用完，明天再来找我吧。`, { ...actor, intent: 'gate', result: 'refused_quota' })
  }

  // ③ LLM 解析（未配置降级指引，斜杠命令已在上一步先行可用）；S47：对话面用途记账 purpose=chat
  const llm = getLlm(db, opts.llm, { purpose: 'chat' })
  if (!llm) return await opts.reply(noLlmText(env.surface), { ...actor, intent: 'gate', result: 'no_llm' })

  // ③b S20-19 慢路径开始：适配器回调（飞书私聊发「正在处理」占位）——毫秒级出口（斜杠/限额/未配置）
  //     都不会走到这里；回调抛错吞掉，不阻塞主链路（占位是纯投递层 UX）
  if (opts.onLlmStart) {
    try { await opts.onLlmStart() } catch { /* 占位发送失败降级为无占位 */ }
  }

  // ④ 有界循环（读自由写收敛；写即终止）
  const sqlLog = []
  const out = await runAgentLoop({
    llm,
    systemPrompt: opts.systemPrompt,
    userText: opts.userText ?? env.text, // S78：IM 适配器传入并入引用段后的用户文本（斜杠已在上游用纯正文分发）
    history: opts.history ?? [],
    execTool: makeExecTool(db, env, { llm, sqlLog, fetchChat: opts.fetchChat, push: opts.push, botSecret: opts.botSecret }),
  })
  const detail = { turns: out.turns, queries: out.queries, sql: sqlLog, history: (opts.history ?? []).length, ...(opts.detailExtra ?? {}) }

  if (out.kind === 'reply') {
    return await opts.reply(out.text || '（空回复）', { ...actor, intent: 'reply', result: out.result, llmCalls: out.turns, detail })
  }
  const w = out.writeResult
  if (w?.type === 'card') return { type: 'card', writeResult: w, llmCalls: out.turns, detail }
  return await opts.reply(w?.text || '操作完成。', {
    ...actor, intent: `write:${w?.type ?? '?'}`, result: w?.result || 'replied', llmCalls: out.turns, detail, writeKind: w?.type,
  })
}
