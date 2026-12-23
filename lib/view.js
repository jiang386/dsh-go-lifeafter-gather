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
  const children = [
    { type: 'callout', text: value.message, tone },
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
  if (value.items.length > 12) children.push({ type: 'text', text: `另有 ${value.items.length - 12} 项`, tone: 'muted' })
  if (value.action) {
    children.push({
      type: 'text',
      text: `下一步：${value.action.item} · ${value.action.kind} · 路线第 ${value.action.step + 1} 步`,
      tone: 'muted',
    })
  }
  return { type: 'stack', title: '明日之后采集清单', children }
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
    ...value.items.map(item =>
      `- ${item.name}: ${item.current}/${item.target}；${item.cycles} 轮；连续无增长 ${item.noProgress} 轮`),
  ]
  if (value.action) {
    lines.push(
      `下一步 token：${value.action.token}`,
      `调用 ${value.action.tool}，参数：${JSON.stringify(value.action.arguments)}`,
      '执行后用 operation=report、相同 runId/token 回报；不得把动作成功当作资源数量已增长。',
    )
  }
  return lines.join('\n')
}
