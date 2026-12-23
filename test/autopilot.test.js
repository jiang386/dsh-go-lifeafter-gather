import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GatherError, GatherRun } from '../lib/model.js'
import { GATHER_EVENT, SessionGatherStore } from '../lib/session-store.js'

const screen = { type: 'screen' }
const plan = { type: 'plan' }
const tap = { type: 'tap', x: 100, y: 200 }

function autoConfig(role = 'solo', overrides = {}) {
  return {
    app: 'com.netease.mrzh',
    role,
    teamWaitSeconds: 600,
    startupRoute: [screen],
    recoveryRoute: [screen],
    loginRoute: [screen],
    ...role === 'leader' ? { inviteRoute: [screen], combatRoute: [screen] } : {},
    ...role === 'member' ? { acceptRoute: [screen] } : {},
    ...overrides,
  }
}

function createAuto(role = 'solo', overrides = {}, route = [screen]) {
  let now = 0
  const run = new GatherRun({
    items: [{ name: '木头', target: 2, route }],
    autopilot: autoConfig(role, overrides),
  }, 'auto-test', () => now)
  return {
    run,
    setNow(value) { now = value },
  }
}

function report(run, extra = {}) {
  const action = run.snapshot().action
  assert.ok(action, '应当存在待执行动作')
  return run.report({ runId: run.runId, token: action.token, ok: true, ...extra })
}

test('plan 根据真实截图生成路线，坐标手势仍重新取图', () => {
  const run = new GatherRun({
    items: [{ name: '木头', target: 1, route: [tap] }],
    autopilot: autoConfig('solo', { startupRoute: [plan] }),
  }, 'auto-plan', () => 0)
  assert.equal(run.snapshot().action.kind, 'plan')
  const waitingTap = report(run, { observation: 's1', ui: { state: 'ready' }, planned: [tap] })
  assert.equal(waitingTap.action.kind, 'screen')
  assert.equal(waitingTap.action.forGesture, true)
  const tapping = report(run, { observation: 's2' })
  assert.equal(tapping.action.kind, 'tap')
  assert.equal(tapping.action.arguments.observation, 's2')
  const done = report(run, { observed: [{ name: '木头', count: 1 }] })
  assert.equal(done.status, 'completed')
})

test('planned 禁止嵌套 plan，失败时保留原 token', () => {
  const run = new GatherRun({
    items: [{ name: '木头', target: 2, route: [screen] }],
    autopilot: autoConfig('solo', { startupRoute: [plan] }),
  }, 'auto-plan-invalid', () => 0)
  const token = run.snapshot().action.token
  assert.throws(() => report(run, { observation: 's1', planned: [plan] }), GatherError)
  assert.equal(run.snapshot().action.token, token)
})

test('任务栏滑动后可用末尾 plan 重新取图规划', () => {
  const run = new GatherRun({
    items: [{ name: '木头', target: 2, route: [tap] }],
    autopilot: autoConfig('solo', { startupRoute: [plan] }),
  }, 'auto-scroll-plan', () => 0)
  const swipe = {
    type: 'swipe', x: 250, y: 245, x2: 250, y2: 120, durationMs: 400,
  }
  const waitingSwipe = report(run, { observation: 's1', planned: [swipe, plan] })
  assert.equal(waitingSwipe.action.kind, 'screen')
  const swiping = report(run, { observation: 's2' })
  assert.equal(swiping.action.kind, 'swipe')
  assert.equal(swiping.action.arguments.duration_ms, 400)
  const replanned = report(run)
  assert.equal(replanned.action.kind, 'plan')
  assert.equal(replanned.action.tool, 'mcp__phone__screen')
})

test('小号等待邀请，10 分钟到期后不再等待并独立采集', () => {
  const { run, setNow } = createAuto('member')
  let view = report(run, { ui: { state: 'ready' } })
  assert.equal(view.phase, 'team_wait')
  view = report(run, { ui: { team: 'none' } })
  assert.equal(view.phase, 'team_wait')
  assert.equal(view.action.notBefore, 15000)
  setNow(599000)
  view = report(run, { ui: { team: 'none' } })
  assert.equal(view.action.notBefore, 600000)
  setNow(600000)
  view = report(run, { ui: { team: 'none' } })
  assert.equal(view.phase, 'gather')
  assert.equal(view.teamStatus, 'timeout')
  assert.match(view.message, /不再等待|超过时限/)
})

