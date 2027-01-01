// @vitest-environment jsdom
// 前端冒烟（engineering-standards §3：组件测试不设标准层，仅冒烟）
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react'
import Login from './pages/Login'
import App from './App'
import Dashboard from './pages/Dashboard'
import Admin from './pages/Admin'
import Chat from './pages/Chat'
import Projects from './pages/Projects'
import ProjectDetail from './pages/ProjectDetail'
import MyTasks from './pages/MyTasks'
import { bjToday } from './fmt'
import type { MyTasksBoard } from './types'
import { StoreProvider } from './store'

const loginFetch = vi.fn(async () =>
  new Response(JSON.stringify({ member: { id: 1, name: '甲', role: 'admin' } }), { status: 200 })
)

beforeEach(() => {
  cleanup()
  loginFetch.mockClear()
  globalThis.fetch = loginFetch as unknown as typeof fetch
})

describe('前端冒烟', () => {
  it('Login 渲染编辑化品牌封面与表单，按钮在填写前禁用', () => {
    render(<Login onLogin={async () => {}} />)
    expect(screen.getAllByText('项目大脑').length).toBeGreaterThan(0)
    expect(screen.getByTestId('login-cover')).toBeTruthy()
    expect(screen.getAllByRole('textbox').length).toBe(1)
    expect((screen.getByRole('button', { name: '登录' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('填写后提交：调用登录接口并触发 onLogin', async () => {
    const onLogin = vi.fn(async () => {})
    const { container } = render(<Login onLogin={onLogin} />)
    const inputs = container.querySelectorAll('input')
    fireEvent.change(inputs[0], { target: { value: 'admin' } })
    fireEvent.change(inputs[1], { target: { value: 'secret-1' } })
    const btn = screen.getByRole('button', { name: '登录' }) as HTMLButtonElement
    expect(btn.disabled).toBe(false)
    fireEvent.click(btn)
    await waitFor(() => expect(onLogin).toHaveBeenCalledTimes(1))
    expect(loginFetch).toHaveBeenCalledWith('/api/v1/auth/login', expect.objectContaining({ method: 'POST' }))
  })
})

// 移动端响应式冒烟（PRD §7.1：<768px 顶栏+抽屉导航 / 配置台分区横排 / AI 助手会话选择条）
// jsdom 不做真实断点渲染，这里断言移动端专用结构存在且可交互（删掉移动端 UI 即红）
// jsdom 未实现 scrollIntoView（Chat 挂载即触发），stub 掉
beforeAll(() => { Element.prototype.scrollIntoView = vi.fn() })

describe('移动端响应式冒烟', () => {
  it('App：菜单按钮打开抽屉导航，含全部顶级入口，点击跳转后抽屉关闭', async () => {
    location.hash = '#/dashboard'
    render(<StoreProvider><App /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: '打开菜单' }))
    const drawer = screen.getByRole('navigation', { name: '移动导航' })
    for (const label of ['全局看板', '项目列表', 'AI 助手', '配置台']) {
      expect(within(drawer).getByRole('link', { name: label })).toBeTruthy()
    }
    fireEvent.click(within(drawer).getByRole('link', { name: '配置台' }))
    await waitFor(() => expect(screen.queryByRole('navigation', { name: '移动导航' })).toBeNull())
  })

  it('App：非管理员抽屉不含配置台入口', async () => {
    location.hash = '#/dashboard'
    const meFetch = vi.fn(async () =>
      new Response(JSON.stringify({ member: { id: 2, name: '乙', role: 'member' } }), { status: 200 }))
    globalThis.fetch = meFetch as unknown as typeof fetch
    render(<StoreProvider><App /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: '打开菜单' }))
    const drawer = screen.getByRole('navigation', { name: '移动导航' })
    expect(within(drawer).queryByRole('link', { name: '配置台' })).toBeNull()
  })

  it('Admin：分区菜单在移动端以横排胶囊呈现（四个分区齐全）', () => {
    location.hash = '#/admin'
    render(<StoreProvider><Admin /></StoreProvider>)
    const bar = document.querySelector('[data-nav="admin-sections"]')
    expect(bar).toBeTruthy()
    for (const label of ['项目管理', '用户管理', '外部依赖', '运维诊断']) {
      expect(within(bar as HTMLElement).getByRole('link', { name: label })).toBeTruthy()
    }
  })

  // S20-12（v0.22）：机器人参数配置台可视化——开关/限额入口齐全，删掉即红；S20-13（v0.23）：多轮记忆参数
  it('Admin：飞书配置含机器人开关/未登记群开关/每日限额（S20-12）', async () => {
    location.hash = '#/admin/integrations/feishu'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      member: { id: 1, name: '甲', role: 'admin' },
      'im.feishu': { appId: 'cli_x', appSecret: '', botEnabled: false, answerUnregisteredGroups: true, commandQuotaPerDay: 50, contextTurns: 8, contextIdleMinutes: 120 },
      calendar: {},
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="integrations" tab="feishu" /></StoreProvider>)
    expect((await screen.findByLabelText(/机器人指令通道（私聊\/群@）/) as HTMLInputElement).checked).toBe(false)
    expect((screen.getByLabelText(/未登记群也响应问答/) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText(/每成员每日指令限额/) as HTMLInputElement).value).toBe('50')
    expect((screen.getByLabelText(/多轮记忆条数/) as HTMLInputElement).value).toBe('8')
    expect((screen.getByLabelText(/空闲开新话题（分钟）/) as HTMLInputElement).value).toBe('120')
    expect(screen.getByText(/保存即热生效/)).toBeTruthy()
  })

  // S34（v0.35）：数据库异地备份配置卡——存储字段 + 三按钮齐全，删掉即红
  it('Admin：数据库备份配置卡（S34）——endpoint/bucket/保留份数 + 测试连接/立即备份按钮', async () => {
    location.hash = '#/admin/ops/backup'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      backup: { endpoint: '', region: '', bucket: '', accessKeyId: '', secretAccessKey: '', prefix: 'backups/', pathStyle: false, keepCount: 30 },
      scheduler: { backupCron: '30 3 * * *', backupEnabled: true },
      history: [],
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="ops" tab="backup" /></StoreProvider>)
    expect((await screen.findByLabelText(/S3 兼容端点/)) as HTMLInputElement).toBeTruthy()
    expect((screen.getByLabelText(/Bucket/) as HTMLInputElement).value).toBe('')
    expect((screen.getByLabelText(/云端保留份数（1~365，超出删最旧）/) as HTMLInputElement).value).toBe('30')
    expect(screen.getByRole('button', { name: /测试连接（当前表单值，可先测后存）/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: '立即备份' })).toBeTruthy()
    expect(screen.getByText(/30 3 \* \* \*/)).toBeTruthy() // 定时状态行回显 cron
  })

  // S67（v0.75，K53）：配置台「定时任务」集中页——全部 7 项任务 cron+开关一页纵览（含 S68 新增晨报），
  // 纯提醒发送门槛 fireAfterHour 同页收口；「项目管理→阈值与推送」不再承载调度卡
  it('Admin：定时任务页集中呈现全部调度任务（S67-1，含每日项目群晨报）与提醒门槛', async () => {
    location.hash = '#/admin/scheduler/tasks'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      member: { id: 1, name: '甲', role: 'admin' },
      scheduler: {
        extractionCron: '0 * * * *', extractionEnabled: true,
        alertCron: '*/15 * * * *', alertEnabled: true,
        reportCron: '0 18 * * *', reportEnabled: true,
        morningCron: '30 9 * * *', morningEnabled: true,
        calendarSyncCron: '*/30 * * * *', calendarSyncEnabled: true,
        backupCron: '30 3 * * *', backupEnabled: true,
        digestCron: '0 9 * * 1', digestEnabled: true,
      },
      reminder: { fireAfterHour: 9 },
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="scheduler" tab="tasks" /></StoreProvider>)
    const bar = document.querySelector('[data-nav="admin-sections"]')
    expect(within(bar as HTMLElement).getByRole('link', { name: '定时任务' })).toBeTruthy()
    await screen.findByText('信息更新对齐')
    for (const label of ['预警提醒', '日报提醒', '每日项目群晨报', '项目日历同步', '数据库备份', '每周梳理与周报']) {
      expect(screen.getByText(label)).toBeTruthy()
    }
    expect((await screen.findByLabelText(/每日项目群晨报/) as HTMLInputElement).value).toBe('30 9 * * *')
    expect((screen.getByLabelText(/信息更新对齐/) as HTMLInputElement).value).toBe('0 * * * *')
    expect((screen.getByLabelText(/纯提醒发送门槛（北京时，0~23）/) as HTMLInputElement).value).toBe('9')
    expect(screen.getByRole('button', { name: '保存' })).toBeTruthy()
  })

  it('Admin：项目管理→阈值与推送不再含调度卡（S67，调度已迁独立页）', async () => {
    location.hash = '#/admin/project/params'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      member: { id: 1, name: '甲', role: 'admin' },
      thresholds: { silentDays: 7, keypersonMaxProjects: 3, suggestTimeoutHours: 48, routingConfidence: 0.6 },
      chat: { quotaPerDay: 50 },
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="project" tab="params" /></StoreProvider>)
    await screen.findByText(/保存阈值/)
    expect(screen.queryByText(/大脑调度/)).toBeNull()
    expect(screen.queryByLabelText(/每日项目群晨报/)).toBeNull()
  })

  // S77（v0.90，K77）：快速立项 Tab——默认类型下拉 + 新群默认成员勾选（仅绑飞书在职成员），保存落 projects 设置
  it('Admin：项目管理→快速立项——默认类型 + 新群默认成员勾选（S77，仅绑飞书成员可选）', async () => {
    location.hash = '#/admin/project/quick-create'
    const sFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/members') && !url.includes('/digest')) {
        return new Response(JSON.stringify({ members: [
          { id: 2, name: '张三', feishuId: 'fs_zhang', status: 'active' },
          { id: 3, name: '李四', feishuId: 'fs_li', status: 'active' },
          { id: 4, name: '王五', feishuId: null, status: 'active' }, // 未绑飞书——不出现
          { id: 5, name: '离职者', feishuId: 'fs_gone', status: 'offboarded' }, // 离职——不出现
        ] }), { status: 200 })
      }
      if (url.includes('/api/v1/project-types')) {
        return new Response(JSON.stringify({ types: [{ id: 1, code: 'lianmai_365', name: '365连麦', status: 'active' }] }), { status: 200 })
      }
      if (url.includes('/api/v1/admin/settings/projects')) return new Response('{}', { status: 200 })
      return new Response(JSON.stringify({
        member: { id: 1, name: '甲', role: 'admin' },
        projects: { quickCreateTypeCode: 'lianmai_365', quickCreateDefaultMembers: [2] },
      }), { status: 200 })
    })
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="project" tab="quick-create" /></StoreProvider>)
    expect((await screen.findByLabelText('默认成员 张三') as HTMLInputElement).checked).toBe(true)
    expect((screen.getByLabelText('默认成员 李四') as HTMLInputElement).checked).toBe(false)
    expect(screen.queryByLabelText('默认成员 王五')).toBeNull() // 未绑飞书不可选
    expect(screen.queryByText('离职者')).toBeNull()
    expect((screen.getByLabelText('快速立项默认类型') as HTMLSelectElement).value).toBe('lianmai_365')
    // 勾选李四 → 保存：payload 携 [2,3]
    fireEvent.click(screen.getByLabelText('默认成员 李四'))
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => {
      const calls = sFetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit?]>
      const call = calls.find(([u]) => String(u).includes('/api/v1/admin/settings/projects'))
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call?.[1]?.body)).quickCreateDefaultMembers).toEqual([2, 3])
    })
  })

  // S40-4（v0.43）：LLM 卡片可编辑超时——默认 120s（K22：GLM 大 JSON 实测约 117s），删掉即红
  it('Admin：LLM 配置卡含超时编辑字段（S40-4，默认 120s）', async () => {
    location.hash = '#/admin/integrations/llm'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      member: { id: 1, name: '甲', role: 'admin' },
      llm: { provider: 'deepseek', deepseek: { apiKey: '', baseUrl: '', model: '' }, 'glm-coding': { apiKey: '', baseUrl: '', model: '' }, timeoutMs: 120000 },
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="integrations" tab="llm" /></StoreProvider>)
    expect(((await screen.findByLabelText(/超时（秒/)) as HTMLInputElement).value).toBe('120')
  })

  it('Chat：移动端会话选择条列出全部会话并可新建', async () => {
    location.hash = '#/chat'
    const chatFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/chat/sessions/1/messages')) return new Response(JSON.stringify({ messages: [] }), { status: 200 })
      return new Response(JSON.stringify({
        sessions: [
          { id: 1, title: '会话一', created_at: 1, updated_at: 1 },
          { id: 2, title: '会话二', created_at: 2, updated_at: 2 },
        ],
      }), { status: 200 })
    })
    globalThis.fetch = chatFetch as unknown as typeof fetch
    render(<StoreProvider><Chat /></StoreProvider>)
    const select = await waitFor(() => {
      const el = document.querySelector('[data-nav="chat-sessions"]') as HTMLSelectElement | null
      expect(el).toBeTruthy()
      return el!
    })
    expect(within(select).getAllByRole('option').length).toBe(2)
    expect(within(select.parentElement as HTMLElement).getByRole('button', { name: '＋ 新会话' })).toBeTruthy()
  })
})

