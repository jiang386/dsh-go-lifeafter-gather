import { randomUUID } from 'node:crypto'

const ACTIVE_STATUSES = new Set(['running', 'paused', 'needs_user'])
const COORDINATE_STEPS = new Set(['tap', 'long', 'swipe'])
const SCREEN_STEPS = new Set(['screen', 'plan'])
const STEP_KEYS = {
  tap: new Set(['type', 'x', 'y']),
  long: new Set(['type', 'x', 'y']),
  swipe: new Set(['type', 'x', 'y', 'x2', 'y2', 'durationMs']),
  open: new Set(['type', 'app']),
  key: new Set(['type', 'key']),
  screen: new Set(['type']),
  plan: new Set(['type']),
}
const PHASE_ROUTES = {
  startup: 'startup',
  recovery: 'recovery',
  login: 'login',
  team_invite: 'invite',
  team_accept: 'accept',
  combat: 'combat',
  mail: 'mail',
}

export class GatherError extends Error {
  constructor(message) {
    super(message)
    this.name = 'GatherError'
  }
}

function fail(message) {
  throw new GatherError(message)
}

function object(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(`${path} 必须是对象`)
  return value
}

function integer(value, path, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(`${path} 必须是 ${min}–${max} 之间的整数`)
  }
  return value
}

function text(value, path, maxLength = 200) {
  if (typeof value !== 'string' || value.trim() === '' || value.length > maxLength) {
    fail(`${path} 必须是 1–${maxLength} 个字符的非空字符串`)
  }
  return value.trim()
}

