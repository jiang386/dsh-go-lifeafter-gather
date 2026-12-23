const PHASES = {
  startup: '启动登录',
  recovery: '自动恢复',
  login: '登录',
  loading: '等待加载',
  team_wait: '等待组队',
  team_invite: '发起组队',
  team_accept: '接受邀请',
  combat: '大号清怪',
  gather: '采集',
  mail: '邮寄',
  mail_verify: '核对背包',
}
const ROLES = { solo: '单号', leader: '大号', member: '小号' }

export function gatherView(value) {
  const total = value.items.reduce((sum, item) => sum + item.target, 0)
  const current = value.items.reduce((sum, item) => sum + Math.min(item.current, item.target), 0)
  const completed = value.items.filter(item => item.current >= item.target).length
  const tone = value.status === 'completed'
    ? 'good'
    : value.status === 'needs_user'
      ? 'bad'
      : value.status === 'paused'
        ? 'warn'
        : 'info'
  const mode = value.autopilot
    ? `${ROLES[value.role] ?? value.role} · ${PHASES[value.phase] ?? value.phase} · 队伍 ${value.teamStatus}`
    : '手动路线模式'
  const children = [
    { type: 'callout', text: value.message, tone },
    { type: 'text', text: mode, tone: 'muted' },
    {
      type: 'progress',
      label: `总进度 ${current}/${total}`,
      value: Math.min(current, total),
      max: Math.max(total, 1),
      caption: `${completed}/${value.items.length} 项完成`,
      tone,
    },
    ...value.items.slice(0, 12).map(item => ({
      type: 'progress',
      label: item.name,
      value: Math.min(item.current, item.target),
      max: item.target,
      caption: `${item.current}/${item.target} · ${item.cycles} 轮`,
      tone: item.current >= item.target ? 'good' : item.noProgress > 0 ? 'warn' : 'info',
    })),
  ]
  if (value.mailItems?.length) children.push({ type: 'text', text: `允许邮寄：${value.mailItems.join('、')}`, tone: 'muted' })
  if (value.items.length > 12) children.push({ type: 'text', text: `另有 ${value.items.length - 12} 项`, tone: 'muted' })
  if (value.action) {
    const delay = value.action.notBefore ? ` · ${new Date(value.action.notBefore).toLocaleTimeString('zh-CN')} 后` : ''
    children.push({
      type: 'text',
      text: `下一步：${value.action.item} · ${value.action.kind} · 第 ${value.action.step + 1} 步${delay}`,
      tone: 'muted',
    })
  }
  return { type: 'stack', title: '明日采集 · Kimi', children }
}

export function toolCard(build) {
  return (args, value) => {
    try {
      const json = JSON.stringify(build(args, value))
      if (json === undefined || Buffer.byteLength(json, 'utf8') > 8192) return {}
      return { 'dsh-go/view': JSON.parse(json) }
    } catch {
      return {}
    }
  }
}

export function renderResult(value) {
  const lines = [
    `${value.message}（状态：${value.status}，runId：${value.runId || '无'}）`,
    `模式：${value.autopilot ? '自动' : '手动'}；角色：${ROLES[value.role] ?? value.role}；阶段：${PHASES[value.phase] ?? value.phase}；队伍：${value.teamStatus}`,
    ...value.items.map(item =>
      `- ${item.name}: ${item.current}/${item.target}；${item.cycles} 轮；连续无增长 ${item.noProgress} 轮`),
  ]
  if (value.mailItems?.length) lines.push(`仅允许邮寄：${value.mailItems.join('、')}`)
  if (value.action) {
    lines.push(
      `下一步 token：${value.action.token}`,
      `调用 ${value.action.tool}，参数：${JSON.stringify(value.action.arguments)}`,
      ...(value.action.notBefore ? [`必须等到 ${value.action.notBefore}（Unix 毫秒）后再执行，不能提前或密集轮询。`] : []),
      ...(value.action.kind === 'plan'
        ? [
          '根据本次截图在 report 填 observation、planned 具体路线及能确认的 ui；planned 可用 plan 收尾，但不能只返回 plan。',
          '若本次仍是 1600×720 参考布局：登录区域可参考 (800,555)，金色光效闪动不影响点击，不要等待静止或误判加载；左侧任务栏上滑可参考 (250,245)→(250,120)、400ms，并以 plan 收尾重新取图。布局不同必须重新定位。',
        ]
        : []),
      '执行后用 operation=report、相同 runId/token 回报；不得把动作成功当作资源数量已增长。',
    )
  }
  return lines.join('\n')
}