describe('S5 全局看板编辑化总览', () => {
  it('S5-4: 品牌页首、主指标区与在跑项目索引区齐全', async () => {
    const dashboardFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      const data = url.startsWith('/api/v1/auth/me')
        ? { member: { id: 1, name: '甲', role: 'admin' } }
        : url.startsWith('/api/v1/projects') ? { projects: [] } : { rows: [] }
      return new Response(JSON.stringify(data), { status: 200 })
    })
    globalThis.fetch = dashboardFetch as unknown as typeof fetch
    render(<StoreProvider><Dashboard /></StoreProvider>)
    expect(await screen.findByTestId('dashboard-masthead')).toBeTruthy()
    expect(screen.getByTestId('dashboard-metrics')).toBeTruthy()
    expect(screen.getByTestId('project-index')).toBeTruthy()
  })
})

// PRD S30（v0.29）— 项目组合页冒烟：四视图 + 日期文案四式 + 未排期沉底 + 甘特形态。
// jsdom 不量像素，断言结构契约（data-testid 锚点）；坐标正确性由 src/gantt.test.ts 纯函数锁定。
// v0.79（S30-6/S30-7）：默认仅取进行中 + 服务端查询/分页——mock 镜像服务端契约（status/q/priority/
// unscheduled/overdue 过滤、sort=delivery 排序、page/pageSize 切片、total/facets 响应）。
describe('S30 项目组合页（v0.29）', () => {
  const P = (id: number, over: Record<string, unknown>) => ({
    id, name: `项目${id}`, templateCode: 'custom', typeName: '软件交付',
    status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
    planStartDate: null, planEndDate: null, daysToDelivery: null,
    overdueTasks: 0, silentDays: null, lastEventAt: null, updatedAt: 1759000000000,
    createdAt: Date.parse('2026-08-08T10:00:00+08:00'), // 显式 +08:00 偏移定锚北京日历日 2026-08-08（K16：禁日期-only 反解）
    tasksTotal: 0, tasksDone: 0, ...over,
  })
  // P1 双端 / P2 只有交付 / P3 只有开始（high）/ P4 全空 / P5 已结项（有日期）/ P6 已取消（全空）
  const projectsFixture = [
    P(1, { name: '全排期项目', planStartDate: '2026-09-01', planEndDate: '2026-10-15', daysToDelivery: 13 }),
    P(2, { name: '只有交付项目', leadMemberId: 1, leadName: '张三', priority: 'low', planEndDate: '2026-11-01', daysToDelivery: 30 }),
    P(3, { name: '只有开始项目', leadMemberId: 2, leadName: '李四', priority: 'high', planStartDate: '2026-09-15' }),
    P(4, { name: '未排期项目', leadMemberId: 2, leadName: '李四' }),
    P(5, { name: '已结项项目', status: 'closed', planStartDate: '2026-06-01', planEndDate: '2026-08-31' }),
    P(6, { name: '已取消项目', status: 'cancelled', leadMemberId: 3, leadName: '王五' }),
  ]
  const membersFixture = { members: [{ id: 1, name: '张三' }, { id: 2, name: '李四' }, { id: 3, name: '王五' }] }

  // 服务端镜像（engine queryProjects 的前端版）：q 先算 facets 基准，再叠加 status/快捷过滤/排序/分页
  const emulateServer = (fixture: ReturnType<typeof P>[]) => async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://pmo.test')
    if (url.pathname === '/api/v1/projects') {
      const qBase = (() => {
        let rows = [...fixture]
        for (const tok of (url.searchParams.get('q') || '').split(/\s+/).filter(Boolean)) {
          rows = rows.filter((p) => [p.name, p.clientName, p.leadName, p.typeName].some((f) => f && String(f).includes(tok)))
        }
        return rows
      })()
      let rows = qBase
      const status = url.searchParams.get('status')
      if (status) rows = rows.filter((p) => status.split(',').includes(p.status))
      if (url.searchParams.get('unscheduled')) rows = rows.filter((p) => !p.planStartDate && !p.planEndDate)
      if (url.searchParams.get('overdue')) rows = rows.filter((p) => p.overdueTasks > 0)
      const pr = url.searchParams.get('priority')
      if (pr) rows = rows.filter((p) => p.priority === pr)
      if (url.searchParams.get('sort') === 'delivery') {
        rows = [...rows].sort((a, b) => (a.daysToDelivery ?? Infinity) - (b.daysToDelivery ?? Infinity))
      }
      const total = rows.length
      const pageSize = Number(url.searchParams.get('pageSize') || '0')
      const page = Number(url.searchParams.get('page') || '1')
      if (pageSize > 0) rows = rows.slice((page - 1) * pageSize, page * pageSize)
      const facets = {
        byStatus: {
          active: qBase.filter((p) => p.status === 'active').length,
          closed: qBase.filter((p) => p.status === 'closed').length,
          cancelled: qBase.filter((p) => p.status === 'cancelled').length,
        },
        unscheduled: qBase.filter((p) => !p.planStartDate && !p.planEndDate).length,
        overdueTasks: qBase.reduce((s, p) => s + p.overdueTasks, 0),
      }
      return new Response(JSON.stringify({ projects: rows, total, facets }), { status: 200 })
    }
    if (url.pathname.startsWith('/api/v1/members')) return new Response(JSON.stringify(membersFixture), { status: 200 })
    return new Response(JSON.stringify({ tasks: [] }), { status: 200 })
  }
  const portfolioFetch = vi.fn(emulateServer(projectsFixture))
  beforeEach(() => {
    cleanup()
    portfolioFetch.mockImplementation(emulateServer(projectsFixture))
    portfolioFetch.mockClear()
    globalThis.fetch = portfolioFetch as unknown as typeof fetch
  })
  const projectCalls = () => portfolioFetch.mock.calls.map((c) => String(c[0])).filter((u) => u.startsWith('/api/v1/projects?'))

  it('S30-2: 表格视图——日期文案四式 + 未排期沉底成组不穿插 + 排序可切', async () => {
    location.hash = '#/projects'
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    // 日期文案四式（S30-4）
    expect(await screen.findByText('2026-09-01 ~ 2026-10-15')).toBeTruthy()
    expect(screen.getByText('交付 2026-11-01')).toBeTruthy()
    expect(screen.getByText('2026-09-15 起')).toBeTruthy()
    // 未排期成组且在有序流之后（S30-2 null 沉底不穿插；默认仅进行中 → 只有 P4 未排期）
    const group = document.querySelector('[data-testid="unscheduled-group"]') as HTMLElement | null
    expect(group).toBeTruthy()
    expect(group!.textContent).toContain('未排期（1）')
    const rowUnscheduled = screen.getByText('未排期项目').closest('tr')!
    const rowScheduled = screen.getByText('全排期项目').closest('tr')!
    expect(rowScheduled.compareDocumentPosition(rowUnscheduled) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // 排序切换：交付临近 → 服务端重查（sort=delivery），13 天的排在 30 天前
    fireEvent.change(screen.getByLabelText('排序维度'), { target: { value: 'delivery' } })
    await waitFor(() => expect(projectCalls().some((u) => u.includes('sort=delivery'))).toBe(true))
    await waitFor(() => {
      const row13 = screen.getByText('全排期项目').closest('tr')!
      const row30 = screen.getByText('只有交付项目').closest('tr')!
      expect(row13.compareDocumentPosition(row30) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    })
  })

  it('S30-2: 表格视图含「创建日期」列——epoch 按北京日历日 YYYY-MM-DD 渲染（含未排期分组行不缺格）', async () => {
    location.hash = '#/projects'
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    expect(await screen.findByText('全排期项目')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: '创建日期' })).toBeTruthy()
    const row = screen.getByText('全排期项目').closest('tr')!
    expect(row.textContent).toContain('2026-08-08')
    // 未排期分组行横跨全部列（加列后 colSpan 同步 +1，不缺格）
    const group = document.querySelector('[data-testid="unscheduled-group"] td') as HTMLElement | null
    expect(group).toBeTruthy()
    expect(group!.getAttribute('colspan')).toBe('9')
  })

  it('S30-6: 默认仅取进行中项目；点状态芯片纳入终态；芯片计数来自 facets 不受选择影响', async () => {
    render(<StoreProvider><Projects view="board" /></StoreProvider>)
    await screen.findByText('全排期项目')
    // 首次取数 URL：status=active，不含终态（S30-6 默认过滤）
    const first = projectCalls()[0]
    expect(first).toContain('status=active')
    expect(first).not.toContain('closed')
    expect(first).not.toContain('cancelled')
    // 芯片计数来自服务端 facets：默认只看进行中也看得到 已结项 1 / 已取消 1
    expect(screen.getByRole('button', { name: '进行中 4' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '已结项 1' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '已取消 1' })).toBeTruthy()
    // 点「已结项」芯片 → 重查含 closed，看板已结项列出现 1 项
    fireEvent.click(screen.getByRole('button', { name: '已结项 1' }))
    await waitFor(() => expect(projectCalls().some((u) => u.includes('closed'))).toBe(true))
    const closedCol = await waitFor(() => {
      const el = document.querySelector('[data-testid="board-col-closed"]') as HTMLElement | null
      expect(el).toBeTruthy()
      return el!
    })
    await waitFor(() => expect(within(closedCol).getAllByRole('link').length).toBe(1))
    expect(within(closedCol).getAllByRole('link')[0].textContent).toContain('已结项项目')
  })

  it('S30-2: 看板视图——按状态三列分组，终态列可折叠', async () => {
    render(<StoreProvider><Projects view="board" /></StoreProvider>)
    const active = await waitFor(() => {
      const el = document.querySelector('[data-testid="board-col-active"]') as HTMLElement | null
      expect(el).toBeTruthy()
      return el!
    })
    expect(active.textContent).toContain('进行中')
    expect(within(active).getAllByRole('link').length).toBe(4) // 默认仅进行中（S30-6）
    // 终态未纳入时列为空；纳入后可折叠
    const closedEmpty = document.querySelector('[data-testid="board-col-closed"]') as HTMLElement
    expect(within(closedEmpty).queryAllByRole('link').length).toBe(0)
    fireEvent.click(screen.getByRole('button', { name: '已结项 1' }))
    const closed = await waitFor(() => {
      const col = document.querySelector('[data-testid="board-col-closed"]') as HTMLElement
      expect(within(col).getAllByRole('link').length).toBe(1)
      return col
    })
    fireEvent.click(within(closed).getByRole('button', { name: '折叠' }))
    expect(within(closed).getByText(/已折叠 1 项/)).toBeTruthy()
  })

  it('S30-2: 人员视图——按牵头人分组，组间按在跑项目数降序；纳入已取消后出现对应分组', async () => {
    render(<StoreProvider><Projects view="people" /></StoreProvider>)
    await screen.findByText('全排期项目')
    let groups = Array.from(document.querySelectorAll('[data-testid="people-group"]')) as HTMLElement[]
    expect(groups.length).toBe(2) // 默认仅进行中：张三 2 在跑（共2）> 李四 2 在跑（共2，名序在后）
    const order = groups.map((g) => g.textContent)
    expect(order.findIndex((t) => t.includes('张三'))).toBeLessThan(order.findIndex((t) => t.includes('李四')))
    fireEvent.click(screen.getByRole('button', { name: '已取消 1' }))
    await waitFor(() => {
      groups = Array.from(document.querySelectorAll('[data-testid="people-group"]')) as HTMLElement[]
      expect(groups.length).toBe(3)
    })
    const withWang = groups.map((g) => g.textContent)
    expect(withWang.findIndex((t) => t.includes('王五'))).toBeGreaterThan(withWang.findIndex((t) => t.includes('李四')))
  })

  it('S30-3: 时间线——今日线 + 四形态条形落位 + 未排期分组不入轴', async () => {
    render(<StoreProvider><Projects view="timeline" /></StoreProvider>)
    await screen.findByTestId('gantt-today')
    // 默认仅进行中：有日期的 3 个项目画条（P1 区间 / P2 截止旗 / P3 开放条）；全空 1 个不入轴
    expect(document.querySelectorAll('[data-testid="gantt-bar"]').length).toBe(3)
    expect(document.querySelectorAll('[data-testid="gantt-tick"]').length).toBeGreaterThanOrEqual(2)
    const unscheduled = document.querySelector('[data-testid="unscheduled-group"]') as HTMLElement
    expect(unscheduled.textContent).toContain('未排期（1）')
    expect(unscheduled.textContent).toContain('未排期项目')
    // 纳入已结项 → 灰色区间条入轴（4 条）
    fireEvent.click(screen.getByRole('button', { name: '已结项 1' }))
    await waitFor(() => expect(document.querySelectorAll('[data-testid="gantt-bar"]').length).toBe(4))
  })

  it('S30-3: 全部项目无日期 → 时间线空态引导而非空白图', async () => {
    const emptyFetch = vi.fn(emulateServer([P(9, { name: '空项目' })]))
    globalThis.fetch = emptyFetch as unknown as typeof fetch
    render(<StoreProvider><Projects view="timeline" /></StoreProvider>)
    expect(await screen.findByText(/暂无可排期项目/)).toBeTruthy()
    expect(screen.queryByTestId('gantt-today')).toBeNull()
  })

  it('S30-7: 分页器与搜索——服务端分页计数、去抖后带 q 重查', async () => {
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    await screen.findByText('全排期项目')
    const pager = document.querySelector('[data-testid="portfolio-pager"]') as HTMLElement
    expect(pager).toBeTruthy()
    expect(pager.textContent).toContain('共 4 项') // 默认仅进行中 4 项
    expect(pager.textContent).toContain('第 1 / 1 页')
    expect((within(pager).getByRole('button', { name: '下一页' }) as HTMLButtonElement).disabled).toBe(true)
    // 搜索：输入后 300ms 去抖带 q 重查
    fireEvent.change(screen.getByLabelText('搜索'), { target: { value: '全排期' } })
    await waitFor(() => expect(projectCalls().some((u) => u.includes('q='))).toBe(true), { timeout: 2000 })
    await waitFor(() => expect(screen.queryByText('只有交付项目')).toBeNull()) // 结果收窄到 1 项
    expect(document.querySelector('[data-testid="portfolio-pager"]')!.textContent).toContain('共 1 项')
  })

  it('S30-2: 视图 Tabs 深链（#/projects/<view>）齐全', async () => {
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    const tabs = await waitFor(() => {
      const el = document.querySelector('[data-nav="portfolio-views"]') as HTMLElement | null
      expect(el).toBeTruthy()
      return el!
    })
    for (const [href, label] of [
      ['#/projects/board', '看板'], ['#/projects/table', '表格'], ['#/projects/people', '人员'], ['#/projects/timeline', '时间线'],
    ] as [string, string][]) {
      const link = within(tabs).getByRole('link', { name: label })
      expect(link.getAttribute('href')).toBe(href)
    }
  })

  it('S30-5: 编辑化页首与筛选/视图工具区齐全，四视图深链保持可用', async () => {
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    expect(await screen.findByTestId('portfolio-masthead')).toBeTruthy()
    expect(screen.getByTestId('portfolio-toolbar')).toBeTruthy()
    const views = screen.getByTestId('portfolio-toolbar').querySelector('[data-nav="portfolio-views"]')
    expect(views).toBeTruthy()
    expect(within(views as HTMLElement).getAllByRole('link').length).toBe(4)
  })
})

