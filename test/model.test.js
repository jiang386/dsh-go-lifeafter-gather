import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GatherError, GatherRun, GatherStore } from '../lib/model.js'

const tap = (x = 100, y = 200) => ({ type: 'tap', x, y })
const oneItem = (overrides = {}) => ({ name: '木头', target: 3, route: [tap()], ...overrides })
const createRun = (args = {}) => new GatherRun({ items: [oneItem()], ...args }, 'run-test')

function report(run, action, extra = {}) {
  return run.report({ runId: run.runId, token: action.token, ok: true, ...extra })
}

function performTap(run, observation, observed) {
  const screen = run.snapshot().action
  assert.equal(screen?.kind, 'screen')
  assert.equal(screen?.forGesture, true)
  const tapView = report(run, screen, { observation })
  assert.equal(tapView.action?.tool, 'mcp__phone__tap_xy')
  assert.equal(tapView.action?.arguments.observation, observation)
  return report(run, tapView.action, { observed })
}

test('start 首先取图，不直接执行未绑截图的坐标手势', () => {
  const view = createRun().snapshot()
  assert.equal(view.status, 'running')
  assert.equal(view.action.kind, 'screen')
  assert.equal(view.action.tool, 'mcp__phone__screen')
  assert.deepEqual(view.action.arguments, { image: true, detail: true })
  assert.equal(view.action.forGesture, true)
})

test('完整流程使用 observation，且只有观察到达目标才完成', () => {
  const run = createRun()
  const tapView = report(run, run.snapshot().action, { observation: 's7' })
  assert.deepEqual(tapView.action.arguments, { observation: 's7', x: 100, y: 200, action: 'tap' })
  assert.notEqual(tapView.action.token, 'run-test:1')

  const done = report(run, tapView.action, { observed: [{ name: '木头', count: 3 }] })
  assert.equal(done.status, 'completed')
  assert.equal(done.items[0].current, 3)
  assert.equal(done.action, undefined)
})

test('每个坐标手势都重新取图且 observation 不复用', () => {
  const run = new GatherRun({
    items: [oneItem({ target: 2, route: [tap(), tap(300, 400)] })],
  }, 'run-test')
  const firstTap = report(run, run.snapshot().action, { observation: 's1' })
  const next = report(run, firstTap.action)
  assert.equal(next.action.kind, 'screen')
  const secondTap = report(run, next.action, { observation: 's2' })
  assert.equal(secondTap.action.arguments.observation, 's2')
  assert.deepEqual(secondTap.action.arguments, { observation: 's2', x: 300, y: 400, action: 'tap' })
  assert.notEqual(firstTap.action.arguments.observation, secondTap.action.arguments.observation)
})

test('swipe 映射为 DSHgo 原生参数和时长', () => {
  const run = new GatherRun({
    items: [oneItem({ route: [{ type: 'swipe', x: 1, y: 2, x2: 3, y2: 4, durationMs: 800 }] })],
  }, 'run-test')
  const view = report(run, run.snapshot().action, { observation: 'b3' })
  assert.deepEqual(view.action.arguments, {
    observation: 'b3', x: 1, y: 2, action: 'swipe', x2: 3, y2: 4, duration_ms: 800,
  })
})

test('缺图或 observation 无效时停止，不发坐标动作', () => {
  for (const observation of [undefined, 'old-screen', 's0']) {
    const run = createRun()
    const view = report(run, run.snapshot().action, { observation })
    assert.equal(view.status, 'needs_user')
    assert.equal(view.action, undefined)
    assert.match(view.message, /observation/)
  }
})

test('动作失败即停，resume 后先重新取图而不是静默重试', () => {
  const run = createRun()
  const tapView = report(run, run.snapshot().action, { observation: 's1' })
  const failed = run.report({ runId: run.runId, token: tapView.action.token, ok: false, error: '校验失败' })
  assert.equal(failed.status, 'needs_user')
  assert.equal(failed.action, undefined)
  assert.equal(failed.items[0].current, 0)

  const resumed = run.resume(run.runId)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.action.kind, 'screen')
  assert.notEqual(resumed.action.token, tapView.action.token)
})

test('连续无增长达到上限即停', () => {
  const run = createRun({ maxNoProgress: 2, maxCycles: 10 })
  const first = performTap(run, 's1')
  assert.equal(first.status, 'running')
  assert.equal(first.items[0].noProgress, 1)
  const second = performTap(run, 's2')
  assert.equal(second.status, 'needs_user')
  assert.equal(second.items[0].cycles, 2)
  assert.equal(second.items[0].noProgress, 2)
  assert.match(second.message, /没有数量增长/)
})