function onlyKeys(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${path} 不支持字段 ${key}`)
  }
}

function coordinate(value, path) {
  return integer(value, path, { max: 100000 })
}

function normalizeStep(raw, path) {
  object(raw, path)
  const type = text(raw.type, `${path}.type`, 20)
  const allowed = STEP_KEYS[type]
  if (!allowed) fail(`${path}.type 仅支持 tap、long、swipe、open、key、screen、plan`)
  onlyKeys(raw, allowed, path)

  if (type === 'tap' || type === 'long') {
    return { type, x: coordinate(raw.x, `${path}.x`), y: coordinate(raw.y, `${path}.y`) }
  }
  if (type === 'swipe') {
    const step = {
      type,
      x: coordinate(raw.x, `${path}.x`),
      y: coordinate(raw.y, `${path}.y`),
      x2: coordinate(raw.x2, `${path}.x2`),
      y2: coordinate(raw.y2, `${path}.y2`),
    }
    if (raw.durationMs !== undefined) {
      step.durationMs = integer(raw.durationMs, `${path}.durationMs`, { min: 100, max: 2000 })
    }
    return step
  }
  if (type === 'open') return { type, app: text(raw.app, `${path}.app`) }
  if (type === 'key') {
    if (!['back', 'home', 'recents', 'notifications'].includes(raw.key)) {
      fail(`${path}.key 仅支持 back、home、recents、notifications`)
    }
    return { type, key: raw.key }
  }
  return { type }
}

function normalizeRoute(raw, path, { planAtEnd = false } = {}) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 30) fail(`${path} 必须包含 1–30 个步骤`)
  return raw.map((step, index) => {
    const normalized = normalizeStep(step, `${path}[${index}]`)
    if (planAtEnd && normalized.type === 'plan' && (index !== raw.length - 1 || raw.length < 2)) {
      fail(`${path} 中 plan 只能作为最后一步，且前面至少有一个具体动作`)
    }
    return normalized
  })
}

function normalizeAutopilot(raw, items) {
  if (raw === undefined) return undefined
  object(raw, 'autopilot')
  onlyKeys(raw, new Set([
    'app', 'role', 'teamWaitSeconds', 'mailAtPercent', 'mailItems',
    'startupRoute', 'recoveryRoute', 'loginRoute', 'inviteRoute', 'acceptRoute', 'combatRoute', 'mailRoute',
  ]), 'autopilot')
  const app = text(raw.app, 'autopilot.app')
  const role = raw.role ?? 'solo'
  if (!['solo', 'leader', 'member'].includes(role)) fail('autopilot.role 仅支持 solo、leader、member')
  const teamWaitSeconds = raw.teamWaitSeconds === undefined
    ? 600
    : integer(raw.teamWaitSeconds, 'autopilot.teamWaitSeconds', { min: 0, max: 3600 })
  const mailItems = raw.mailItems ?? []
  if (!Array.isArray(mailItems) || mailItems.length > 20) fail('autopilot.mailItems 必须是不超过 20 项的数组')
  const targetNames = new Set(items.map(item => item.name))
  const seen = new Set()
  const normalizedMailItems = mailItems.map((name, index) => {
    const normalized = text(name, `autopilot.mailItems[${index}]`, 40)
    if (seen.has(normalized)) fail(`autopilot.mailItems 中 ${normalized} 重复`)
    if (targetNames.has(normalized)) fail(`当前采集目标 ${normalized} 受保护，不能同时列入邮寄项`)
    seen.add(normalized)
    return normalized
  })
  if (normalizedMailItems.length === 0 && (raw.mailRoute !== undefined || raw.mailAtPercent !== undefined)) {
    fail('配置 mailRoute 或 mailAtPercent 前必须提供 autopilot.mailItems')
  }
  const mailAtPercent = raw.mailAtPercent === undefined
    ? 75
    : integer(raw.mailAtPercent, 'autopilot.mailAtPercent', { min: 10, max: 100 })
  const plan = () => [{ type: 'plan' }]
  const launch = () => [{ type: 'open', app }, { type: 'plan' }]
  const route = (key, fallback) => raw[key] === undefined
    ? fallback
    : normalizeRoute(raw[key], `autopilot.${key}`)
  return {
    app,
    role,
    teamWaitSeconds,
    mailAtPercent,
    mailItems: normalizedMailItems,
    routes: {
      startup: route('startupRoute', launch()),
      recovery: route('recoveryRoute', launch()),
      login: route('loginRoute', plan()),
      ...role === 'leader' ? { invite: route('inviteRoute', plan()) } : {},
      ...role === 'member' ? { accept: route('acceptRoute', plan()) } : {},
      ...role === 'leader' ? { combat: route('combatRoute', plan()) } : {},
      ...normalizedMailItems.length > 0 ? { mail: route('mailRoute', plan()) } : {},
    },
  }
}

function normalizeStart(args) {
  object(args, 'args')
  if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 20) {
    fail('items 必须包含 1–20 个采集项')
  }
  const names = new Set()
  const items = args.items.map((raw, index) => {
    const path = `items[${index}]`
    object(raw, path)
    onlyKeys(raw, new Set(['name', 'target', 'current', 'route']), path)
    const name = text(raw.name, `${path}.name`, 40)
    if (names.has(name)) fail(`采集项名称重复：${name}`)
    names.add(name)
    const target = integer(raw.target, `${path}.target`, { min: 1, max: 1000000 })
    const current = raw.current === undefined
      ? 0
      : integer(raw.current, `${path}.current`, { max: 1000000 })
    return {
      name,
      target,
      current,
      route: normalizeRoute(raw.route, `${path}.route`),
      cycles: 0,
      noProgress: 0,
      cycleStartCurrent: current,
    }
  })
  return {
    items,
    maxCycles: args.maxCycles === undefined
      ? 20
      : integer(args.maxCycles, 'maxCycles', { min: 1, max: 200 }),
    maxNoProgress: args.maxNoProgress === undefined
      ? 3
      : integer(args.maxNoProgress, 'maxNoProgress', { min: 1, max: 10 }),
    autopilot: normalizeAutopilot(args.autopilot, items),
  }
}

function normalizeObserved(raw, items) {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > items.length) fail('observed 必须是不超过清单项数的数组')
  const byName = new Map(items.map(item => [item.name, item]))
  const seen = new Set()
  return raw.map((entry, index) => {
    const path = `observed[${index}]`
    object(entry, path)
    onlyKeys(entry, new Set(['name', 'count']), path)
    const name = text(entry.name, `${path}.name`, 40)
    if (seen.has(name)) fail(`observed 中 ${name} 重复`)
    seen.add(name)
    const item = byName.get(name)
    if (!item) fail(`observed 包含未知采集项：${name}`)
    return { item, count: integer(entry.count, `${path}.count`, { max: 1000000 }) }
  })
}

function normalizeUi(raw) {
  if (raw === undefined) return undefined
  object(raw, 'ui')
  onlyKeys(raw, new Set(['state', 'team', 'teamSize', 'bagUsed', 'bagCapacity', 'mailNeeded']), 'ui')
  if (raw.state !== undefined && !['ready', 'login', 'loading', 'disconnected', 'blocked'].includes(raw.state)) {
    fail('ui.state 仅支持 ready、login、loading、disconnected、blocked')
  }
  if (raw.team !== undefined && !['none', 'invited', 'joined'].includes(raw.team)) {
    fail('ui.team 仅支持 none、invited、joined')
  }
  if ((raw.bagUsed === undefined) !== (raw.bagCapacity === undefined)) {
    fail('ui.bagUsed 和 ui.bagCapacity 必须同时提供')
  }
  if (raw.mailNeeded !== undefined && typeof raw.mailNeeded !== 'boolean') fail('ui.mailNeeded 必须是布尔值')
  return {
    ...raw.state === undefined ? {} : { state: raw.state },
    ...raw.team === undefined ? {} : { team: raw.team },
    ...raw.teamSize === undefined ? {} : { teamSize: integer(raw.teamSize, 'ui.teamSize', { max: 8 }) },
    ...raw.mailNeeded === undefined ? {} : { mailNeeded: raw.mailNeeded },
    ...raw.bagUsed === undefined ? {} : {
      bagUsed: integer(raw.bagUsed, 'ui.bagUsed', { max: 100000 }),
      bagCapacity: integer(raw.bagCapacity, 'ui.bagCapacity', { min: 1, max: 100000 }),
    },
  }
}

function applyObserved(run, raw) {
  const observations = normalizeObserved(raw, run.items)
  const decreased = []
  let progressed = false
  for (const { item, count } of observations) {
    if (count < item.current) decreased.push(item.name)
    if (count > item.current) progressed = true
    item.current = count
  }
  return { decreased, progressed }
}

function validObservation(value) {
  return typeof value === 'string' && /^[sb][1-9][0-9]*$/.test(value)
}

function phoneAction(step, observation) {
  if (SCREEN_STEPS.has(step.type)) {
    return { tool: 'mcp__phone__screen', arguments: { image: true, detail: true } }
  }
  if (step.type === 'open') return { tool: 'mcp__phone__open', arguments: { app: step.app } }
  if (step.type === 'key') return { tool: 'mcp__phone__key', arguments: { key: step.key } }

  const args = { observation, x: step.x, y: step.y, action: step.type }
  if (step.type === 'swipe') {
    args.x2 = step.x2
    args.y2 = step.y2
    if (step.durationMs !== undefined) args.duration_ms = step.durationMs
  }
  return { tool: 'mcp__phone__tap_xy', arguments: args }
}

export class GatherRun {
  constructor(args, runId = randomUUID(), clock = () => Date.now()) {
    const config = normalizeStart(args)
    this.runId = runId
    this.clock = clock
    this.createdAt = args.createdAt === undefined ? clock() : integer(args.createdAt, 'createdAt')
    this.items = config.items
    this.maxCycles = config.maxCycles
    this.maxNoProgress = config.maxNoProgress
    this.autopilot = config.autopilot
    this.status = 'running'
    this.message = '采集清单已创建'
    this.activeIndex = 0
    this.stepIndex = 0
    this.sequence = 0
    this.pending = undefined
    this.observation = undefined
    this.phase = this.autopilot ? 'startup' : 'gather'
    this.role = this.autopilot?.role ?? 'solo'
    this.teamStatus = this.role === 'member' ? 'waiting' : this.role === 'leader' ? 'inviting' : 'disabled'
    this.teamDeadline = this.createdAt + (this.autopilot?.teamWaitSeconds ?? 0) * 1000
    this.mailItems = this.autopilot?.mailItems ?? []
    this.recoveries = 0
    this.replans = 0
    this.mailAttempts = 0
    this.loginAttempts = 0
    this.loadingSince = undefined
    this.loadingPolls = 0
    this.inviteCompleted = false
    this.combatDue = this.role === 'leader'
    this.nextScreenAt = undefined
    this.lastBag = undefined
    this.advance()
  }

  active() {
    return this.items[this.activeIndex]
  }

  currentRoute() {
    if (this.phase === 'gather') return this.active()?.route
    const key = PHASE_ROUTES[this.phase]
    return key ? this.autopilot?.routes[key] : undefined
  }

  setPhase(phase) {
    this.phase = phase
    this.stepIndex = 0
    this.pending = undefined
    this.observation = undefined
    this.nextScreenAt = undefined
  }

  enterTeamWait() {
    if (this.clock() >= this.teamDeadline) {
      this.teamStatus = 'timeout'
      this.message = '组队等待已超过时限，开始独立采集'
      this.enterGather()
      return
    }
    this.teamStatus = 'waiting'
    this.setPhase('team_wait')
    this.message = '等待队伍邀请；每次取图都会检查邀请，超过时限自动独立采集'
  }

  enterReady() {
    this.loginAttempts = 0
    this.loadingSince = undefined
    this.loadingPolls = 0
    if (this.role === 'member' && this.teamStatus !== 'joined' && this.teamStatus !== 'timeout') {
      this.enterTeamWait()
    } else if (this.role === 'leader' && !this.inviteCompleted) {
      this.setPhase('team_invite')
      this.message = '已进入游戏，大号开始执行组队邀请'
    } else {
      this.enterGather()
    }
  }

  enterLoading(message = '游戏正在加载') {
    if (this.phase !== 'loading') {
      this.setPhase('loading')
      this.loadingSince = this.clock()
      this.loadingPolls = 0
    }
    this.nextScreenAt = this.clock() + 10000
    this.message = `${message}；10 秒后取图，加载观察最长 3 分钟`
  }

  startLogin() {
    this.loginAttempts += 1
    if (this.loginAttempts > 3) {
      this.startRecovery('登录连续 3 次仍未进入游戏')
      return
    }
    this.setPhase('login')
    this.message = `停留在登录页；执行第 ${this.loginAttempts}/3 次登录规划，完成后等待加载`
  }

  enterGather() {
    if (this.role === 'leader' && this.combatDue && this.autopilot?.routes.combat) {
      this.combatDue = false
      this.setPhase('combat')
      this.message = '大号先根据当前画面清理附近怪物，再进入采集路线'
      return
    }
    this.setPhase('gather')
  }

  startRecovery(reason) {
    this.recoveries += 1
    if (!this.autopilot || this.recoveries > 3) {
      this.block(`${reason}；自动恢复已达到上限，请检查游戏、网络、登录权限或验证码`)
      return
    }
    this.loginAttempts = 0
    this.loadingSince = undefined
    this.loadingPolls = 0
    this.setPhase('recovery')
    this.message = `${reason}；开始第 ${this.recoveries}/3 次自动恢复，将重新打开游戏并按截图规划`
  }

  startMail() {
    this.mailAttempts = 0
    this.setPhase('mail')
    this.message = `背包达到邮寄阈值；仅邮寄允许的闲置资源：${this.mailItems.join('、')}`
  }

  shouldMail(ui) {
    if (!this.autopilot || this.mailItems.length === 0 || !ui) return false
    if (ui.mailNeeded === true) return true
    if (ui.bagUsed === undefined || ui.bagCapacity === undefined) return false
    return ui.bagUsed * 100 >= ui.bagCapacity * this.autopilot.mailAtPercent
  }

  snapshot() {
    const active = this.active()
    return {
      status: this.status,
      runId: this.runId,
      activeItem: active?.name ?? '',
      message: this.message,
      autopilot: Boolean(this.autopilot),
      phase: this.phase,
      role: this.role,
      teamStatus: this.teamStatus,
      createdAt: this.createdAt,
      mailItems: [...this.mailItems],
      items: this.items.map(item => ({
        name: item.name,
        target: item.target,
        current: item.current,
        cycles: item.cycles,
        noProgress: item.noProgress,
      })),
      ...this.pending && this.status === 'running'
        ? { action: { ...this.pending, arguments: { ...this.pending.arguments } } }
        : {},
    }
  }

  assertRunId(runId) {
    if (runId !== this.runId) fail('runId 与当前清单不匹配')
  }

  block(message) {
    this.status = 'needs_user'
    this.message = message
    this.pending = undefined
    this.observation = undefined
  }

  makePending(step, forGesture = false) {
    const item = this.active()
    const action = phoneAction(step, this.observation)
    if (COORDINATE_STEPS.has(step.type)) this.observation = undefined
    this.pending = {
      token: `${this.runId}:${++this.sequence}`,
      kind: step.type,
      tool: action.tool,
      arguments: action.arguments,
      item: item?.name ?? this.phase,
      step: this.stepIndex,
      forGesture,
    }
    if (SCREEN_STEPS.has(step.type) && this.nextScreenAt !== undefined && this.nextScreenAt > this.clock()) {
      this.pending.notBefore = this.nextScreenAt
    }
    this.nextScreenAt = undefined
  }

  advance() {
    if (this.status !== 'running' || this.pending) return
    if (this.phase === 'team_wait' || this.phase === 'mail_verify' || this.phase === 'loading') {
      this.makePending({ type: 'screen' })
      return
    }
    if (this.phase === 'gather') {
      while (this.active()?.current >= this.active()?.target) {
        this.activeIndex += 1
        this.stepIndex = 0
        this.observation = undefined
        this.combatDue = this.role === 'leader'
        const next = this.active()
        if (next) {
          next.noProgress = 0
          next.cycleStartCurrent = next.current
          this.message = `开始采集「${next.name}」`
        }
      }
      if (!this.active()) {
        this.status = 'completed'
        this.message = '全部采集目标均已通过观察确认，清单完成'
        return
      }
      if (this.combatDue && this.autopilot?.routes.combat) {
        this.enterGather()
        if (this.phase !== 'gather') {
          this.advance()
          return
        }
      }
    }

    const route = this.currentRoute()
    const step = route?.[this.stepIndex]
    if (!step) {
      this.finishPhase()
      if (this.status === 'running') this.advance()
      return
    }
    if (COORDINATE_STEPS.has(step.type) && this.observation === undefined) {
      this.makePending({ type: 'screen' }, true)
      return
    }
    this.makePending(step)
  }

  replan(message) {
    const item = this.active()
    if (!this.autopilot || !item || this.replans >= 3) {
      this.block(`${message}；自动重规划已达到上限，请检查路线、背包或游戏状态`)
      return
    }
    this.replans += 1
    item.route = [{ type: 'plan' }]
    item.noProgress = 0
    item.cycles = 0
    item.cycleStartCurrent = item.current
    this.combatDue = this.role === 'leader'
    this.message = `${message}；进行第 ${this.replans}/3 次路线重规划`
    this.enterGather()
  }

  finishCycle() {
    const item = this.active()
    item.cycles += 1
    item.noProgress = item.current === item.cycleStartCurrent ? item.noProgress + 1 : 0
    item.cycleStartCurrent = item.current
    this.stepIndex = 0
    this.message = `「${item.name}」完成第 ${item.cycles} 轮，数量 ${item.current}/${item.target}`
    if (item.current >= item.target) return
    if (item.noProgress >= this.maxNoProgress) {
      const message = `「${item.name}」连续 ${item.noProgress} 轮没有数量增长`
      if (this.autopilot) this.replan(message)
      else this.block(`${message}，已停止；请检查路线、背包或游戏状态`)
    } else if (item.cycles >= this.maxCycles) {
      const message = `「${item.name}」已达到 ${this.maxCycles} 轮上限`
      if (this.autopilot) this.replan(message)
      else this.block(`${message}，已停止；确认后再恢复`)
    } else if (this.role === 'leader') {
      this.combatDue = true
    }
  }

  finishPhase() {
    if (this.phase === 'startup') {
      this.enterReady()
      return
    }
    if (this.phase === 'recovery' || this.phase === 'login') {
      this.enterLoading(this.phase === 'login' ? '登录步骤已执行，等待进入游戏' : '恢复路线已执行，等待游戏加载')
      return
    }
    if (this.phase === 'team_invite') {
      this.inviteCompleted = true
      this.teamStatus = 'waiting'
      this.message = '大号组队邀请流程已执行，开始清怪与采集'
      this.enterGather()
      return
    }
    if (this.phase === 'team_accept') {
      if (this.teamStatus === 'joined' || this.clock() >= this.teamDeadline) this.enterGather()
      else this.enterTeamWait()
      return
    }
    if (this.phase === 'combat') {
      this.setPhase('gather')
      this.message = '清怪路线已执行，继续按真实数量核对采集'
      return
    }
    if (this.phase === 'mail') {
      this.setPhase('mail_verify')
      this.message = '邮寄路线已执行；正在重新取图确认背包空间已经释放'
    }
  }

  report(args) {
    this.assertRunId(args.runId)
    if (this.status !== 'running') fail('只有运行中的清单可以回报动作')
    if (!this.pending || args.token !== this.pending.token) fail('token 已失效，请先 status 获取当前动作')
    const action = this.pending
    const ui = normalizeUi(args.ui)
    if (ui && !SCREEN_STEPS.has(action.kind)) fail('ui 只能随 screen 或 plan 的真实截图回报')
    if (args.planned !== undefined && action.kind !== 'plan') fail('只有 plan 动作可以提交 planned 路线')
    const planned = args.planned === undefined ? undefined : normalizeRoute(args.planned, 'planned', { planAtEnd: true })
    const continuingLogin = ui?.state === 'login' && this.phase === 'login'
    const uiSkipsPlan = ui && ['loading', 'disconnected', 'blocked'].includes(ui.state)
      || (ui?.state === 'login' && !continuingLogin)
    if (action.kind === 'plan' && !planned && !uiSkipsPlan) fail('plan 必须根据本次截图提交 planned 具体路线')
    if (action.notBefore !== undefined && this.clock() < action.notBefore) fail('尚未到指定执行时间')

    if (args.ok !== true) {
      const detail = typeof args.error === 'string' && args.error.trim() ? `：${args.error.trim()}` : ''
      const message = `手机动作失败或结果无法确认${detail}`
      this.pending = undefined
      this.observation = undefined
      if (this.autopilot) {
        this.startRecovery(message)
        if (this.status === 'running') this.advance()
      } else {
        this.block(`${message}，已停止`)
      }
      return this.snapshot()
    }

    const { decreased, progressed } = applyObserved(this, args.observed)
    if (decreased.length > 0) {
      this.block(`观察到资源数量减少（${decreased.join('、')}），已停止；请核对是否消耗、邮寄配置或误识别`)
      return this.snapshot()
    }
    if (progressed) {
      this.recoveries = 0
      this.replans = 0
    }

    this.pending = undefined
    if (ui) {
      if (ui.team !== undefined) this.teamStatus = ui.team === 'none' ? this.teamStatus : ui.team
      if (ui.bagUsed !== undefined) this.lastBag = { used: ui.bagUsed, capacity: ui.bagCapacity }
      if (ui.state === 'blocked') {
        this.block('真实截图确认存在验证码、权限、账号风控或其他不可自动处理的阻塞，请接管后 resume')
        return this.snapshot()
      }
      if (ui.state === 'disconnected') {
        this.startRecovery('真实截图确认游戏已掉线')
        if (this.status === 'running') this.advance()
        return this.snapshot()
      }
      if (ui.state === 'login' && !continuingLogin) {
        if (this.autopilot) this.startLogin()
        else this.startRecovery('真实截图确认停留在登录页')
        if (this.status === 'running') this.advance()
        return this.snapshot()
      }
      if (ui.state === 'loading' && this.phase !== 'loading') {
        this.observation = undefined
        if (this.autopilot) {
          this.enterLoading()
        } else {
          this.nextScreenAt = this.clock() + 10000
          this.message = '画面仍在加载；10 秒后重新取图，不重复点按'
        }
        this.advance()
        return this.snapshot()
      }
      const teamJoined = ui.team === 'joined' || (ui.teamSize !== undefined && ui.teamSize >= 2)
      if (teamJoined) {
        this.teamStatus = 'joined'
        if (['startup', 'recovery', 'loading', 'team_wait', 'team_accept', 'team_invite'].includes(this.phase)) {
          this.message = ui.teamSize >= 2
            ? `队伍旗标显示 ${ui.teamSize} 人，已满足两人开队条件，立即开始`
            : '已确认进入队伍，继续自动流程'
          if (this.role === 'leader') this.inviteCompleted = true
          this.enterReady()
          this.advance()
          return this.snapshot()
        }
      }
      if (ui.team === 'invited' && this.role === 'member' && this.phase !== 'team_accept') {
        this.teamStatus = 'invited'
        this.setPhase('team_accept')
        this.message = '真实截图发现队伍邀请，优先执行接受邀请路线'
        this.advance()
        return this.snapshot()
      }
      if (this.phase === 'gather' && this.shouldMail(ui)) {
        this.startMail()
        this.advance()
        return this.snapshot()
      }
    }

    if (action.kind === 'plan') {
      if (!validObservation(args.observation)) {
        this.startRecovery('规划截图缺少有效 observation')
        if (this.status === 'running') this.advance()
        return this.snapshot()
      }
      const route = this.currentRoute()
      if (!route) fail('当前阶段不能接受 planned 路线')
      route.splice(this.stepIndex, 1, ...planned)
      this.observation = undefined
      this.message = '已根据本次真实截图生成下一段具体路线'
      this.advance()
      return this.snapshot()
    }

    if (action.forGesture) {
      if (!validObservation(args.observation)) {
        const message = '本次 screen 未返回有效 observation 截图编号'
        if (this.autopilot) {
          this.startRecovery(message)
          if (this.status === 'running') this.advance()
        } else {
          this.block(`${message}，已停止；不能执行坐标手势或复用旧截图`)
        }
        return this.snapshot()
      }
      this.observation = args.observation
      this.message = '已取得本次手势专用截图，下一步使用返回的 observation'
      this.advance()
      return this.snapshot()
    }

    if (this.phase === 'loading') {
      if (ui?.state === 'ready') {
        this.message = '已确认加载完成并进入游戏'
        this.enterReady()
      } else if (this.clock() - (this.loadingSince ?? this.clock()) >= 180000) {
        this.startRecovery('游戏加载超过 3 分钟仍未完成')
      } else {
        this.loadingPolls += 1
        const delay = Math.min(10000 * (this.loadingPolls + 1), 30000)
        this.nextScreenAt = Math.min(this.clock() + delay, this.loadingSince + 180000)
        this.message = `游戏仍在加载；${Math.round(delay / 1000)} 秒后再取图，不重复点按`
      }
      this.advance()
      return this.snapshot()
    }

    if (this.phase === 'team_wait') {
      if (this.clock() >= this.teamDeadline) {
        this.teamStatus = 'timeout'
        this.message = '组队等待已超过时限，不再等待，开始独立采集'
        this.enterGather()
      } else {
        this.nextScreenAt = Math.min(this.clock() + 15000, this.teamDeadline)
        this.message = '尚未确认入队；15 秒后重新取图检查邀请，超时将自动采集'
      }
      this.advance()
      return this.snapshot()
    }

    if (this.phase === 'mail_verify') {
      const hasBagObservation = ui && (ui.mailNeeded !== undefined || ui.bagUsed !== undefined)
      const released = hasBagObservation && ui.mailNeeded !== true && !this.shouldMail(ui)
      if (released) {
        this.mailAttempts = 0
        this.message = '已确认背包空间释放，返回采集路线'
        this.setPhase('gather')
      } else if (this.mailAttempts < 2) {
        this.mailAttempts += 1
        this.autopilot.routes.mail = [{ type: 'plan' }]
        this.setPhase('mail')
        this.message = `邮寄后仍无法确认空间释放；重新规划邮寄（第 ${this.mailAttempts}/2 次）`
      } else {
        this.block('两次邮寄后背包空间仍未释放，已停止；请检查邮寄项、邮箱状态或识别结果')
        return this.snapshot()
      }
      this.advance()
      return this.snapshot()
    }

    this.observation = undefined
    this.stepIndex += 1
    const route = this.currentRoute()
    if (route && this.stepIndex >= route.length) {
      if (this.phase === 'gather') this.finishCycle()
      else this.finishPhase()
    }
    if (this.status === 'running') this.advance()
    return this.snapshot()
  }

  pause(runId) {
    this.assertRunId(runId)
    if (this.status !== 'running') fail('只有运行中的清单可以暂停')
    this.status = 'paused'
    this.pending = undefined
    this.observation = undefined
    this.message = '已暂停；恢复时会重新取图，不复用暂停前的 observation'
    return this.snapshot()
  }

  resume(runId, observed) {
    this.assertRunId(runId)
    if (this.status !== 'paused' && this.status !== 'needs_user') fail('只有已暂停或待人工处理的清单可以恢复')
    this.status = 'running'
    this.pending = undefined
    this.observation = undefined
    applyObserved(this, observed)
    this.recoveries = 0
    this.replans = 0
    this.mailAttempts = 0
    this.loginAttempts = 0
    this.loadingSince = undefined
    this.loadingPolls = 0
    const item = this.active()
    if (item) {
      item.noProgress = 0
      item.cycleStartCurrent = item.current
      if (item.cycles >= this.maxCycles) item.cycles = 0
    }
    if (this.autopilot) {
      this.setPhase('recovery')
      this.message = '已恢复；先重新打开并核对游戏画面，再继续自动流程'
    } else {
      this.message = '已恢复；将从当前步骤重新取图并核对画面'
    }
    this.advance()
    return this.snapshot()
  }

  recover(runId) {
    this.assertRunId(runId)
    if (this.status === 'running') {
      if (this.autopilot) {
        this.startRecovery('检测到插件或会话恢复，上次动作结果未知')
        if (this.status === 'running') this.advance()
      } else {
        this.block('检测到插件或会话恢复，上次手机动作可能尚未回报；为避免重复操作已停止自动执行，请核对画面后 resume')
      }
    }
    return this.snapshot()
  }

  stop(runId) {
    this.assertRunId(runId)
    this.status = 'stopped'
    this.pending = undefined
    this.observation = undefined
    this.message = '已停止；可重新 start 创建新清单'
    return this.snapshot()
  }

  isActive() {
    return ACTIVE_STATUSES.has(this.status)
  }
}

export function emptyGatherStatus() {
  return {
    status: 'stopped',
    runId: '',
    activeItem: '',
    message: '尚未创建采集清单',
    autopilot: false,
    phase: 'gather',
    role: 'solo',
    teamStatus: 'disabled',
    createdAt: 0,
    mailItems: [],
    items: [],
  }
}

function storeKey(session) {
  return typeof session === 'string' ? session : String(session.id)
}

export class GatherStore {
  constructor() {
    this.runs = new Map()
  }

  start(session, args) {
    const key = storeKey(session)
    const existing = this.runs.get(key)
    if (existing?.isActive()) fail('当前会话已有未停止的清单；请先 status、stop 或 resume')
    const run = new GatherRun(args)
    this.runs.set(key, run)
    return run.snapshot()
  }

  get(session, runId) {
    const run = this.runs.get(storeKey(session))
    if (!run) fail('当前会话没有采集清单，请先 start')
    run.assertRunId(runId)
    return run
  }

  status(session) {
    return this.runs.get(storeKey(session))?.snapshot() ?? emptyGatherStatus()
  }

  report(session, args) {
    return this.get(session, args.runId).report(args)
  }

  pause(session, runId) {
    return this.get(session, runId).pause(runId)
  }

  resume(session, runId, observed) {
    return this.get(session, runId).resume(runId, observed)
  }

  stop(session, runId) {
    return this.get(session, runId).stop(runId)
  }
}