// PRD S38/S39（v0.42）冒烟：新建任务默认未指派（K20 推翻 D3）；类型初始化提示词 + AI 初始分配入口。
describe('S38/S39 任务责任人与 AI 初始分配（v0.42）', () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })
  const detailFixture = {
    id: 1, name: '项目甲', templateCode: 'lianmai_365', projectTypeId: 1, typeName: '365连麦',
    status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
    planStartDate: '2026-10-09', planEndDate: '2026-11-09', daysToDelivery: 31,
    tasksTotal: 1, tasksDone: 0,
    tasks: [{ id: 11, projectId: 1, title: '任务一', responsibleMemberId: null, responsibleName: null, status: 'todo', planStartDate: '2026-10-09', planEndDate: null, isOverdue: false, refCount: 0 }],
    milestones: [],
  }
  let draftPollCount = 0
  const detailFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role: 'admin' } })
    // v0.45（S44）异步草案：POST 启动 202 → GET 轮询（先 running 后 done）
    if (url.includes('/draft-init-assignments/d1')) {
      draftPollCount += 1
      if (draftPollCount === 1) return json({ status: 'running', elapsedMs: 800 })
      return json({ status: 'done', assignments: [{ taskId: 11, title: '任务一', responsibleMemberId: 2, planStartDate: '2026-10-10', planEndDate: '2026-10-12' }], warnings: [] })
    }
    if (url.includes('/draft-init-assignments')) {
      return json({ draftId: 'd1', status: 'running' })
    }
    if (url.startsWith('/api/v1/projects/1/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/1')) return json(detailFixture)
    if (url.startsWith('/api/v1/projects')) {
      return json({ projects: [{ id: 1, name: '项目甲', templateCode: 'lianmai_365', status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null, planStartDate: '2026-10-09', planEndDate: '2026-11-09', daysToDelivery: 31, overdueTasks: 0, silentDays: null, lastEventAt: null, updatedAt: 1760000000000, tasksTotal: 1, tasksDone: 0 }] })
    }
    if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }, { id: 2, name: '李四', status: 'active' }] })
    if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
    if (url.startsWith('/api/v1/project-types')) {
      return json({ types: [{ id: 1, code: 'lianmai_365', name: '365连麦', description: null, initPrompt: '彩排安排在交付前 3 天', tasks: [{ title: '任务A', refs: [] }], status: 'active', projectCount: 0, openProjectCount: 0 }] })
    }
    return json({ tasks: [] })
  })
  beforeEach(() => {
    cleanup()
    detailFetch.mockClear()
    draftPollCount = 0
    globalThis.fetch = detailFetch as unknown as typeof fetch
  })

  it('S38-6: 新建任务责任人下拉默认空（未指派）；立项弹窗牵头人不再标注「任务默认责任人」', async () => {
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    // 新建行：责任人下拉默认「（未指派）」，placeholder 不再写「默认牵头人」
    expect(await screen.findByPlaceholderText(/默认未指派/)).toBeTruthy()
    const ownerSelect = (await screen.findByLabelText('新任务责任人（默认未指派）')) as HTMLSelectElement
    expect(ownerSelect.value).toBe('')
    expect(within(ownerSelect).getByRole('option', { name: '（未指派）' })).toBeTruthy()

    // 立项弹窗：牵头人≠任务默认责任人（S38 解耦）
    cleanup()
    location.hash = '#/projects'
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: '+ 立项' }))
    expect(await screen.findByText(/牵头人 \*（必填/)).toBeTruthy()
    expect(screen.queryByText(/任务默认责任人/)).toBeNull()
  })

  it('S2-4: 任务面标题旁展示稳定编号 #id（只读，不进标题编辑态；与机器人盘点/事件引用同口径）', async () => {
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const row = (await screen.findAllByTestId('task-row'))[0]
    expect(within(row).getByText('#11')).toBeTruthy() // fixture 任务一 id=11
    // 编号只读：点击编号不应进入编辑态（标题编辑仍由标题文本触发）
    fireEvent.click(within(row).getByText('#11'))
    expect(within(row).queryByDisplayValue('任务一')).toBeNull()
  })

  it('S39-8: 类型编辑器渲染初始化提示词字段；项目详情有 AI 初始分配入口与草案弹窗', async () => {
    // 配置台类型编辑器：提示词字段渲染并回显既有值
    location.hash = '#/admin/project/types'
    render(<StoreProvider><Admin section="project" tab="types" /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
    const promptField = (await screen.findByLabelText(/初始化提示词/)) as HTMLTextAreaElement
    expect(promptField.value).toBe('彩排安排在交付前 3 天')

    // 项目详情：AI 初始分配入口 → 要求配置（S64）→ 草案弹窗（行可编辑 + 应用按钮）
    // S44-5（v0.45）：异步作业——先显示等待进度（running），轮询到 done 后行渲染
    cleanup()
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: /AI 初始分配/ }))
    expect(await screen.findByText('✨ AI 初始分配（S39）')).toBeTruthy()
    // S64：先配置三层要求（项目补充要求=长期；本次追加=仅本次），再启动草案
    expect((await screen.findByLabelText(/项目补充要求/)) as HTMLTextAreaElement).toBeTruthy()
    fireEvent.change(screen.getByLabelText(/本次追加要求/), { target: { value: '验收前留两天缓冲' } })
    fireEvent.click(screen.getByRole('button', { name: '开始生成草案' }))
    expect(await screen.findByTestId('init-assign-waiting')).toBeTruthy() // S44-5：等待进度呈现
    expect((await screen.findByLabelText('任务 任务一 责任人', {}, { timeout: 5000 })) as HTMLSelectElement)
    const rowSelect = (await screen.findByLabelText('任务 任务一 责任人')) as HTMLSelectElement
    expect(rowSelect.value).toBe('2') // 草案建议责任人预填
    expect(screen.getByRole('button', { name: '应用 1 项' })).toBeTruthy()
  })

  it('S64-9: 立项表单可填项目级初始分配补充要求（前端冒烟锚点）', async () => {
    location.hash = '#/projects'
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: '+ 立项' }))
    const extraField = (await screen.findByLabelText(/初始分配补充要求/)) as HTMLTextAreaElement
    fireEvent.change(extraField, { target: { value: '这期张三牵头，开发任务多给李四' } })
    expect(extraField.value).toBe('这期张三牵头，开发任务多给李四')
  })
})

