import { randomUUID } from 'node:crypto'

const ACTIVE_STATUSES = new Set(['running', 'paused', 'needs_user'])
const COORDINATE_STEPS = new Set(['tap', 'long', 'swipe'])
const STEP_KEYS = {
  tap: new Set(['type', 'x', 'y']),
  long: new Set(['type', 'x', 'y']),
  swipe: new Set(['type', 'x', 'y', 'x2', 'y2', 'durationMs']),
  open: new Set(['type', 'app']),
  key: new Set(['type', 'key']),
  screen: new Set(['type']),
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
  if (!allowed) fail(`${path}.type 仅支持 tap、long、swipe、open、key、screen`)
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
  return { type: 'screen' }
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
    if (!Array.isArray(raw.route) || raw.route.length < 1 || raw.route.length > 30) {
      fail(`${path}.route 必须包含 1–30 个步骤`)
    }
    return {
      name,
      target,
      current,
      route: raw.route.map((step, stepIndex) => normalizeStep(step, `${path}.route[${stepIndex}]`)),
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

function applyObserved(run, raw) {
  const observations = normalizeObserved(raw, run.items)
  const decreased = []
  for (const { item, count } of observations) {
    if (count < item.current) decreased.push(item.name)
    item.current = count
  }
  return decreased
}

function phoneAction(step, observation) {
  if (step.type === 'screen') {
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
  constructor(args, runId = randomUUID()) {
    const config = normalizeStart(args)
    this.runId = runId
    this.items = config.items
    this.maxCycles = config.maxCycles
    this.maxNoProgress = config.maxNoProgress
    this.status = 'running'
    this.message = '采集清单已创建'
    this.activeIndex = 0
    this.stepIndex = 0
    this.sequence = 0
    this.pending = undefined
    this.observation = undefined
    this.advance()
  }

  active() {
    return this.items[this.activeIndex]
  }

  snapshot() {
    const active = this.active()
    return {
      status: this.status,
      runId: this.runId,
      activeItem: active?.name ?? '',
      message: this.message,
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
      item: item.name,
      step: this.stepIndex,
      forGesture,
    }
  }

  advance() {
    if (this.status !== 'running' || this.pending) return
    while (this.active()?.current >= this.active()?.target) {
      this.activeIndex += 1
      this.stepIndex = 0
      this.observation = undefined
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

    const step = this.active().route[this.stepIndex]
    if (COORDINATE_STEPS.has(step.type) && this.observation === undefined) {
      this.makePending({ type: 'screen' }, true)
      return
    }
    this.makePending(step)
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
      this.block(`「${item.name}」连续 ${item.noProgress} 轮没有数量增长，已停止；请检查路线、背包或游戏状态`)
    } else if (item.cycles >= this.maxCycles) {
      this.block(`「${item.name}」已达到 ${this.maxCycles} 轮上限，已停止；确认后再恢复`)
    }
  }

  report(args) {
    this.assertRunId(args.runId)
    if (this.status !== 'running') fail('只有运行中的清单可以回报动作')
    if (!this.pending || args.token !== this.pending.token) fail('token 已失效，请先 status 获取当前动作')
    const action = this.pending
    if (args.ok !== true) {
      const detail = typeof args.error === 'string' && args.error.trim() ? `：${args.error.trim()}` : ''
      this.block(`手机动作失败或结果无法确认，已停止${detail}`)
      return this.snapshot()
    }

    const decreased = applyObserved(this, args.observed)
    if (decreased.length > 0) {
      this.block(`观察到资源数量减少（${decreased.join('、')}），已停止；请核对是否消耗或误识别`)
      return this.snapshot()
    }

    this.pending = undefined
    if (action.forGesture && this.active()?.current < this.active()?.target) {
      if (typeof args.observation !== 'string' || !/^[sb][1-9][0-9]*$/.test(args.observation)) {
        this.block('本次 screen 未返回有效 observation 截图编号，已停止；不能执行坐标手势或复用旧截图')
        return this.snapshot()
      }
      this.observation = args.observation
      this.message = '已取得本次手势专用截图，下一步使用返回的 observation'
      this.advance()
      return this.snapshot()
    }

    this.observation = undefined
    this.stepIndex += 1
    if (this.stepIndex >= this.active().route.length) this.finishCycle()
    if (this.status === 'running') {
      if (this.active()?.current < this.active()?.target) this.message = '动作已回报；继续执行下一步'
      this.advance()
    }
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
    const item = this.active()
    if (item) {
      item.noProgress = 0
      item.cycleStartCurrent = item.current
      if (item.cycles >= this.maxCycles) item.cycles = 0
    }
    this.message = '已恢复；将从当前步骤重新取图并核对画面'
    this.advance()
    return this.snapshot()
  }

  recover(runId) {
    this.assertRunId(runId)
    if (this.status === 'running') {
      this.block('检测到插件或会话恢复，上次手机动作可能尚未回报；为避免重复操作已停止自动执行，请核对画面后 resume')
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
  return { status: 'stopped', runId: '', activeItem: '', message: '尚未创建采集清单', items: [] }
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