test('小号发现邀请立即接受，确认入队后采集', () => {
  const { run } = createAuto('member')
  report(run, { ui: { state: 'ready' } })
  const invited = report(run, { ui: { team: 'invited' } })
  assert.equal(invited.phase, 'team_accept')
  assert.equal(invited.teamStatus, 'invited')
  const joined = report(run, { ui: { team: 'joined' } })
  assert.equal(joined.phase, 'gather')
  assert.equal(joined.teamStatus, 'joined')
})

test('队伍旗标显示两人立即开始，不再等待组队超时', () => {
  const { run } = createAuto('member')
  report(run, { ui: { state: 'ready' } })
  const started = report(run, { ui: { teamSize: 2 } })
  assert.equal(started.phase, 'gather')
  assert.equal(started.teamStatus, 'joined')
  assert.match(started.message, /旗标显示 2 人|立即开始/)
})

test('大号依次执行邀请、清怪和采集阶段', () => {
  const { run } = createAuto('leader')
  assert.equal(run.snapshot().phase, 'startup')
  const invited = report(run, { ui: { state: 'ready' } })
  assert.equal(invited.phase, 'team_invite')
  const combat = report(run, { ui: { state: 'ready' } })
  assert.equal(combat.phase, 'combat')
  const gathering = report(run, { ui: { state: 'ready' } })
  assert.equal(gathering.phase, 'gather')
})

test('掉线与登录加载自动恢复，不立即请求接管', () => {
  const { run, setNow } = createAuto('solo')
  const recovery = report(run, { ui: { state: 'disconnected' } })
  assert.equal(recovery.status, 'running')
  assert.equal(recovery.phase, 'recovery')
  const loading = report(run, { ui: { state: 'loading' } })
  assert.equal(loading.phase, 'loading')
  assert.equal(loading.action.notBefore, 10000)
  setNow(10000)
  const restored = report(run, { ui: { state: 'ready' } })
  assert.equal(restored.status, 'running')
  assert.equal(restored.phase, 'gather')
})

test('登录允许重复三次，随后进入加载，仍失败才重开游戏', () => {
  const { run, setNow } = createAuto('solo')
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const login = report(run, { ui: { state: 'login' } })
    assert.equal(login.phase, 'login')
    assert.match(login.message, new RegExp(`${attempt}/3`))
    const loading = report(run, { ui: { state: 'login' } })
    assert.equal(loading.phase, 'loading')
    setNow(attempt * 10000)
  }
  const recovery = report(run, { ui: { state: 'login' } })
  assert.equal(recovery.phase, 'recovery')
  assert.match(recovery.message, /连续 3 次/)
})

test('加载采用递增间隔，超过三分钟自动重开恢复', () => {
  const { run, setNow } = createAuto('solo')
  const first = report(run, { ui: { state: 'loading' } })
  assert.equal(first.phase, 'loading')
  assert.equal(first.action.notBefore, 10000)
  setNow(10000)
  const second = report(run, { ui: { state: 'loading' } })
  assert.equal(second.action.notBefore, 30000)
  setNow(30000)
  const third = report(run, { ui: { state: 'loading' } })
  assert.equal(third.action.notBefore, 60000)
  setNow(180000)
  const recovery = report(run, { ui: { state: 'loading' } })
  assert.equal(recovery.phase, 'recovery')
  assert.match(recovery.message, /超过 3 分钟/)
})

test('动作失败自动恢复，连续超过三次才需要人工', () => {
  const { run } = createAuto('solo')
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const view = run.report({
      runId: run.runId, token: run.snapshot().action.token, ok: false, error: '连接中断',
    })
    assert.equal(view.status, 'running')
    assert.equal(view.phase, 'recovery')
    assert.match(view.message, new RegExp(`${attempt}/3`))
  }
  const blocked = run.report({
    runId: run.runId, token: run.snapshot().action.token, ok: false, error: '仍无法连接',
  })
  assert.equal(blocked.status, 'needs_user')
  assert.equal(blocked.action, undefined)
})

test('验证码或权限阻塞直接请求接管，不尝试绕过', () => {
  const { run } = createAuto('solo')
  const blocked = report(run, { ui: { state: 'blocked' } })
  assert.equal(blocked.status, 'needs_user')
  assert.match(blocked.message, /验证码|权限/)
})