// PRD S2-6（v0.88，K75）冒烟：任务面表格化逐行录入——新增行常驻表格尾行、列与任务列对齐、
// Enter 与可见「+ 添加」按钮双提交（旧形态无任何提交按钮）、成功后清行回焦连续录入、
// 留空即缺省、头部「在下方添加」聚焦新增行（原为空操作桩）。
describe('S2-6 任务面表格化逐行录入（v0.88）', () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })
  const baseTask = { id: 11, projectId: 1, title: '任务一', responsibleMemberId: null, responsibleName: null, status: 'todo', planStartDate: '2026-10-09', planEndDate: null, isOverdue: false, refCount: 0 }
  let tasks: Record<string, unknown>[]
  let posted: Record<string, unknown>[]
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role: 'admin' } })
    if (url === '/api/v1/tasks' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>
      posted.push(body)
      const created = { ...baseTask, id: 12 + posted.length, ...body }
      tasks.push(created)
      return json(created)
    }
    if (url.startsWith('/api/v1/projects/1/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/1')) {
      return json({
        id: 1, name: '项目甲', templateCode: 'lianmai_365', status: 'active', priority: 'medium',
        leadMemberId: 1, leadName: '张三', planStartDate: '2026-10-09', planEndDate: '2026-11-09', daysToDelivery: 31,
        tasksTotal: tasks.length, tasksDone: 0, tasks: [...tasks], milestones: [],
      })
    }
    if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }, { id: 2, name: '李四', status: 'active' }] })
    if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
    if (url.startsWith('/api/v1/project-types')) return json({ types: [] })
    return json({ tasks: [] })
  })
  beforeEach(() => {
    cleanup()
    posted = []
    tasks = [{ ...baseTask }]
    globalThis.fetch = fetchMock as unknown as typeof fetch
  })

  it('S2-6: 新增行常驻任务表尾行且有可见「+ 添加」按钮；标题空时置灰', async () => {
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const newRow = await screen.findByTestId('task-new-row')
    expect(newRow.tagName).toBe('TR') // Excel 式尾行：在任务表 tbody 内，列与任务列对齐
    expect(newRow.closest('table')).toBeTruthy()
    expect((within(newRow).getByRole('button', { name: '+ 添加' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(within(newRow).getByPlaceholderText(/新增任务标题/), { target: { value: '登录模块开发' } })
    expect((within(newRow).getByRole('button', { name: '+ 添加' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('S2-6: 填哪列算哪列——Enter 跳列导航、⌘Enter 直提携全字段；成功后清标题/日期/备注、保留责任人并回焦标题框连续录入', async () => {
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const newRow = await screen.findByTestId('task-new-row')
    const title = within(newRow).getByPlaceholderText(/新增任务标题/) as HTMLInputElement
    const ownerSelect = within(newRow).getByLabelText('新任务责任人（默认未指派）') as HTMLSelectElement
    fireEvent.change(title, { target: { value: '登录模块开发' } })
    fireEvent.change(ownerSelect, { target: { value: '2' } })
    fireEvent.change(within(newRow).getByLabelText(/新任务计划开始/), { target: { value: '2026-11-10' } })
    fireEvent.change(within(newRow).getByLabelText(/新任务计划结束/), { target: { value: '2026-11-20' } })
    fireEvent.change(within(newRow).getByLabelText('新任务备注（可选）'), { target: { value: '含 SSO' } })
    // S2-6 修订：Enter 在非末格 = Excel 式跳列导航（标题 → 责任人），不触发提交
    title.focus()
    fireEvent.keyDown(title, { key: 'Enter' })
    expect(document.activeElement).toBe(ownerSelect)
    expect(posted.length).toBe(0)
    // ⌘Enter（或末格 Enter、+ 添加按钮）直接提交，携带已填全字段
    fireEvent.keyDown(title, { key: 'Enter', metaKey: true })
    await waitFor(() => expect(posted.length).toBe(1))
    expect(posted[0]).toMatchObject({
      projectId: 1, title: '登录模块开发', responsibleMemberId: 2,
      planStartDate: '2026-11-10', planEndDate: '2026-11-20', note: '含 SSO',
    })
    // 成功后：标题/日期/备注清空、责任人保留（同批同人不重选）、回焦标题框可不停顿连续录入
    const clearedRow = await screen.findByTestId('task-new-row')
    await waitFor(() => expect((within(clearedRow).getByPlaceholderText(/新增任务标题/) as HTMLInputElement).value).toBe(''))
    expect((within(clearedRow).getByLabelText('新任务责任人（默认未指派）') as HTMLSelectElement).value).toBe('2')
    expect(document.activeElement).toBe(within(clearedRow).getByPlaceholderText(/新增任务标题/))
  })

  it('S2-6: 头部「在下方添加」聚焦新增行标题框（原为空操作桩）', async () => {
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    fireEvent.click(await screen.findByRole('button', { name: '在下方添加' }))
    await waitFor(() => {
      expect(document.activeElement).toBe(within(screen.getByTestId('task-new-row')).getByPlaceholderText(/新增任务标题/))
    })
  })
})

// PRD S41/S42/S43（v0.44）冒烟：任务行状态色彩（行底色 + 着色下拉/徽章，逾期红优先）、
// 项目详情「进度与排期」卡（堆叠进度条 + 任务级甘特 + 里程碑刻度 + 未排期组）、
// 组合页任务进度条（表格列 + 看板卡）。jsdom 不量像素，断言结构契约（data-testid/data-* 锚点）；
// 坐标正确性由 gantt.test.ts / progress.test.ts 纯函数锁定。色彩语义见 design.md K23。
describe('S41/S42/S43 状态色彩与进度排期可视化（v0.44）', () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })
  const T = (id: number, over: Record<string, unknown>) => ({
    id, projectId: 1, responsibleMemberId: null, responsibleName: null,
    status: 'todo', planStartDate: null, planEndDate: null, isOverdue: false, refCount: 0, ...over,
  })
  // 项目1（进行中）：五任务覆盖 todo/doing/done/逾期/只有截止/未排期 → 完成 1/5（20%）、逾期 1
  const detailActive = {
    id: 1, name: '项目甲', templateCode: 'lianmai_365', projectTypeId: 1, typeName: '365连麦',
    status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
    planStartDate: '2026-09-01', planEndDate: '2026-11-09', daysToDelivery: 31,
    tasksTotal: 5, tasksDone: 1,
    tasks: [
      T(11, { title: '未排期任务' }),
      T(12, { title: '进行中任务', status: 'doing', planStartDate: '2026-10-01', planEndDate: '2026-10-20' }),
      T(13, { title: '已完成任务', status: 'done', planStartDate: '2026-09-01', planEndDate: '2026-09-10' }),
      T(14, { title: '逾期任务', status: 'doing', planStartDate: '2026-08-20', planEndDate: '2026-09-01', isOverdue: true }),
      T(15, { title: '只有截止任务', planEndDate: '2026-12-01' }),
    ],
    milestones: [
      { id: 21, projectId: 1, name: '中期评审', planDate: '2026-10-15', actualDate: null, status: 'planned' },
      { id: 22, projectId: 1, name: '交付验收', planDate: '2026-11-01', actualDate: null, status: 'missed' },
    ],
  }
  // 项目2（已结项只读）：done + todo 各一（结项只读快照，冻结的 todo 保持原样）
  const detailClosed = {
    ...detailActive, id: 2, name: '项目乙', status: 'closed', closeoutSummary: '已交付',
    tasks: [T(31, { title: '结项已完成任务', status: 'done' }), T(32, { title: '结项冻结任务' })],
    milestones: [{ id: 31, projectId: 2, name: '结项里程碑', planDate: null, actualDate: null, status: 'cancelled' }],
  }
  // 项目3（进行中，全部任务无日期）→ 甘特空态引导
  const detailUndated = { ...detailActive, id: 3, name: '项目丙', tasks: [T(41, { title: '无日期任务甲' })], milestones: [] }

  const visFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role: 'admin' } })
    if (url.startsWith('/api/v1/milestones/') && init?.method === 'PATCH') return json({})
    if (url.startsWith('/api/v1/projects/1/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/1')) return json(detailActive)
    if (url.startsWith('/api/v1/projects/2/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/2')) return json(detailClosed)
    if (url.startsWith('/api/v1/projects/3/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/3')) return json(detailUndated)
    if (url.startsWith('/api/v1/projects')) {
      const P = (id: number, over: Record<string, unknown>) => ({
        id, name: `项目${id}`, templateCode: 'lianmai_365', typeName: '365连麦',
        status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
        planStartDate: '2026-09-01', planEndDate: '2026-11-09', daysToDelivery: 31,
        overdueTasks: 0, silentDays: null, lastEventAt: null, updatedAt: 1760000000000, ...over,
      })
      const rows = [P(1, { name: '项目甲', tasksTotal: 5, tasksDone: 1, overdueTasks: 1 }), P(2, { name: '空项目', tasksTotal: 0, tasksDone: 0 })]
      return json({ projects: rows, total: rows.length, facets: { byStatus: { active: 2, closed: 0, cancelled: 0 }, unscheduled: 0, overdueTasks: 1 } })
    }
    if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }] })
    if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
    return json({ tasks: [] })
  })
  beforeEach(() => {
    cleanup()
    visFetch.mockClear()
    globalThis.fetch = visFetch as unknown as typeof fetch
  })

  const renderDetail = async (id: number) => {
    location.hash = `#/projects/${id}`
    render(<StoreProvider><ProjectDetail id={id} /></StoreProvider>)
    await screen.findAllByTestId('task-row')
  }
  const rowOf = (title: string) =>
    Array.from(document.querySelectorAll('[data-testid="task-row"]') as NodeListOf<HTMLElement>).find((r) => r.textContent!.includes(title))!

  it('S41-1: 任务行按状态整行着色（data-visual），状态下拉按当前值着色；逾期红优先于状态色', async () => {
    await renderDetail(1)
    expect(rowOf('未排期任务').dataset.visual).toBe('todo')
    expect(rowOf('进行中任务').dataset.visual).toBe('doing')
    expect(rowOf('已完成任务').dataset.visual).toBe('done')
    expect(rowOf('逾期任务').dataset.visual).toBe('overdue') // 逾期优先于 doing
    expect(rowOf('只有截止任务').dataset.visual).toBe('todo')
    // 可编辑态：状态下拉按当前值着色（todo=muted / doing=info / done=ok）
    expect(rowOf('未排期任务').querySelector('select[data-tone="muted"]')).toBeTruthy()
    expect(rowOf('进行中任务').querySelector('select[data-tone="info"]')).toBeTruthy()
    expect(rowOf('已完成任务').querySelector('select[data-tone="ok"]')).toBeTruthy()
    // 逾期徽章既有口径保留
    expect(within(rowOf('逾期任务')).getByText('逾期')).toBeTruthy()
  })

  it('S41-2: 只读（已结项）项目状态列为彩色徽章；结项弹窗未完任务表按状态着色', async () => {
    await renderDetail(2)
    expect(rowOf('结项已完成任务').querySelector('[data-testid="task-status-badge"][data-tone="ok"]')).toBeTruthy()
    expect(rowOf('结项冻结任务').querySelector('[data-testid="task-status-badge"][data-tone="muted"]')).toBeTruthy()
    expect(rowOf('结项冻结任务').querySelector('select')).toBeNull() // 只读无下拉

    // 结项弹窗（在项目1上打开）：未完 4 条各带状态徽章
    cleanup()
    await renderDetail(1)
    fireEvent.click(screen.getByRole('button', { name: /结项（S8）/ }))
    const modal = await screen.findByText(/结项（S8）：所有任务标记完成后方可结项/)
    const badges = Array.from(document.querySelectorAll('[data-testid="task-status-badge"]') as NodeListOf<HTMLElement>)
      .filter((b) => modal.closest('.fixed')!.contains(b))
    expect(badges.length).toBe(4)
    expect(badges.map((b) => b.dataset.tone).sort()).toEqual(['info', 'info', 'muted', 'muted'])
  })

  it('S2-5: 项目详情里程碑四态可编辑并调用 PATCH；终态项目只展示状态徽章', async () => {
    await renderDetail(1)
    const item = (await screen.findByText('中期评审')).closest('li')!
    const select = within(item).getByRole('combobox') as HTMLSelectElement
    expect(Array.from(select.options).map((o) => [o.value, o.textContent])).toEqual([
      ['planned', '计划中'], ['met', '已达成'], ['missed', '已延误'], ['cancelled', '已取消'],
    ])
    fireEvent.change(select, { target: { value: 'met' } })
    await waitFor(() => expect(visFetch.mock.calls.some(([input, init]) =>
      String(input) === '/api/v1/milestones/21' && init?.method === 'PATCH'
    )).toBe(true))
    const patch = visFetch.mock.calls.find(([input, init]) =>
      String(input) === '/api/v1/milestones/21' && init?.method === 'PATCH'
    )
    expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ status: 'met' })

    cleanup()
    await renderDetail(2)
    const closedItem = (await screen.findByText('结项里程碑')).closest('li')!
    expect(within(closedItem).queryByRole('combobox')).toBeNull()
    expect(within(closedItem).getByTestId('milestone-status-badge').textContent).toBe('已取消')
  })

  it('S42-2: 进度卡渲染分段堆叠条 + 完成 x/y（z%）+ 逾期计数', async () => {
    await renderDetail(1)
    const strip = await screen.findByTestId('progress-strip')
    expect(strip.textContent).toContain('完成 1/5（20%）')
    expect(strip.textContent).toContain('逾期 1')
    expect(strip.querySelectorAll('[data-seg="done"]').length).toBe(1)
    expect(strip.querySelectorAll('[data-seg="doing"]').length).toBe(1)
    expect(strip.querySelectorAll('[data-seg="todo"]').length).toBe(1)
  })

  it('S42-3: 任务甘特——今日线/状态条（逾期红）/月刻度/里程碑菱形/未排期组', async () => {
    await renderDetail(1)
    expect(await screen.findByTestId('task-gantt-today')).toBeTruthy()
    const bars = Array.from(document.querySelectorAll('[data-testid="task-gantt-bar"]') as NodeListOf<HTMLElement>)
    expect(bars.length).toBe(4) // 未排期任务不入轴
    const visuals = bars.map((b) => b.dataset.visual)
    expect(visuals).toContain('doing')
    expect(visuals).toContain('done')
    expect(visuals).toContain('todo') // 只有截止任务=截止旗形态
    expect(visuals).toContain('overdue')
    expect(document.querySelectorAll('[data-testid="task-gantt-tick"]').length).toBeGreaterThanOrEqual(1)
    const ms = Array.from(document.querySelectorAll('[data-testid="milestone-marker"]') as NodeListOf<HTMLElement>)
    expect(ms.map((m) => m.dataset.tone)).toEqual(['muted', 'bad']) // planned / missed
    const un = document.querySelector('[data-testid="task-gantt-unscheduled"]') as HTMLElement
    expect(un.textContent).toContain('未排期任务')
  })

  it('S42-3: 全部任务无日期 → 甘特空态引导而非空白图（未排期组仍列出）', async () => {
    await renderDetail(3)
    expect(await screen.findByText(/暂无可排期任务/)).toBeTruthy()
    expect(screen.queryByTestId('task-gantt-today')).toBeNull()
    const un = document.querySelector('[data-testid="task-gantt-unscheduled"]') as HTMLElement
    expect(un.textContent).toContain('无日期任务甲')
  })

  it('S42-5: 甘特轨道弹性撑满（width 100% + minWidth 兜底横向滚动），今日线 calc 百分比定位', async () => {
    await renderDetail(1)
    const canvas = await screen.findByTestId('task-gantt-canvas')
    expect(canvas.style.width).toBe('100%')
    expect(Number.parseInt(canvas.style.minWidth, 10)).toBeGreaterThan(0)
    const today = screen.getByTestId('task-gantt-today') as HTMLElement
    expect(today.style.left).toContain('calc(')
  })

  it('S43-2: 组合页表格「进度」列与看板卡迷你进度条；tasksTotal=0 不显示', async () => {
    location.hash = '#/projects'
    render(<StoreProvider><Projects view="table" /></StoreProvider>)
    const row = (await screen.findByText('项目甲')).closest('tr')!
    expect(within(row).getByTestId('mini-progress').textContent).toContain('1/5')
    const emptyRow = screen.getByText('空项目').closest('tr')!
    expect(within(emptyRow).queryByTestId('mini-progress')).toBeNull()
    expect(screen.getByRole('columnheader', { name: '进度' })).toBeTruthy()

    cleanup()
    render(<StoreProvider><Projects view="board" /></StoreProvider>)
    await screen.findByText('项目甲')
    expect(document.querySelectorAll('[data-testid="mini-progress"]').length).toBe(1) // 空项目不渲染
  })
})

