import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GatherError } from '../lib/model.js'
import { GATHER_EVENT, SessionGatherStore } from '../lib/session-store.js'

class FakeSession {
  constructor(id) {
    this.id = id
    this.events = []
  }

  snapshotEvents() {
    return this.events
  }

  append(type, data) {
    const event = { type, data: structuredClone(data), seq: this.events.length }
    this.events.push(event)
    return event
  }
}

const createStore = () => new SessionGatherStore((session, type, data) => session.append(type, data))
const args = () => ({
  operation: 'start',
  items: [{ name: '木头', target: 2, route: [{ type: 'tap', x: 120, y: 360 }] }],
})
const operations = session => session.events.filter(event => event.type === GATHER_EVENT).map(event => event.data.operation)

function report(store, session, view, extra = {}) {
  return store.report(session, {
    operation: 'report', runId: view.runId, token: view.action.token, ok: true, ...extra,
  })
}

test('操作追加到所属会话，运行中状态在同一插件实例内保持', () => {
  const session = new FakeSession('s1')
  const store = createStore()
  const started = store.start(session, args())
  assert.equal(store.status(session).status, 'running')
  assert.equal(store.status(session).action.token, started.action.token)
  assert.deepEqual(operations(session), ['start'])
  assert.equal(session.events[0].data.args.items[0].route[0].x, 120)
})

test('新插件实例恢复运行中清单时转为 needs_user，并只写一次 recover', () => {
  const session = new FakeSession('s1')
  const started = createStore().start(session, args())
  const restoredStore = createStore()
  const restored = restoredStore.status(session)
  assert.equal(restored.status, 'needs_user')
  assert.equal(restored.action, undefined)
  assert.equal(restored.runId, started.runId)
  assert.match(restored.message, /避免重复操作/)
  assert.deepEqual(operations(session), ['start', 'recover'])

  const again = createStore().status(session)
  assert.equal(again.status, 'needs_user')
  assert.deepEqual(operations(session), ['start', 'recover'])
})

test('恢复后旧 token 不能回报，resume 生成全新取图动作并持久化', () => {
  const session = new FakeSession('s1')
  const started = createStore().start(session, args())
  const store = createStore()
  store.status(session)
  const count = session.events.length
  assert.throws(() => report(store, session, started, { observation: 's1' }), GatherError)
  assert.equal(session.events.length, count)

  const resumed = store.resume(session, started.runId, [{ name: '木头', count: 1 }])
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.action.kind, 'screen')
  assert.notEqual(resumed.action.token, started.action.token)
  assert.equal(resumed.items[0].current, 1)
  assert.deepEqual(operations(session), ['start', 'recover', 'resume'])

  const recoveredAgain = createStore().status(session)
  assert.equal(recoveredAgain.status, 'needs_user')
  assert.equal(recoveredAgain.items[0].current, 1)
})

test('已完成清单跨实例保留数量和完成状态，不追加 recover', () => {
  const session = new FakeSession('s1')
  const store = createStore()
  const started = store.start(session, args())
  const tap = report(store, session, started, { observation: 's8' })
  const done = report(store, session, tap, { observed: [{ name: '木头', count: 2 }] })
  assert.equal(done.status, 'completed')

  const restored = createStore().status(session)
  assert.equal(restored.status, 'completed')
  assert.equal(restored.items[0].current, 2)
  assert.deepEqual(operations(session), ['start', 'report', 'report'])
})

test('暂停状态可直接恢复；恢复时达到目标则完成', () => {
  const session = new FakeSession('s1')
  const store = createStore()
  const started = store.start(session, args())
  store.pause(session, started.runId)
  const paused = createStore().status(session)
  assert.equal(paused.status, 'paused')
  assert.deepEqual(operations(session), ['start', 'pause'])

  const done = store.resume(session, started.runId, [{ name: '木头', count: 2 }])
  assert.equal(done.status, 'completed')
  assert.equal(createStore().status(session).status, 'completed')
})

test('停止后可在同一会话创建新清单，历史事件可完整重放', () => {
  const session = new FakeSession('s1')
  const store = createStore()
  const first = store.start(session, args())
  store.stop(session, first.runId)
  const secondArgs = args()
  secondArgs.items[0].target = 9
  const second = store.start(session, secondArgs)
  store.stop(session, second.runId)

  const restored = createStore().status(session)
  assert.equal(restored.runId, second.runId)
  assert.equal(restored.status, 'stopped')
  assert.equal(restored.items[0].target, 9)
  assert.deepEqual(operations(session), ['start', 'stop', 'start', 'stop'])
})

test('缓存忽略无关会话事件，不同会话仍然隔离', () => {
  const a = new FakeSession('a')
  const b = new FakeSession('b')
  const store = createStore()
  const startedA = store.start(a, args())
  const bArgs = args()
  bArgs.items[0].name = '石头'
  store.start(b, bArgs)
  a.append('user/message', { text: 'unrelated' })
  assert.equal(store.status(a).status, 'running')
  assert.equal(store.status(a).runId, startedA.runId)
  assert.equal(store.status(b).items[0].name, '石头')
  assert.deepEqual(operations(a), ['start'])
})

test('损坏或未知版本的会话记录失败关闭', () => {
  const session = new FakeSession('broken')
  session.append(GATHER_EVENT, { version: 999, operation: 'start', runId: 'bad', args: args() })
  assert.throws(() => createStore().status(session), /记录版本无效/)
})