test('背包达到 75% 先邮寄，确认空间释放后才继续采集', () => {
  const { run } = createAuto('solo', {
    mailItems: ['废弃材料'], mailRoute: [screen],
  }, [tap])
  report(run, { ui: { state: 'ready' } })
  const mail = report(run, { observation: 's1', ui: { bagUsed: 8, bagCapacity: 10 } })
  assert.equal(mail.phase, 'mail')
  assert.equal(mail.action.kind, 'screen')
  assert.deepEqual(mail.mailItems, ['废弃材料'])
  const verify = report(run, { observation: 's2', ui: { bagUsed: 8, bagCapacity: 10 } })
  assert.equal(verify.phase, 'mail_verify')
  const gathering = report(run, { observation: 's3', ui: { bagUsed: 3, bagCapacity: 10 } })
  assert.equal(gathering.phase, 'gather')
  assert.equal(gathering.action.kind, 'screen')
  assert.equal(gathering.action.forGesture, true)
})

test('邮寄未释放空间会重规划，两个重试后停止', () => {
  const { run } = createAuto('solo', { mailItems: ['废弃材料'], mailRoute: [screen] }, [tap])
  report(run, { ui: { state: 'ready' } })
  report(run, { observation: 's1', ui: { mailNeeded: true } })
  report(run, { observation: 's2', ui: { mailNeeded: true } })
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const retry = report(run, { observation: `s${attempt + 2}`, ui: { mailNeeded: true } })
    assert.equal(retry.phase, 'mail')
    assert.equal(retry.action.kind, 'plan')
    const planned = report(run, {
      observation: `s${attempt + 10}`, ui: { mailNeeded: true }, planned: [screen],
    })
    assert.equal(planned.action.kind, 'screen')
    const verify = report(run, { observation: `s${attempt + 20}`, ui: { mailNeeded: true } })
    assert.equal(verify.phase, 'mail_verify')
  }
  const blocked = report(run, { observation: 's30', ui: { mailNeeded: true } })
  assert.equal(blocked.status, 'needs_user')
  assert.match(blocked.message, /两次邮寄/)
})

test('自动模式无增长会重规划路线而不是立即停止', () => {
  const run = new GatherRun({
    items: [{ name: '木头', target: 2, route: [screen] }],
    maxNoProgress: 1,
    autopilot: autoConfig('solo'),
  }, 'auto-replan', () => 0)
  report(run, { ui: { state: 'ready' } })
  const replanned = report(run, { observation: 's1' })
  assert.equal(replanned.status, 'running')
  assert.equal(replanned.phase, 'gather')
  assert.equal(replanned.action.kind, 'plan')
  assert.match(replanned.message, /重规划/)
})

test('邮寄名单保护采集目标，ui 不能随坐标手势伪造', () => {
  assert.throws(() => createAuto('solo', { mailItems: ['木头'] }), GatherError)
  const { run } = createAuto('solo', {}, [tap])
  report(run, { ui: { state: 'ready' } })
  report(run, { observation: 's1' })
  const token = run.snapshot().action.token
  assert.throws(() => report(run, { ui: { bagUsed: 8, bagCapacity: 10 } }), GatherError)
  assert.equal(run.snapshot().action.token, token)
})

class FakeSession {
  constructor(id) {
    this.id = id
    this.events = []
  }

  snapshotEvents() {
    return this.events
  }

  append(type, data) {
    const event = { type, data: structuredClone(data) }
    this.events.push(event)
    return event
  }
}

test('自动恢复和创建时间跨插件实例持久化，recover 不会重复追加', () => {
  const session = new FakeSession('auto-persist')
  const createStore = () => new SessionGatherStore((target, type, data) => target.append(type, data))
  const started = createStore().start(session, {
    items: [{ name: '木头', target: 2, route: [screen] }],
    autopilot: autoConfig('member'),
  })
  const restored = createStore().status(session)
  assert.equal(restored.status, 'running')
  assert.equal(restored.phase, 'recovery')
  assert.equal(restored.createdAt, started.createdAt)
  assert.equal(session.events.filter(event => event.type === GATHER_EVENT).length, 2)
  const again = createStore().status(session)
  assert.equal(again.phase, 'recovery')
  assert.equal(session.events.filter(event => event.type === GATHER_EVENT).length, 2)
})