// PRD S4-8（v0.47）：讨论面事件流分栏——「进展」「风险/阻塞」「财务记录」三固定栏 +
// 其余类型「其他」栏（类型筛选器，默认全显）；栏内业务时间倒序；待确认建议逐条确认入口不变（J4 锚点）。
describe('S4-8 讨论面分栏（v0.47）', () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })
  const E = (id: number, over: Record<string, unknown>) => ({
    id, projectId: 1, businessTime: 1760000000000 + id * 1000, createdAt: 1760000000000 + id * 1000,
    nature: 'record', summary: '', speakerLabel: null, status: 'effective',
    targetTaskId: null, targetField: null, targetValue: null,
    generatedBy: 'web', sourcePlatform: 'web', confidence: null, ...over,
  })
  const eventsFixture = [
    E(101, { eventType: 'progress', summary: '进展：接口联调完成' }),
    E(102, { eventType: 'risk', summary: '风险：客户验收口径未定' }),
    E(103, { eventType: 'blocker', summary: '阻塞：等客户 VPN 白名单' }),
    E(104, { eventType: 'finance', summary: '财务：首期款已到账' }),
    E(105, { eventType: 'owner_change', summary: '任务「任务一」责任人 未指派 → 李四' }),
    E(106, { eventType: 'decision', summary: '决策：二期范围砍半' }),
    E(107, { eventType: 'status_change', nature: 'suggestion', status: 'pending', summary: '口述：任务一已完成', targetTaskId: 11, targetField: 'status', targetValue: 'done' }),
  ]
  const feedFetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role: 'admin' } })
    if (url.startsWith('/api/v1/projects/1/events')) return json({ events: eventsFixture })
    if (url.startsWith('/api/v1/projects/1')) {
      return json({
        id: 1, name: '项目甲', templateCode: 'lianmai_365', projectTypeId: 1, typeName: '365连麦',
        status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
        planStartDate: '2026-10-09', planEndDate: '2026-11-09', daysToDelivery: 31,
        tasksTotal: 1, tasksDone: 0,
        tasks: [{ id: 11, projectId: 1, title: '任务一', responsibleMemberId: null, responsibleName: null, status: 'todo', planStartDate: '2026-10-09', planEndDate: null, isOverdue: false, refCount: 0 }],
        milestones: [],
      })
    }
    if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }, { id: 2, name: '李四', status: 'active' }] })
    if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
    return json({})
  })
  beforeEach(() => {
    cleanup()
    feedFetch.mockClear()
    globalThis.fetch = feedFetch as unknown as typeof fetch
    location.hash = '#/projects/1'
  })

  it('S4-8: 事件按类型进固定栏（进展/风险·阻塞/财务记录），其余进其他栏', async () => {
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const colProgress = within(await screen.findByTestId('event-col-progress'))
    const colRisk = within(screen.getByTestId('event-col-risk'))
    const colFinance = within(screen.getByTestId('event-col-finance'))
    const colOther = within(screen.getByTestId('event-col-other'))
    expect(colProgress.getByText(/接口联调完成/)).toBeTruthy()
    expect(colRisk.getByText(/验收口径未定/)).toBeTruthy()
    expect(colRisk.getByText(/VPN 白名单/)).toBeTruthy() // 风险与阻塞同栏
    expect(colFinance.getByText(/首期款已到账/)).toBeTruthy()
    expect(colOther.getByText(/责任人 未指派 → 李四/)).toBeTruthy()
    expect(colOther.getByText(/二期范围砍半/)).toBeTruthy()
    // 固定栏类型不落入其他栏；待确认建议在其他栏保留逐条确认入口（J4 锚点）
    expect(colOther.queryByText(/接口联调完成/)).toBeNull()
    expect(colOther.getByRole('button', { name: '确认生效' })).toBeTruthy()
  })

  it('S4-8: 其他栏类型筛选器多选切换（默认全显，点选隐藏/恢复）', async () => {
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const colOther = within(await screen.findByTestId('event-col-other'))
    const chip = colOther.getByRole('button', { name: '决策' })
    expect(chip.getAttribute('aria-pressed')).toBe('true') // 默认全显
    fireEvent.click(chip) // 隐藏「决策」
    expect(colOther.queryByText(/二期范围砍半/)).toBeNull()
    expect(colOther.getByText(/责任人 未指派 → 李四/)).toBeTruthy() // 其余类型不受影响
    fireEvent.click(colOther.getByRole('button', { name: '决策' })) // 恢复
    expect(colOther.getByText(/二期范围砍半/)).toBeTruthy()
  })
})

