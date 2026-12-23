import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createUnpublishedSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolContextUnavailableError, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { apply, createGatherTool, inject, name } from '../lib/index.js'
import { GatherStore } from '../lib/model.js'
import { gatherView, toolCard } from '../lib/view.js'

const startArgs = () => ({
  operation: 'start',
  items: [{ name: '木头', target: 2, route: [{ type: 'tap', x: 120, y: 360 }] }],
})
const exec = (session = 'session-1') => {
  if (typeof session === 'object') return { agent: { session } }
  const events = []
  return {
    agent: {
      session: {
        id: session,
        snapshotEvents: () => events,
        append: (type, data) => {
          events.push({ type, data: structuredClone(data) })
          return events.at(-1)
        },
      },
    },
  }
}

async function call(tool, args, session) {
  const value = await tool.execute(args, exec(session))
  assert.deepEqual(validateJsonSchemaValue(tool.output.schema, value, 'value'), [])
  return value
}

test('apply 使用真实 defineTool 注册工具和原生卡片', async (t) => {
  const memoryCtx = new Context()
  await memoryCtx.plugin(MemorySessionDataService)
  const session = await createUnpublishedSession(memoryCtx, { id: 'lifeafter-plugin-apply' })
  t.after(() => memoryCtx.fiber.dispose())
  const registered = []
  assert.equal(name, 'kimi-lifeafter-gather')
  assert.deepEqual(inject, ['tools'])
  apply({ tools: { register: definition => registered.push(definition) } })
  assert.equal(registered.length, 1)
  const tool = registered[0]
  assert.equal(tool.name, 'kimi_lifeafter_gather')
  assert.equal(tool.host, 'independent')

  const empty = await call(tool, { operation: 'status' }, session)
  assert.equal(empty.status, 'stopped')
  const started = await call(tool, startArgs(), session)
  const meta = tool.output.presentationMeta(startArgs(), started)
  assert.equal(meta['dsh-go/view'].title, '明日采集 · Kimi')
  assert.ok(Buffer.byteLength(JSON.stringify(meta['dsh-go/view']), 'utf8') < 8192)
  assert.match(tool.output.render(startArgs(), started)[0].text, /mcp__phone__screen/)
  assert.match(tool.description, /不能按动作次数估算/)
  assert.match(tool.description, /光效闪动只是正常视觉效果/)
})

test('真实工具完成取图、点按回报、观察达标的端到端模拟', async () => {
  const tool = createGatherTool(new GatherStore())
  const started = await call(tool, startArgs())
  const observedScreen = await call(tool, {
    operation: 'report', runId: started.runId, token: started.action.token, ok: true, observation: 's11',
  })
  assert.equal(observedScreen.action.tool, 'mcp__phone__tap_xy')
  assert.equal(observedScreen.action.arguments.observation, 's11')
  const completed = await call(tool, {
    operation: 'report',
    runId: started.runId,
    token: observedScreen.action.token,
    ok: true,
    observed: [{ name: '木头', count: 2 }],
  })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.action, undefined)
})

test('真实输入 schema 拒绝缺坐标和错误枚举', async () => {
  const tool = createGatherTool(new GatherStore())
  await assert.rejects(tool.execute({ operation: 'unknown' }, exec()), /invalid arguments/)
  await assert.rejects(tool.execute({
    operation: 'start', items: [{ name: '木头', target: 2, route: [{ type: 'tap', x: 1 }] }],
  }, exec()), /invalid arguments/)
  await assert.rejects(tool.execute({ operation: 'report', runId: 'x', token: 'y' }, exec()), /invalid arguments/)
})

test('operation 专属字段与语义校验不会静默忽略', async () => {
  const tool = createGatherTool(new GatherStore())
  await assert.rejects(call(tool, { operation: 'status', runId: 'ignored' }), /status 不支持字段/)
  await assert.rejects(call(tool, { ...startArgs(), error: 'ignored' }), /start 不支持字段/)
  await assert.rejects(call(tool, {
    ...startArgs(), items: [{ name: '木头', target: 2, route: [{ type: 'swipe', x: 1, y: 2, x2: 3, y2: 4, durationMs: 50 }] }],
  }), /durationMs/)
})

test('清单按 Agent 会话隔离', async () => {
  const tool = createGatherTool(new GatherStore())
  const a = await call(tool, startArgs(), 'session-a')
  const bArgs = startArgs()
  bArgs.items[0].name = '石头'
  const b = await call(tool, bArgs, 'session-b')
  assert.equal((await call(tool, { operation: 'status' }, 'session-a')).runId, a.runId)
  assert.equal((await call(tool, { operation: 'status' }, 'session-b')).runId, b.runId)
  assert.equal((await call(tool, { operation: 'status' }, 'session-b')).items[0].name, '石头')
})

test('无 Agent 会话时明确拒绝，避免串用清单', async () => {
  const tool = createGatherTool(new GatherStore())
  await assert.rejects(tool.execute({ operation: 'status' }, {}), ToolContextUnavailableError)
})

test('原生卡片进度截断到目标值，且超过 12 项仍在组件预算内', () => {
  const value = {
    status: 'running',
    runId: 'r',
    activeItem: '资源1',
    message: '测试',
    items: Array.from({ length: 20 }, (_, index) => ({
      name: `资源${index + 1}`, target: 10, current: 12, cycles: 1, noProgress: 0,
    })),
    action: { token: 't', kind: 'tap', tool: 'mcp__phone__tap_xy', arguments: {}, item: '资源1', step: 0, forGesture: false },
  }
  const view = gatherView(value)
  assert.equal(view.children.length, 17)
  assert.equal(view.children[2].value, 200)
  assert.equal(view.children[2].max, 200)
  assert.ok(Buffer.byteLength(JSON.stringify(view), 'utf8') < 8192)
})

test('异常卡片不破坏正常工具结果', () => {
  assert.deepEqual(toolCard(() => { throw new Error('broken') })({}, {}), {})
  assert.deepEqual(toolCard(() => ({ text: 'x'.repeat(9000) }))({}, {}), {})
})
