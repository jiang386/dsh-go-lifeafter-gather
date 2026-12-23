import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionStore, { Session } from '@deepseek-ai/dsh-session-store'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { apply } from '../lib/index.js'
import { GatherError } from '../lib/model.js'
import { GATHER_EVENT, SessionGatherStore } from '../lib/session-store.js'

const startArgs = () => ({
  operation: 'start',
  items: [{ name: '木头', target: 2, route: [{ type: 'tap', x: 120, y: 360 }] }],
})

async function fixture(t) {
  const memoryCtx = new Context()
  await memoryCtx.plugin(MemorySessionDataService)
  const session = await createUnpublishedSession(memoryCtx, { id: 'lifeafter-runtime' })

  const ctx = new Context()
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin({ name: 'lifeafter-runtime-test', inject: ['tools'], apply })
  t.after(async () => {
    await ctx.fiber.dispose()
    await memoryCtx.fiber.dispose()
  })

  const agent = { id: 'lifeafter-agent', session }
  let sequence = 0
  async function rawCall(args) {
    return executeModelToolFixture(ctx, {
      callId: `call-${++sequence}`,
      name: 'kimi_lifeafter_gather',
      arguments: args,
      signal: new AbortController().signal,
      agent,
    })
  }
  async function call(args) {
    const result = await rawCall(args)
    assert.equal(result.isError, false, result.content?.map(block => block.text ?? '').join(''))
    return result.value
  }
  return { session, call, rawCall }
}

test('官方 ToolRuntime + 真实 Session 完成采集闭环并写入事件', async (t) => {
  const { session, call } = await fixture(t)
  const started = await call(startArgs())
  assert.equal(started.status, 'running')
  assert.equal(started.action.tool, 'mcp__phone__screen')

  const tap = await call({
    operation: 'report', runId: started.runId, token: started.action.token, ok: true, observation: 's21',
  })
  assert.equal(tap.action.arguments.observation, 's21')
  const done = await call({
    operation: 'report',
    runId: started.runId,
    token: tap.action.token,
    ok: true,
    observed: [{ name: '木头', count: 2 }],
  })
  assert.equal(done.status, 'completed')
  assert.equal(session.snapshotEvents().filter(event => event.type === GATHER_EVENT).length, 3)

  const restored = new SessionGatherStore().status(session)
  assert.equal(restored.status, 'completed')
  assert.equal(restored.items[0].current, 2)
})

test('官方 ToolRuntime 接受自动模式的 plan、ui 和持久化字段', async (t) => {
  const { call } = await fixture(t)
  const started = await call({
    operation: 'start',
    items: [{ name: '木头', target: 1, route: [{ type: 'tap', x: 10, y: 20 }] }],
    autopilot: {
      app: 'com.netease.mrzh',
      role: 'solo',
      startupRoute: [{ type: 'plan' }],
      recoveryRoute: [{ type: 'screen' }],
    },
  })
  assert.equal(started.autopilot, true)
  assert.equal(started.phase, 'startup')
  assert.equal(started.action.kind, 'plan')
  const waitingTap = await call({
    operation: 'report', runId: started.runId, token: started.action.token, ok: true,
    observation: 's41', ui: { state: 'ready' }, planned: [{ type: 'tap', x: 10, y: 20 }],
  })
  assert.equal(waitingTap.action.kind, 'screen')
  const tap = await call({
    operation: 'report', runId: started.runId, token: waitingTap.action.token, ok: true, observation: 's42',
  })
  const done = await call({
    operation: 'report', runId: started.runId, token: tap.action.token, ok: true,
    observed: [{ name: '木头', count: 1 }],
  })
  assert.equal(done.status, 'completed')
})

test('真实 Session 跨实例恢复使旧动作失效，确认后重新取图', async (t) => {
  const { session, call, rawCall } = await fixture(t)
  const started = await call(startArgs())
  const restored = new SessionGatherStore().status(session)
  assert.equal(restored.status, 'needs_user')
  assert.equal(restored.action, undefined)

  const stale = await rawCall({
    operation: 'report', runId: started.runId, token: started.action.token, ok: true, observation: 's22',
  })
  assert.equal(stale.isError, true)
  assert.match(stale.content.map(block => block.text ?? '').join(''), /只有运行中的清单/)
  const resumed = await call({ operation: 'resume', runId: started.runId })
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.action.kind, 'screen')
  assert.notEqual(resumed.action.token, started.action.token)
  assert.deepEqual(
    session.snapshotEvents().filter(event => event.type === GATHER_EVENT).map(event => event.data.operation),
    ['start', 'recover', 'resume'],
  )
})

async function persistedContext(root) {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  await ctx.plugin(PersistedSessionDataService)
  return ctx
}

function gatherOperations(session) {
  return session.snapshotEvents()
    .filter(event => event.type === GATHER_EVENT)
    .map(event => event.data.operation)
}