// S46（v0.51，K29）通知收件箱冒烟：推送记录列表渲染（类型/状态/标题/正文）
describe('S46 通知收件箱（v0.51）', () => {
  it('S46-4: 通知页渲染本人推送记录（类型标签/投递状态/标题/正文）', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/v1/pushes')) {
        return new Response(JSON.stringify({
          pushes: [{
            id: 1, pushType: 'daily_report', title: '项目大脑日报 2026-10-10', body: '【我的任务】未完 3 项',
            status: 'skipped', error: '飞书凭证未配置', createdAt: 1760000000000,
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ member: { id: 1, name: '甲', role: 'member' } }), { status: 200 })
    }) as unknown as typeof fetch
    location.hash = '#/pushes'
    render(<StoreProvider><App /></StoreProvider>)
    expect(await screen.findByText('项目大脑日报 2026-10-10')).toBeTruthy()
    expect(screen.getByText('日报')).toBeTruthy() // 类型中文标签
    expect(screen.getByText('未投递')).toBeTruthy() // skipped 中文状态
    expect(screen.getByText(/未完 3 项/)).toBeTruthy()
  })
})

// S47（v0.52，K30）LLM 用量摘要冒烟：配置台 LLM 卡片展示近 7 天用量表
describe('S47 LLM 用量记账（v0.52）', () => {
  it('S47-4: 配置台 LLM 卡片展示近 7 天用量摘要（用途/调用数/token/失败）', async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/v1/admin/llm-usage')) {
        return new Response(JSON.stringify({
          days: 7,
          byPurpose: [{ purpose: 'extraction', calls: 42, promptTokens: 1000, completionTokens: 200, avgDurationMs: 800, errors: 1 }],
          byDay: [{ day: '2026-10-10', calls: 42, tokens: 1200, errors: 1 }],
        }), { status: 200 })
      }
      if (url.startsWith('/api/v1/admin/settings')) {
        return new Response(JSON.stringify({
          llm: { provider: 'deepseek', deepseek: { apiKey: '', baseUrl: '', model: '' }, 'glm-coding': { apiKey: '', baseUrl: '', model: '' }, timeoutMs: 120000 },
          'im.feishu': { appId: '', appSecret: '' }, calendar: { feishuCalendarId: '' },
        }), { status: 200 })
      }
      return new Response(JSON.stringify({ member: { id: 1, name: '甲', role: 'admin' } }), { status: 200 })
    }) as unknown as typeof fetch
    location.hash = '#/admin/integrations/llm'
    const { default: Admin } = await import('./pages/Admin')
    render(<StoreProvider><Admin section="integrations" tab="llm" /></StoreProvider>)
    const usage = await screen.findByTestId('llm-usage')
    expect(within(usage).getByText('extraction')).toBeTruthy()
    expect(within(usage).getByText('42')).toBeTruthy()
    expect(within(usage).getByText('1000/200')).toBeTruthy()
  })
})

