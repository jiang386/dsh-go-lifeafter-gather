import { defineTool, ToolArgsError, ToolContextUnavailableError } from '@deepseek-ai/dsh-tools'
import { GatherError } from './model.js'
import { SessionGatherStore } from './session-store.js'
import { gatherView, renderResult, toolCard } from './view.js'

export const name = 'kimi-lifeafter-gather'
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
  description: '手机路线。tap/long/swipe 坐标必须来自当前设备原始截图；plan 会取图并要求 Agent 按画面生成下一段具体路线。',
  items: {
    type: 'object',
    additionalProperties: false,
    properties: {
      type: { type: 'string', required: true, enum: ['tap', 'long', 'swipe', 'open', 'key', 'screen', 'plan'] },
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

const uiSchema = {
  type: 'object',
  additionalProperties: false,
  description: '仅随 screen/plan 回报本次真实截图识别结果；看不清就不填，禁止猜测。',
  properties: {
    state: { type: 'string', enum: ['ready', 'login', 'loading', 'disconnected', 'blocked'] },
    team: { type: 'string', enum: ['none', 'invited', 'joined'], description: '是否看到队伍邀请或已入队。' },
    teamSize: { type: 'integer', description: '队伍旗标/标记上显示的人数；达到 2 等同 joined，立即开始。' },
    bagUsed: { type: 'integer', description: '背包已用格数/容量，必须与 bagCapacity 同时提供。' },
    bagCapacity: { type: 'integer', description: '背包总容量。' },
    mailNeeded: { type: 'boolean', description: '真实画面是否明确提示背包已满或需要邮寄。' },
  },
}

const autopilotSchema = {
  type: 'object',
  additionalProperties: false,
  description: '可选自动模式。leader 为大号，member 为小号；各路线省略时由 plan 按真实截图动态规划。',
  properties: {
    app: { type: 'string', required: true, description: '明日之后应用包名或设备可识别的应用名。' },
    role: { type: 'string', enum: ['solo', 'leader', 'member'], description: '默认 solo；两台设备分别运行 leader/member。' },
    teamWaitSeconds: { type: 'integer', description: 'member 等组队邀请的秒数，默认 600；超时独立采集。' },
    mailItems: { type: 'array', items: { type: 'string' }, description: '允许邮寄的闲置资源/原材料；当前采集目标受保护，不能列入。' },
    mailAtPercent: { type: 'integer', description: '背包占用达到该百分比即邮寄，默认 75。' },
    startupRoute: routeSchema,
    recoveryRoute: { ...routeSchema, description: '掉线、动作失败或会话恢复后的自动恢复路线。' },
    loginRoute: { ...routeSchema, description: '登录页操作路线，默认 plan；最多连续尝试 3 次，之后重开游戏。' },
    inviteRoute: { ...routeSchema, description: 'leader 发起组队邀请的路线，默认 plan。' },
    acceptRoute: { ...routeSchema, description: 'member 接受邀请的路线，默认 plan。' },
    combatRoute: { ...routeSchema, description: 'leader 每轮采集前的清怪路线，默认 plan。' },
    mailRoute: { ...routeSchema, description: '前往邮寄、选择 mailItems、确认并返回的路线，默认 plan。' },
  },
}

const actionSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    token: { type: 'string', required: true },
    kind: { type: 'string', required: true, enum: ['tap', 'long', 'swipe', 'open', 'key', 'screen', 'plan'] },
    tool: { type: 'string', required: true },
    arguments: { type: 'json', required: true },
    item: { type: 'string', required: true },
    step: { type: 'integer', required: true },
    forGesture: { type: 'boolean', required: true },
    notBefore: { type: 'integer', description: '该 Unix 毫秒时间前不要执行动作。' },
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
    autopilot: { type: 'boolean', required: true },
    phase: { type: 'string', required: true },
    role: { type: 'string', required: true, enum: ['solo', 'leader', 'member'] },
    teamStatus: { type: 'string', required: true },
    createdAt: { type: 'integer', required: true },
    mailItems: { type: 'array', required: true, items: { type: 'string' } },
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
  start: new Set(['operation', 'items', 'maxCycles', 'maxNoProgress', 'autopilot']),
  report: new Set(['operation', 'runId', 'token', 'ok', 'observation', 'observed', 'error', 'ui', 'planned']),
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
    throw new ToolContextUnavailableError('kimi_lifeafter_gather 需要所属 Agent 会话，以隔离并持久化不同对话的清单')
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
    name: 'kimi_lifeafter_gather',
    host: 'independent',
    description: `Kimi 版《明日之后》自动采集与清单管理。支持自动打开游戏、登录/掉线恢复、双号组队、leader 清怪、member 接受邀请及超时独立采集、背包阈值邮寄和按真实数量核对进度。状态保存在所属 DSH 会话事件中。

调用规则：
1. start 必须提供 items[{name,target,current?,route}]。传统模式 route 使用 tap/long/swipe/open/key/screen；自动模式增加 autopilot，并可将 route 设为 [{type:'plan'}]，由你根据每张真实截图规划下一步。不知道坐标绝不猜测。
2. 返回 action 时原样执行 action.tool/arguments，再立即以相同 runId/token 调 report。running 时持续执行；有 notBefore 时必须等到该 Unix 毫秒时间后再取图，不能密集轮询。
3. 坐标手势前会自动取图。forGesture=true 必须实际取得截图和 observation 并在 report 填写；每张截图只能执行一次 tap_xy，不复用 observation。plan 同样先执行 screen，并在 report 提供 observation 和 planned[1–30] 具体步骤。planned 可用 plan 收尾，但前面必须至少有一个具体动作，以便滑动后重新取图规划；不得只返回 plan。
4. 每次 screen/plan 都检查登录、掉线、加载、队伍邀请、旗标人数和背包。能明确识别时在 ui 填 state/team/teamSize/bagUsed+bagCapacity/mailNeeded；看不清就不填。ui 只能随 screen/plan 回报。
5. autopilot.role=leader：执行 inviteRoute，并在每轮采集前执行 combatRoute 清怪。role=member：发现 team=invited 立即执行 acceptRoute；team=joined 或旗标 teamSize>=2 表示两人已经入队，立即开始采集，不再等待。只有尚未入队时才等待 teamWaitSeconds（默认 600），超时独立采集。两台设备分别启动对应角色，不要在同一前台设备假设能同时操作两个账号。
6. 启动与恢复：登录页执行 loginRoute，最多连续尝试 3 次，仍失败再重开游戏；登录后及恢复后进入 loading，按 10、20、30 秒间隔取图，最长等待 3 分钟，不在加载中重复点按。明确掉线、动作失败或会话恢复时执行 recoveryRoute；连续 3 次仍失败才 needs_user。验证码、权限或账号风控必须以 ui.state=blocked 回报并交人工，不得绕过。不要索取或保存密码。
7. 邮寄：mailItems 只列暂时不用的资源/原材料，当前采集目标不能列入。bagUsed/bagCapacity 达到 mailAtPercent（默认 75%）或 mailNeeded=true 时执行 mailRoute；只选择 mailItems，随后取图确认空间释放再返回采集。最多自动重规划邮寄 2 次。
8. 手机动作成功不代表采集成功。observed 只能填写真实截图/OCR 或用户明确确认的绝对总量，不能按动作次数估算。数量减少会停止；自动模式连续无增长或达到轮数上限会重规划路线，最多 3 次。
9. needs_user 时说明原因并调用 mcp__phone__handoff；用户处理后 resume。stop 停止清单，status 只查看。原生确认弹窗仍由用户处理，不得绕过。
10. 本设备参考截图：仅当本次 screen 仍为 1600×720 且布局一致时，登录页“点击登录游戏”区域中心可参考原像素 (800,555)。金色文字和光效闪动只是正常视觉效果，点击该区域任意位置均可；不得因闪动判为 loading/disconnected、等待静止或重复取图。左侧任务栏目标不可见时，可参考从 (250,245) 向上滑到 (250,120)、durationMs=400，并将 plan 放在 planned 末尾，滑动后重新取图。尺寸或布局不同必须按本次截图重新定位，不得套用参考坐标或连续盲滑。`,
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
      autopilot: autopilotSchema,
      maxCycles: { type: 'integer', description: '仅 start：每项最多路线轮数，1–200，默认 20。' },
      maxNoProgress: { type: 'integer', description: '仅 start：连续多少轮无增长后停止或重规划，1–10，默认 3。' },
      runId: { type: 'string', description: '当前清单 runId。' },
      token: { type: 'string', description: '仅 report：当前 action.token，仅可使用一次。' },
      ok: { type: 'boolean', description: '仅 report：动作是否成功且结果明确；失败或未知必须为 false。' },
      observation: { type: 'string', description: '本次 screen 实际返回的 s*/b* 截图编号。' },
      observed: observedSchema,
      ui: uiSchema,
      planned: { ...routeSchema, description: '仅 plan：根据本次截图生成具体步骤；可用 plan 收尾，但前面至少一个具体动作。' },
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