test('官方 JSONL 真实落盘，关闭重开后安全恢复并完成清单', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lifeafter-gather-persistence-'))
  const id = 'lifeafter-jsonl-runtime'
  const contexts = []
  t.after(async () => {
    for (const ctx of contexts.reverse()) await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const openContext = async () => {
    const ctx = await persistedContext(root)
    contexts.push(ctx)
    return ctx
  }

  const firstCtx = await openContext()
  const firstData = await firstCtx.sessionData.create(id)
  const firstSession = Session.fromData(firstData, { mode: 'create' })
  const firstStore = new SessionGatherStore()
  const started = firstStore.start(firstSession, startArgs())
  const firstRecord = firstSession.snapshotEvents().find(event => event.type === GATHER_EVENT)
  assert.equal(firstRecord.ignorable, true)
  const firstTap = firstStore.report(firstSession, {
    operation: 'report', runId: started.runId, token: started.action.token, ok: true, observation: 's71',
  })
  const beforeRestart = firstStore.report(firstSession, {
    operation: 'report',
    runId: started.runId,
    token: firstTap.action.token,
    ok: true,
    observed: [{ name: '木头', count: 1 }],
  })
  assert.equal(beforeRestart.status, 'running')
  assert.equal(beforeRestart.items[0].cycles, 1)
  assert.equal(beforeRestart.action.kind, 'screen')
  await firstData.flush()

  const stored = await firstCtx.sessionPersistence.stat(id)
  assert.equal(stored.location.kind, 'jsonl')
  const raw = await readFile(stored.location.path, 'utf8')
  assert.match(raw, /lifeafter-gather\/state/)
  assert.match(raw, /"operation":"start"/)
  assert.match(raw, /"operation":"report"/)
  await firstData.close()
  await firstCtx.fiber.dispose()

  const secondCtx = await openContext()
  const secondData = await secondCtx.sessionData.open(id, { mode: 'write' })
  const secondSession = Session.fromData(secondData, { mode: 'restore' })
  const restoredStore = new SessionGatherStore()
  const restored = restoredStore.status(secondSession)
  assert.equal(restored.status, 'needs_user')
  assert.equal(restored.action, undefined)
  assert.equal(restored.items[0].current, 1)
  assert.equal(restored.items[0].cycles, 1)
  assert.match(restored.message, /避免重复操作/)
  assert.deepEqual(gatherOperations(secondSession), ['start', 'report', 'report', 'recover'])

  const eventCount = secondSession.snapshotEvents().length
  assert.throws(() => restoredStore.report(secondSession, {
    operation: 'report',
    runId: started.runId,
    token: beforeRestart.action.token,
    ok: true,
    observation: 's72',
  }), GatherError)
  assert.equal(secondSession.snapshotEvents().length, eventCount)

  const resumed = restoredStore.resume(secondSession, started.runId)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.action.kind, 'screen')
  assert.notEqual(resumed.action.token, beforeRestart.action.token)
  const secondTap = restoredStore.report(secondSession, {
    operation: 'report', runId: started.runId, token: resumed.action.token, ok: true, observation: 's72',
  })
  const done = restoredStore.report(secondSession, {
    operation: 'report',
    runId: started.runId,
    token: secondTap.action.token,
    ok: true,
    observed: [{ name: '木头', count: 2 }],
  })
  assert.equal(done.status, 'completed')
  await secondData.flush()
  await secondData.close()
  await secondCtx.fiber.dispose()

  const thirdCtx = await openContext()
  const thirdData = await thirdCtx.sessionData.open(id, { mode: 'write' })
  const thirdSession = Session.fromData(thirdData, { mode: 'restore' })
  const completed = new SessionGatherStore().status(thirdSession)
  assert.equal(completed.status, 'completed')
  assert.equal(completed.items[0].current, 2)
  assert.equal(completed.action, undefined)
  assert.deepEqual(
    gatherOperations(thirdSession),
    ['start', 'report', 'report', 'recover', 'resume', 'report', 'report'],
  )
  await thirdData.flush()
  await thirdData.close()
  await thirdCtx.fiber.dispose()
})

test('自动模式真实 JSONL 重开保留创建时间且恢复事件不重复', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'kimi-lifeafter-auto-persistence-'))
  const id = 'kimi-lifeafter-auto-jsonl'
  const contexts = []
  t.after(async () => {
    for (const ctx of contexts.reverse()) await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const open = async () => {
    const ctx = await persistedContext(root)
    contexts.push(ctx)
    return ctx
  }

  const firstCtx = await open()
  const firstData = await firstCtx.sessionData.create(id)
  const firstSession = Session.fromData(firstData, { mode: 'create' })
  const started = new SessionGatherStore().start(firstSession, {
    items: [{ name: '木头', target: 2, route: [{ type: 'screen' }] }],
    autopilot: {
      app: 'com.netease.mrzh', role: 'member', startupRoute: [{ type: 'screen' }],
      recoveryRoute: [{ type: 'screen' }], acceptRoute: [{ type: 'screen' }],
    },
  })
  await firstData.flush()
  await firstData.close()
  await firstCtx.fiber.dispose()

  const secondCtx = await open()
  const secondData = await secondCtx.sessionData.open(id, { mode: 'write' })
  const secondSession = Session.fromData(secondData, { mode: 'restore' })
  const recovered = new SessionGatherStore().status(secondSession)
  assert.equal(recovered.status, 'running')
  assert.equal(recovered.phase, 'recovery')
  assert.equal(recovered.createdAt, started.createdAt)
  assert.deepEqual(gatherOperations(secondSession), ['start', 'recover'])
  await secondData.flush()
  await secondData.close()
  await secondCtx.fiber.dispose()

  const thirdCtx = await open()
  const thirdData = await thirdCtx.sessionData.open(id, { mode: 'write' })
  const thirdSession = Session.fromData(thirdData, { mode: 'restore' })
  const restoredAgain = new SessionGatherStore().status(thirdSession)
  assert.equal(restoredAgain.phase, 'recovery')
  assert.equal(restoredAgain.createdAt, started.createdAt)
  assert.deepEqual(gatherOperations(thirdSession), ['start', 'recover'])
  await thirdData.close()
  await thirdCtx.fiber.dispose()
})