// —— S66（v0.73 建 / v0.75 K55 展示改版）我的任务工作台：统计带 + 项目分组 todolist 清单 + 未排期沉底 ——
describe('S66 我的任务工作台', () => {
  // 日期相对北京今日构造（K16：不 UTC 反解），保证任何时区/任何跑测日形态稳定
  const shift = (iso: string, n: number) => {
    const [y, m, d] = iso.split('-').map(Number)
    const t = new Date(Date.UTC(y!, m! - 1, d! + n))
    return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, '0')}-${String(t.getUTCDate()).padStart(2, '0')}`
  }
  const T = bjToday()
  const board: MyTasksBoard = {
    today: T,
    stats: { total: 4, overdue: 1, dueThisWeek: 1, pending: 2 },
    projects: [
      {
        projectId: 11, projectName: '客户A系统',
        tasks: [
          { id: 101, title: '联调接口', status: 'doing', kind: 'work', planStartDate: shift(T, -40), planEndDate: shift(T, 5), projectId: 11, projectName: '客户A系统', isReminder: false, overdueDays: 0 },
          { id: 102, title: '逾期未完的活', status: 'todo', kind: 'work', planStartDate: null, planEndDate: shift(T, -4), projectId: 11, projectName: '客户A系统', isReminder: false, overdueDays: 4 },
        ],
      },
      {
        projectId: 22, projectName: '客户B小程序',
        tasks: [
          { id: 201, title: '给客户发周报', status: 'todo', kind: 'reminder', planStartDate: null, planEndDate: shift(T, 1), projectId: 22, projectName: '客户B小程序', isReminder: true, overdueDays: 0 },
          { id: 202, title: '还没排期', status: 'todo', kind: 'work', planStartDate: null, planEndDate: null, projectId: 22, projectName: '客户B小程序', isReminder: false, overdueDays: 0 },
        ],
      },
    ],
    routine: [], // S66-5 今日常态区（专测单独构造夹具）
  }
  const myFetch = vi.fn(async () =>
    new Response(JSON.stringify(board), { status: 200 })
  ) as unknown as typeof fetch

  it('S66-2: 页首统计带四项计数渲染（逾期红、本周黄、待确认蓝）', async () => {
    globalThis.fetch = myFetch
    render(<StoreProvider><MyTasks /></StoreProvider>)
    expect(await screen.findByTestId('myt-masthead')).toBeTruthy()
    expect(document.querySelector('[data-testid="myt-stat-total"]')!.textContent).toContain('4')
    const overdue = document.querySelector('[data-testid="myt-stat-overdue"]')!
    expect(overdue.textContent).toContain('1')
    expect(overdue.querySelector('div:nth-child(2)')!.className).toContain('text-[var(--color-bad)]')
    expect(document.querySelector('[data-testid="myt-stat-week"]')!.textContent).toContain('1')
    expect(document.querySelector('[data-testid="myt-stat-pending"]')!.textContent).toContain('2')
  })

  it('S66-1 + S66-3: 按项目分组 todolist 清单（按时间升序）+ 逾期整行红提示 + ⏰ 标注 + 未排期沉底，且不再渲染甘特', async () => {
    globalThis.fetch = myFetch
    render(<StoreProvider><MyTasks /></StoreProvider>)
    // 项目分组（两组，组名即详情页链接锚文本）
    const groups = await waitFor(() => {
      const els = Array.from(document.querySelectorAll('[data-testid="myt-project"]')) as HTMLElement[]
      expect(els.length).toBe(2)
      return els
    })
    expect(groups[0]!.textContent).toContain('客户A系统')
    expect(groups[1]!.textContent).toContain('客户B小程序')
    // K55 去甘特化：全页不再有甘特条 / 今日线 / 月刻度
    expect(document.querySelector('[data-testid="gantt-bar"]')).toBeNull()
    expect(document.querySelector('[data-testid="gantt-today"]')).toBeNull()
    expect(document.querySelector('[data-testid="gantt-tick"]')).toBeNull()
    // 清单行按计划时间升序：A 组「逾期未完的活」（交付 T-4）排在「联调接口」（T+5 到期）之前
    const g = groups[0]!
    const rows = Array.from(g.querySelectorAll('[data-testid="myt-task-row"]')) as HTMLElement[]
    expect(rows.length).toBe(2)
    const [a, b] = rows.map((r) => r.textContent!)
    expect(a).toContain('逾期未完的活')
    expect(b).toContain('联调接口')
    expect(a!).toContain('逾期 4 天')
    // 逾期整行红提示：行底红晕 + 红日期（S30-4 deadline 式「交付 YYYY-MM-DD」）
    const overdueRow = rows[0]!
    expect(overdueRow.className).toContain('bg-[var(--color-bad-soft)]')
    const overdueDate = overdueRow.querySelector('[data-testid="myt-task-date"]') as HTMLElement
    expect(overdueDate.textContent).toContain(`交付 ${shift(T, -4)}`)
    expect(overdueDate.className).toContain('text-[var(--color-bad)]')
    // 日期文案四式之一（S30-4 区间式）直接展示在行内，不藏在 tooltip
    const rangeDate = rows[1]!.querySelector('[data-testid="myt-task-date"]') as HTMLElement
    expect(rangeDate.textContent).toContain(`${shift(T, -40)} ~ ${shift(T, 5)}`)
    // 「前往项目 →」与项目名同为链接（此前 aside 是纯文本，形似链接却不可点）
    const gotoLinks = Array.from(groups[1]!.querySelectorAll('a[href="#/projects/22"]'))
    expect(gotoLinks.length).toBe(2) // 项目名 + 前往项目 →
    expect(gotoLinks.some((a) => (a.textContent || '').includes('前往项目'))).toBe(true)
    // 纯提醒 ⏰ 标注 + 未排期沉底不进清单主体
    expect(groups[1]!.querySelectorAll('[data-testid="myt-reminder"]').length).toBe(1)
    const unsched = groups[1]!.querySelector('[data-testid="unscheduled-group"]') as HTMLElement
    expect(unsched.textContent).toContain('还没排期')
    expect(unsched.textContent).toContain('未排期（1）')
  })

  it('S66-4: 清单行就地快改——标题/状态（done 移出未完清单）与未排期补交付日，均走 PATCH /api/v1/tasks/:id 并刷新重排', async () => {
    // 有状态 mock：PATCH 就地改夹具（done 移出，同服务器口径），GET 返回改后看板
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
    const state: typeof board = JSON.parse(JSON.stringify(board))
    const editFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/api/v1/tasks/')) {
        const body = JSON.parse(String(init?.body || '{}'))
        calls.push({ url, method: init?.method || 'PATCH', body })
        const id = Number(url.split('/').pop())
        for (const g of state.projects) {
          const t = g.tasks.find((x) => x.id === id)
          if (t) Object.assign(t, body)
        }
        state.projects = state.projects.map((g) => ({ ...g, tasks: g.tasks.filter((t: { status: string }) => t.status !== 'done') }))
        return new Response(JSON.stringify({ ok: true }), { status: 200 })
      }
      return new Response(JSON.stringify(state), { status: 200 })
    }) as unknown as typeof fetch
    globalThis.fetch = editFetch
    render(<StoreProvider><MyTasks /></StoreProvider>)

    // 标题就地改：点「联调接口」→ 输入框 → 回车提交 → PATCH + 刷新出新标题
    const groupA = await waitFor(() => {
      const els = Array.from(document.querySelectorAll('[data-testid="myt-project"]')) as HTMLElement[]
      expect(els.length).toBe(2)
      return els[0]!
    })
    fireEvent.click(within(groupA).getByText('联调接口'))
    const titleInput = within(groupA).getByDisplayValue('联调接口') as HTMLInputElement
    fireEvent.change(titleInput, { target: { value: '联调接口-v2' } })
    fireEvent.keyDown(titleInput, { key: 'Enter' })
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/tasks/101') && c.body.title === '联调接口-v2')).toBe(true))
    await waitFor(() => expect(within(groupA).getByText('联调接口-v2')).toBeTruthy())

    // 状态就地改 done：行内下拉（首行=逾期未完的活 102）→ PATCH status=done → 移出未完清单
    const rowsA = () => Array.from(groupA.querySelectorAll('[data-testid="myt-task-row"]'))
    expect(rowsA().length).toBe(2)
    const statusSelect = rowsA()[0]!.querySelector('select') as HTMLSelectElement
    expect(statusSelect.value).toBe('todo')
    fireEvent.change(statusSelect, { target: { value: 'done' } })
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/tasks/102') && c.body.status === 'done')).toBe(true))
    await waitFor(() => {
      expect(rowsA().length).toBe(1)
      expect(groupA.textContent).not.toContain('逾期未完的活')
    })

    // 未排期 chip 就地补交付日（202 还没排期）→ PATCH planEndDate → 进入清单排序、未排期组消失
    const groupB = (Array.from(document.querySelectorAll('[data-testid="myt-project"]')) as HTMLElement[])[1]!
    fireEvent.click(within(groupB).getByText('补交付日'))
    const dateInput = groupB.querySelector('input[type="date"]') as HTMLInputElement
    fireEvent.change(dateInput, { target: { value: shift(T, 7) } })
    fireEvent.keyDown(dateInput, { key: 'Enter' })
    await waitFor(() => expect(calls.some((c) => c.url.endsWith('/tasks/202') && c.body.planEndDate === shift(T, 7))).toBe(true))
    await waitFor(() => {
      expect(groupB.querySelector('[data-testid="unscheduled-group"]')).toBeNull()
      expect(groupB.querySelectorAll('[data-testid="myt-task-row"]').length).toBe(2)
      expect(groupB.textContent).toContain('还没排期')
      expect(groupB.textContent).toContain(`交付 ${shift(T, 7)}`)
    })
  })

  it('S66-1: #/my 路由可达，侧边栏含「我的任务」入口', async () => {
    const appFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/v1/my-tasks')) return new Response(JSON.stringify(board), { status: 200 })
      return new Response(JSON.stringify({ member: { id: 1, name: '甲', role: 'admin' } }), { status: 200 })
    }) as unknown as typeof fetch
    globalThis.fetch = appFetch
    location.hash = '#/my'
    render(<StoreProvider><App /></StoreProvider>)
    expect(await screen.findByTestId('myt-masthead')).toBeTruthy()
    expect(screen.getByRole('link', { name: '我的任务' })).toBeTruthy()
  })

  it('S66-5: 今日常态任务区——频次标签 + 今日完成计数 + 三档就地打卡走 daily-board 通道；无 routine 时区块不渲染', async () => {
    const routineBoard: MyTasksBoard = {
      ...board,
      routine: [
        {
          projectId: 33, projectName: '常态运营',
          // 引擎出参序：未做→跳过→完成
          tasks: [
            { id: 301, title: '每日盘点', cadenceLabel: '每天', status: 'pending' },
            { id: 302, title: '已跳过的常态活', cadenceLabel: '每天', status: 'skip' },
            { id: 303, title: '已完成的常态活', cadenceLabel: '每周三', status: 'done' },
          ],
        },
      ],
    }
    const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = []
    const routineFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/daily-board')) {
        calls.push({ url, method: init?.method || 'POST', body: JSON.parse(String(init?.body || '{}')) })
        return new Response(JSON.stringify({ ok: true }), { status: 201 })
      }
      return new Response(JSON.stringify(routineBoard), { status: 200 })
    }) as unknown as typeof fetch
    globalThis.fetch = routineFetch
    render(<StoreProvider><MyTasks /></StoreProvider>)

    const section = await screen.findByTestId('myt-routine')
    expect(section.textContent).toContain('今日常态任务')
    expect(section.textContent).toContain('今日完成 1/3')
    expect(section.textContent).toContain('每周三') // 频次标签可见
    const proj = section.querySelector('[data-testid="myt-routine-project"]') as HTMLElement
    expect((proj.querySelector('a') as HTMLAnchorElement).getAttribute('href')).toBe('#/projects/33')
    // 打卡行为只有三档（不是任务状态七档）：301 未做 → 改完成 → POST /api/v1/projects/33/daily-board
    const rows = Array.from(section.querySelectorAll('[data-testid="myt-routine-row"]')) as HTMLElement[]
    expect(rows.length).toBe(3)
    const select = rows[0]!.querySelector('select') as HTMLSelectElement
    expect(select.value).toBe('pending')
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.value)
    expect(options).toEqual(['pending', 'done', 'skip'])
    fireEvent.change(select, { target: { value: 'done' } })
    await waitFor(() => expect(calls.length).toBe(1))
    expect(calls[0]!.method).toBe('POST')
    expect(calls[0]!.url.endsWith('/api/v1/projects/33/daily-board')).toBe(true)
    expect(calls[0]!.body).toMatchObject({ taskId: 301, day: T, status: 'done' })

    // 无当日适用常态任务：区块不渲染（其余页面照常）
    globalThis.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ...board, routine: [] }), { status: 200 })
    ) as unknown as typeof fetch
    cleanup()
    render(<StoreProvider><MyTasks /></StoreProvider>)
    await screen.findByTestId('myt-masthead')
    expect(document.querySelector('[data-testid="myt-routine"]')).toBeNull()
  })
})

describe('S72 常态项目关闭「生成项目汇总」（v0.84）', () => {
  const json = (data: unknown) => new Response(JSON.stringify(data), { status: 200 })
  const wikiBinding = { id: 1, projectId: 1, spaceId: 'sp1', nodeToken: 'n1', objToken: 'o1', title: '知识页', createdAt: 1760000000000, updatedAt: 1760000000000 }
  const mkDetail = (kind: 'routine' | 'delivery') => ({
    id: 1, name: kind === 'routine' ? '常态项目甲' : '交付项目甲', kind,
    templateCode: 'lianmai_365', projectTypeId: 1, typeName: '365连麦',
    status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
    planStartDate: null, planEndDate: kind === 'delivery' ? '2026-11-09' : null, daysToDelivery: null,
    tasksTotal: 0, tasksDone: 0, tasks: [], milestones: [],
  })
  const board = {
    projectId: 1, span: 'week', start: '2026-10-27', end: '2026-11-02',
    days: ['2026-10-27', '2026-10-28'], prevAnchor: '2026-10-20', nextAnchor: '2026-11-03',
    tasks: [], summary: { tasks: 0, applicableCells: 0, done: 0, skip: 0, pending: 0, perDay: [] },
  }
  let detailKind: 'routine' | 'delivery' = 'routine'
  const s72Fetch = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role: 'admin' } })
    if (url.includes('/daily-board')) return json(board)
    if (url.includes('/wiki-archive')) return json({ run: null })
    if (url.includes('/wiki')) return json({ wiki: wikiBinding })
    if (url.startsWith('/api/v1/projects/1/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/1')) return json(mkDetail(detailKind))
    if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }] })
    if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
    if (url.startsWith('/api/v1/project-types')) return json({ types: [] })
    return json({})
  })
  beforeEach(() => {
    cleanup()
    s72Fetch.mockClear()
    globalThis.fetch = s72Fetch as unknown as typeof fetch
  })

  it('S72-3: 常态项目详情页不渲染「生成项目汇总」按钮；交付项目原样', async () => {
    detailKind = 'routine'
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    await screen.findByText('常态项目甲')
    expect(screen.queryByRole('button', { name: '生成项目汇总' })).toBeNull()
    // 绑定/换绑不受影响（知识库卡照常，只关归档入口）
    expect(screen.getByRole('button', { name: '换绑' })).toBeTruthy()

    cleanup()
    detailKind = 'delivery'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    await screen.findByText('交付项目甲')
    expect(screen.getByRole('button', { name: '生成项目汇总' })).toBeTruthy()
  })
})

// S79-7（v0.94.2 修订）：销售域配置台入口——①外部依赖「销售域」Tab 可见（钉 tab 条索引 bug：
// IntegrationAdmin 曾硬编码 ADMIN_SECTIONS[2]（=users），S67 插入 scheduler 后索引顶偏、销售域 tab 不可见）；
// ②三坐标输入框（chatId/baseToken/tableId）；③定时任务页含销售两项（cron+开关）
describe('S79-7 销售域配置台入口（v0.94.2）', () => {
  it('Admin：外部依赖页 tab 条含「销售域」，三坐标输入框渲染（索引 bug 修复锚点）', async () => {
    location.hash = '#/admin/integrations/sales'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      member: { id: 1, name: '甲', role: 'admin' },
      sales: { chatId: 'oc_test_sales', baseToken: 'BASE123', tableId: 'tblTBL456' },
      'im.feishu': { appId: 'cli_x', appSecret: '' },
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="integrations" tab="sales" /></StoreProvider>)
    expect(screen.getByRole('button', { name: '销售域' })).toBeTruthy() // tab 条可见（修复前显示 users 的 tabs）
    expect((await screen.findByLabelText(/报单群 chat_id/)) as HTMLInputElement).toBeTruthy()
    expect((screen.getByLabelText(/多维表格 base_token/) as HTMLInputElement).value).toBe('BASE123')
    expect((screen.getByLabelText(/成交登记总表 table_id/) as HTMLInputElement).value).toBe('tblTBL456')
    expect(screen.getByText(/不要手动改总表字段名/)).toBeTruthy()
  })
  it('Admin：定时任务页含销售报单抽取与每日汇总播报两行（cron 输入 + 开关）', async () => {
    location.hash = '#/admin/scheduler/tasks'
    const sFetch = vi.fn(async () => new Response(JSON.stringify({
      member: { id: 1, name: '甲', role: 'admin' },
      scheduler: {
        extractionCron: '0 * * * *', extractionEnabled: true,
        salesCron: '*/30 * * * *', salesEnabled: false,
        salesReportCron: '0 20 * * *', salesReportEnabled: false,
      },
      reminder: { fireAfterHour: 9 },
    }), { status: 200 }))
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="scheduler" tab="tasks" /></StoreProvider>)
    expect((await screen.findByLabelText(/销售报单抽取/)) as HTMLInputElement).toBeTruthy()
    expect((screen.getByLabelText(/销售每日汇总播报/) as HTMLInputElement).value).toBe('0 20 * * *')
    expect(screen.getByText(/拉报单群消息记账 \+ 同步多维表格 \+ 凭证截图归档/)).toBeTruthy()
  })
})

// PRD S82（v0.97，K85）冒烟：项目详情页「外部用户」卡片——名单可读；牵头人/管理员可生成邀请码（码只显示一次）；
// 未用邀请码可停用；普通成员无管理入口（服务端 403 是安全边界，前端隐藏只是体验）。
describe('S82 项目级外部身份与邀请码（v0.97）', () => {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
  const detail = {
    id: 1, name: '项目甲', templateCode: 'lianmai_365', projectTypeId: 1, typeName: '365连麦',
    status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
    planStartDate: null, planEndDate: null, daysToDelivery: null, tasksTotal: 0, tasksDone: 0, tasks: [], milestones: [],
  }
  let role = 'admin' // admin：member id 1（=牵头人）；member：member id 2（非牵头人）
  const extFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const me = role === 'admin' ? 1 : 2
    if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: me, name: '甲', role } })
    if (url.includes('/external-users/invites') && method === 'POST') {
      return json({ invite: { id: 9, projectId: 1, label: null, maxUses: 1, usedCount: 0, expiresAt: 1761000000000, createdAt: 1760000000000, code: '7QK2-M4XP' } }, 201)
    }
    if (url.includes('/external-users/invites')) {
      return json({ invites: [{ id: 5, projectId: 1, label: '待用', maxUses: 5, usedCount: 1, expiresAt: 1761000000000, createdAt: 1760000000000 }] })
    }
    if (url.includes('/external-users')) {
      return json({ externalUsers: [{ id: 2, projectId: 1, platform: 'feishu', openId: 'ou_wang', name: '王老师', status: 'active', boundAt: 1760000000000, revokedAt: null, createdAt: 1760000000000, updatedAt: 1760000000000 }] })
    }
    if (url.startsWith('/api/v1/projects/1/events')) return json({ events: [] })
    if (url.startsWith('/api/v1/projects/1')) return json(detail)
    if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }] })
    if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
    return json({ tasks: [] })
  })
  beforeEach(() => {
    cleanup()
    role = 'admin'
    extFetch.mockClear()
    globalThis.fetch = extFetch as unknown as typeof fetch
  })

  it('S82-7: 项目详情页「外部用户」卡片——名单与未用邀请码可见；生成邀请码后码只显示一次；普通成员只读', async () => {
    location.hash = '#/projects/1'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const list = await screen.findByTestId('external-user-list')
    expect(await within(list).findByText('王老师')).toBeTruthy()
    expect(within(list).getByText('有效')).toBeTruthy()
    expect(within(list).getAllByTestId('external-invite-row')).toHaveLength(1)
    expect(within(list).getByRole('button', { name: '吊销' })).toBeTruthy()
    expect(within(list).getByRole('button', { name: '停用' })).toBeTruthy()

    // 生成邀请码：弹窗填备注 → 生成 → 码回显一次（弹窗不自动关）；请求体带 label 与缺省次数 1
    fireEvent.click(screen.getByRole('button', { name: '生成邀请码' }))
    fireEvent.change(await screen.findByPlaceholderText('如：王老师'), { target: { value: '李同学' } })
    fireEvent.click(screen.getByRole('button', { name: '生成' }))
    expect((await screen.findByTestId('external-invite-code')).textContent).toBe('7QK2-M4XP')
    const call = extFetch.mock.calls.find(([u, init]) => String(u).includes('/external-users/invites') && init?.method === 'POST')
    expect(call).toBeTruthy()
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ label: '李同学', maxUses: 1 })
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    expect(screen.queryByTestId('external-invite-code')).toBeNull()

    // 普通成员（非牵头人）：名单仍可读，无生成 / 吊销 / 停用入口
    cleanup()
    role = 'member'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const list2 = await screen.findByTestId('external-user-list')
    expect(await within(list2).findByText('王老师')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '生成邀请码' })).toBeNull()
    expect(screen.queryByRole('button', { name: '吊销' })).toBeNull()
    expect(screen.queryByRole('button', { name: '停用' })).toBeNull()
  })
})

describe('S89 常驻外部用户（v0.99.15）', () => {
  const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status })
  const row = (over: Partial<import('./types').StandingExternalUserRow>): import('./types').StandingExternalUserRow =>
    ({ id: 1, platform: 'feishu', openId: 'ou_joy', name: 'Joy', status: 'active', revokedAt: null, createdAt: 1760000000000, updatedAt: 1760000000000, activeProjects: 2, ...over })
  beforeEach(() => { cleanup(); vi.restoreAllMocks() })

  it('S89-6a: 配置台「项目管理→常驻外部用户」——名单 / 在跑项目数 / 停用与恢复 / 新增带入称呼与 open_id / 补绑全部', async () => {
    location.hash = '#/admin/project/external-users'
    const sFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); const method = init?.method ?? 'GET'
      if (url.includes('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role: 'admin' } })
      if (url.includes('/api/v1/admin/standing-external-users/backfill') && method === 'POST') return json({ bound: 3 })
      if (url.includes('/api/v1/admin/standing-external-users') && method === 'POST') return json({ standing: row({ id: 3, name: '真实Reality', openId: 'ou_reality' }), bound: 4 }, 201)
      if (url.includes('/api/v1/admin/standing-external-users')) return json({ standingExternalUsers: [row({ id: 1 }), row({ id: 2, name: '临时合作', openId: 'ou_temp', status: 'revoked', activeProjects: 0, revokedAt: 1760000000000 })] })
      return json({})
    })
    globalThis.fetch = sFetch as unknown as typeof fetch
    render(<StoreProvider><Admin section="project" tab="external-users" /></StoreProvider>)
    const list = await screen.findByTestId('standing-external-user-list')
    expect(await within(list).findByText('Joy')).toBeTruthy()
    expect(within(list).getAllByText('有效')).toHaveLength(1)
    expect(within(list).getByText('在跑项目 2')).toBeTruthy()
    expect(within(list).getByText('已停用')).toBeTruthy()
    expect(within(list).getByRole('button', { name: '停用' })).toBeTruthy()
    expect(within(list).getByRole('button', { name: '恢复' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '补绑全部在跑项目' })).toBeTruthy()
    // 新增：称呼 + open_id → POST
    fireEvent.change(screen.getByLabelText('常驻称呼'), { target: { value: '真实Reality' } })
    fireEvent.change(screen.getByLabelText('常驻 open_id'), { target: { value: ' ou_reality ' } })
    fireEvent.click(screen.getByRole('button', { name: '新增并绑定在跑项目' }))
    await waitFor(() => {
      const calls = sFetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit?]>
      const call = calls.find(([u, init]) => String(u).endsWith('/api/v1/admin/standing-external-users') && init?.method === 'POST')
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ platform: 'feishu', openId: 'ou_reality', name: '真实Reality' })
    })
    fireEvent.click(screen.getByRole('button', { name: '补绑全部在跑项目' }))
    await waitFor(() => {
      const calls = sFetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit?]>
      expect(calls.some(([u, init]) => String(u).includes('/standing-external-users/backfill') && init?.method === 'POST')).toBe(true)
    })
  })

  it('S89-6b: 项目页「外部用户」行「设为常驻」——仅管理员可见，点击带入该行称呼与 open_id', async () => {
    const detail = { id: 1, name: '项目甲', templateCode: 'lianmai_365', projectTypeId: 1, typeName: '365连麦',
      status: 'active', priority: 'medium', leadMemberId: 1, leadName: '张三', clientName: null,
      planStartDate: null, planEndDate: null, daysToDelivery: null, tasksTotal: 0, tasksDone: 0, tasks: [], milestones: [] }
    let role = 'admin'
    const pFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input); const method = init?.method ?? 'GET'
      if (url.startsWith('/api/v1/auth/me')) return json({ member: { id: 1, name: '甲', role } })
      if (url.includes('/api/v1/admin/standing-external-users') && method === 'POST') return json({ standing: row({ id: 1, name: '王老师', openId: 'ou_wang' }), bound: 5 }, 201)
      if (url.includes('/external-users/invites')) return json({ invites: [] })
      if (url.includes('/external-users')) return json({ externalUsers: [{ id: 2, projectId: 1, platform: 'feishu', openId: 'ou_wang', name: '王老师', status: 'active', boundAt: 1760000000000, revokedAt: null, createdAt: 1760000000000, updatedAt: 1760000000000 }] })
      if (url.startsWith('/api/v1/projects/1/events')) return json({ events: [] })
      if (url.startsWith('/api/v1/projects/1')) return json(detail)
      if (url.startsWith('/api/v1/members')) return json({ members: [{ id: 1, name: '张三', status: 'active' }] })
      if (url.startsWith('/api/v1/channels')) return json({ channels: [] })
      return json({ tasks: [] })
    })
    globalThis.fetch = pFetch as unknown as typeof fetch
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const list = await screen.findByTestId('external-user-list')
    expect(await within(list).findByText('王老师')).toBeTruthy()
    const setBtn = within(list).getByRole('button', { name: '设为常驻' })
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    fireEvent.click(setBtn)
    await waitFor(() => {
      const calls = pFetch.mock.calls as unknown as Array<[RequestInfo | URL, RequestInit?]>
      const call = calls.find(([u, init]) => String(u).endsWith('/api/v1/admin/standing-external-users') && init?.method === 'POST')
      expect(call).toBeTruthy()
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({ platform: 'feishu', openId: 'ou_wang', name: '王老师' })
    })
    // 普通成员：无「设为常驻」入口
    cleanup(); role = 'member'
    render(<StoreProvider><ProjectDetail id={1} /></StoreProvider>)
    const list2 = await screen.findByTestId('external-user-list')
    expect(await within(list2).findByText('王老师')).toBeTruthy()
    expect(screen.queryByRole('button', { name: '设为常驻' })).toBeNull()
  })
})
