import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { GatherError } from './model.js'
import { SessionGatherStore } from './session-store.js'
import { gatherView, renderResult, toolCard } from './view.js'

export const name = 'lifeafter-gather'
export const inject = ['tools']

const observedSchema = {
  type: 'array',
  description: '本次从真实截图、OCR 或用户确认得到的绝对数量；不能填入估算增量。',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      name: { type: 'string', required: true, description: '清单中的资源名。' },
      count: { type: 'integer', required: true, description: '观察到的当前总数量，不是本轮增量。' },
    },
  },
}

const routeSchema = {
  type: 'array',
  description: '一轮采集路线。tap/long/swipe 的坐标必须来自当前设备原始截图像素；插件会在每个坐标手势前自动插入 screen。',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      type: { type: 'string', required: true, enum: ['tap', 'long', 'swipe', 'open', 'key', 'screen'] },
      x: { type: 'integer', description: 'tap/long/swipe 起点 X，原截图像素。' },
      y: { type: 'integer', description: 'tap/long/swipe 起点 Y，原截图像素。' },
      x2: { type: 'integer', description: '仅 swipe：终点 X。' },
      y2: { type: 'integer', description: '仅 swipe：终点 Y。' },
      durationMs: { type: 'integer', description: '仅 swipe：100–2000 毫秒。' },
      app: { type: 'string', description: '仅 open：应用包名或应用名。' },
      key: { type: 'string', enum: ['back', 'home', 'recents', 'notifications'], description: '仅 key：系统键。' },
    },
  },
}

const actionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    token: { type: 'string', required: true },
    kind: { type: 'string', required: true, enum: ['tap', 'long', 'swipe', 'open', 'key', 'screen'] },
    tool: { type: 'string', required: true },
    arguments: { type: 'json', required: true },
    item: { type: 'string', required: true },
    step: { type: 'integer', required: true },
    forGesture: { type: 'boolean', required: true },
  },
}

const outputSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    status: { type: 'string', required: true, enum: ['running', 'paused', 'needs_user', 'completed', 'stopped'] },
    runId: { type: 'string', required: true },
    activeItem: { type: 'string', required: true },
    message: { type: 'string', required: true },
    items: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          target: { type: 'integer', required: true },
          current: { type: 'integer', required: true },
          cycles: { type: 'integer', required: true },
          noProgress: { type: 'integer', required: true },
        },
      },
    },
    action: actionSchema,
  },
}

const OPERATION_KEYS = {
  start: new Set(['operation', 'items', 'maxCycles', 'maxNoProgress']),
  report: new Set(['operation', 'runId', 'token', 'ok', 'observation', 'observed', 'error']),
  status: new Set(['operation']),
  pause: new Set(['operation', 'runId']),
  resume: new Set(['operation', 'runId', 'observed']),
  stop: new Set(['operation', 'runId']),
}

function validateOperation(args) {
  const keys = OPERATION_KEYS[args.operation]
  if (!keys) throw new GatherError('不支持的 operation')
  for (const key of Object.keys(args)) {
    if (!keys.has(key)) throw new GatherError(`${args.operation} 不支持字段 ${key}`)
  }
  if (args.operation === 'report' && typeof args.ok !== 'boolean') throw new GatherError('report 必须提供布尔值 ok')
  if (args.error !== undefined && (typeof args.error !== 'string' || args.error.length > 500)) {
    throw new GatherError('error 必须是最多 500 字的字符串')
  }
}

function agentSession(exec) {
  const session = exec?.agent?.session
  const id = session?.id
  if (id === undefined || id === null || String(id) === '') {
    throw new ToolContextUnavailableError('lifeafter_gather 需要所属 Agent 会话，以隔离并持久化不同对话的清单')
  }
  return session
}

function execute(store, args, exec) {
  const session = agentSession(exec)
  validateOperation(args)
  switch (args.operation) {
    case 'start': return store.start(session, args)
    case 'status': return store.status(session)
    case 'report': return store.report(session, args)
    case 'pause': return store.pause(session, args.runId)
    case 'resume': return store.resume(session, args.runId, args.observed)
    case 'stop': return store.stop(session, args.runId)
  }
}

export function createGatherTool(store = new SessionGatherStore()) {
  return defineTool({
    name: 'lifeafter_gather',
    host: 'independent',
    description: `管理并执行《明日之后》采集清单。用户提到明日之后采集、采集路线、采集清单进度时使用。清单操作保存在所属 DSH 会话事件中；插件或会话恢复时，未回报的运行中动作会转为 needs_user，避免重复操作。

调用规则：
1. start 需要 items[{name,target,current?,route}]，route 支持 tap、long、swipe、open、key、screen。坐标必须来自当前设备原始截图；不知道就先调用 mcp__phone__screen(image:true,detail:true) 校准，绝不猜坐标。maxCycles 默认 20，maxNoProgress 默认 3。
2. 返回 action 时，原样调用 action.tool 和 action.arguments，再立即用 operation=report、相同 runId/token 回报。只要状态仍是 running 就继续，直至 completed 或 needs_user；原生确认弹窗仍由用户处理。
3. 坐标手势前插件会自动要求 mcp__phone__screen。forGesture=true 时必须实际取得截图和 observation，并在 report 填 observation；没有图、编号过期、校验失败就 report(ok:false)，不得执行手势、复用截图或改用其他点按工具绕过。
4. tap_xy 每张截图只能执行一次。工具报错、结果未知、点按校验失败或画面无法核对时 report(ok:false,error)，不要自动重试。pause 后 resume 会重新取图。
5. 手机动作成功不代表采集成功。只有从真实截图/OCR 或用户明确确认读到数量时，才在 report 或 resume 的 observed 中填写绝对总量。不得按动作次数估算或自行增加数量。数量减少、连续无增长或达到轮数上限会停止。
6. needs_user 时说明原因；需要人工操作时调用 mcp__phone__handoff，得到用户明确确认后才 resume。stop 停止当前清单，status 只查看不推进。`,
    parameters: {
      operation: { type: 'string', required: true, enum: Object.keys(OPERATION_KEYS) },
      items: {
        type: 'array',
        description: '仅 start：完整采集清单，1–20 项。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true },
            target: { type: 'integer', required: true, description: '目标总数量。' },
            current: { type: 'integer', description: '已经确认的当前总数量，默认 0。' },
            route: { ...routeSchema, required: true },
          },
        },
      },
      maxCycles: { type: 'integer', description: '仅 start：每项最多路线轮数，1–200，默认 20。' },
      maxNoProgress: { type: 'integer', description: '仅 start：连续多少轮无增长后停止，1–10，默认 3。' },
      runId: { type: 'string', description: '当前清单 runId。' },
      token: { type: 'string', description: '仅 report：当前 action.token，仅可使用一次。' },
      ok: { type: 'boolean', description: '仅 report：动作是否成功且结果明确；失败或未知必须为 false。' },
      observation: { type: 'string', description: '仅 report 且 forGesture=true：本次 screen 实际返回的 s*/b* 截图编号。' },
      observed: observedSchema,
      error: { type: 'string', description: '失败原因，最多 500 字。' },
    },
    output: {
      schema: outputSchema,
      render: (_args, value) => [{ type: 'text', text: renderResult(value) }],
      presentationMeta: toolCard((_args, value) => gatherView(value)),
    },
    async execute(args, exec) {
      try {
        return execute(store, args, exec)
      } catch (error) {
        if (error instanceof GatherError) throw new ToolArgsError([error.message])
        throw error
      }
    },
  })
}

export function apply(ctx) {
  ctx.tools.register(createGatherTool())
}