test('有增长但仍达到轮数上限即停', () => {
  const run = createRun({ maxCycles: 1 })
  const view = performTap(run, 's1', [{ name: '木头', count: 1 }])
  assert.equal(view.status, 'needs_user')
  assert.equal(view.items[0].current, 1)
  assert.match(view.message, /轮上限/)
})

test('过期或重复 token 不推进状态', () => {
  const run = createRun()
  const screen = run.snapshot().action
  const tapView = report(run, screen, { observation: 's1' })
  assert.throws(() => report(run, screen, { observation: 's2' }), GatherError)
  assert.equal(run.snapshot().action.token, tapView.action.token)
  const next = report(run, tapView.action)
  assert.equal(next.action.kind, 'screen')
  assert.throws(() => report(run, tapView.action), GatherError)
  assert.equal(run.snapshot().action.token, next.action.token)
  assert.equal(run.snapshot().status, 'running')
})

test('暂停使旧 token 失效，恢复生成新取图动作', () => {
  const run = createRun()
  const old = run.snapshot().action
  const paused = run.pause(run.runId)
  assert.equal(paused.status, 'paused')
  assert.throws(() => report(run, old, { observation: 's1' }), GatherError)
  const resumed = run.resume(run.runId, [{ name: '木头', count: 2 }])
  assert.equal(resumed.items[0].current, 2)
  assert.equal(resumed.action.kind, 'screen')
  assert.notEqual(resumed.action.token, old.token)
})

test('观察到数量减少会停止并保留真实数量', () => {
  const run = new GatherRun({ items: [oneItem({ current: 5, target: 10 })] }, 'run-test')
  const view = report(run, run.snapshot().action, { observed: [{ name: '木头', count: 4 }] })
  assert.equal(view.status, 'needs_user')
  assert.equal(view.items[0].current, 4)
  assert.match(view.message, /数量减少/)
})

test('完成当前项后切换下一项，全部完成才结束', () => {
  const run = new GatherRun({
    items: [
      oneItem({ current: 1, target: 1 }),
      { name: '石头', current: 1, target: 2, route: [{ type: 'open', app: 'com.netease.mrzh' }] },
    ],
  }, 'run-test')
  const first = run.snapshot()
  assert.equal(first.activeItem, '石头')
  assert.equal(first.action.tool, 'mcp__phone__open')
  const done = report(run, first.action, { observed: [{ name: '石头', count: 2 }] })
  assert.equal(done.status, 'completed')
  assert.equal(done.action, undefined)
})

test('start 时已达标的目标不会触发手机操作', () => {
  const view = new GatherRun({ items: [oneItem({ current: 4, target: 3 })] }, 'run-test').snapshot()
  assert.equal(view.status, 'completed')
  assert.equal(view.action, undefined)
})

test('非法路线、重复资源、未知或重复观察会被拒绝', () => {
  assert.throws(() => new GatherRun({ items: [oneItem({ route: [{ type: 'tap', x: 1 }] })] }), GatherError)
  assert.throws(() => new GatherRun({ items: [oneItem({ route: [{ type: 'tap', x: 1, y: 2, x2: 3 }] })] }), GatherError)
  assert.throws(() => new GatherRun({ items: [oneItem(), oneItem()] }), GatherError)
  assert.throws(() => new GatherRun({ items: [oneItem({ route: [] })] }), GatherError)

  const run = createRun()
  const action = run.snapshot().action
  assert.throws(() => report(run, action, { observation: 's1', observed: [{ name: '石头', count: 1 }] }), GatherError)
  assert.throws(() => report(run, action, {
    observation: 's1',
    observed: [{ name: '木头', count: 1 }, { name: '木头', count: 2 }],
  }), GatherError)
  assert.equal(run.snapshot().action.token, action.token)
})

test('stop 前不能覆盖活动清单，不同会话互不影响', () => {
  const store = new GatherStore()
  const a = store.start('session-a', { items: [oneItem()] })
  const b = store.start('session-b', { items: [oneItem({ name: '石头', target: 8 })] })
  assert.equal(store.status('session-a').runId, a.runId)
  assert.equal(store.status('session-b').items[0].name, '石头')
  assert.notEqual(a.runId, b.runId)
  assert.throws(() => store.start('session-a', { items: [oneItem()] }), GatherError)

  assert.equal(store.get('session-a', a.runId).stop(a.runId).status, 'stopped')
  const replacement = store.start('session-a', { items: [oneItem({ target: 9 })] })
  assert.equal(replacement.items[0].target, 9)
  assert.equal(store.status('session-b').runId, b.runId)
  assert.equal(store.status('missing').items.length, 0)
})
