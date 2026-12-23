import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { emptyGatherStatus, GatherError, GatherRun } from './model.js'

export const GATHER_EVENT = 'plugin:kimi-lifeafter-gather/state'
const EVENT_VERSION = 1

function fail(message) {
  throw new GatherError(message)
}

function requireSession(session) {
  if (!session || typeof session.snapshotEvents !== 'function' || typeof session.append !== 'function') {
    fail('当前 DSH 会话不支持事件持久化')
  }
  return session
}

function event(operation, runId, args) {
  return {
    version: EVENT_VERSION,
    operation,
    runId,
    ...args === undefined ? {} : { args },
  }
}

function applyEvent(run, data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data) || data.version !== EVENT_VERSION) {
    fail('采集清单会话记录版本无效')
  }
  if (data.operation === 'start') {
    if (run?.isActive()) fail('采集清单会话记录包含重复的活动中清单')
    return new GatherRun(data.args, data.runId)
  }
  if (!run) fail('采集清单会话记录缺少 start')
  switch (data.operation) {
    case 'report': run.report(data.args); break
    case 'pause': run.pause(data.runId); break
    case 'resume': run.resume(data.runId, data.args?.observed); break
    case 'recover': run.recover(data.runId); break
    case 'stop': run.stop(data.runId); break
    default: fail(`采集清单会话记录包含未知操作：${String(data.operation)}`)
  }
  return run
}

export class SessionGatherStore {
  constructor(appendRecord = appendPluginRecord) {
    this.cache = new Map()
    this.appendRecord = appendRecord
  }

  load(session) {
    requireSession(session)
    const id = String(session.id)
    let events = session.snapshotEvents()
    let cached = this.cache.get(id)
    let recovering = cached === undefined
    let run = cached?.run
    let offset = cached?.eventCount ?? 0
    if (offset > events.length) {
      cached = undefined
      recovering = true
      run = undefined
      offset = 0
    }
    let lastOperation
    for (let index = offset; index < events.length; index += 1) {
      if (events[index].type === GATHER_EVENT) {
        run = applyEvent(run, events[index].data)
        lastOperation = events[index].data.operation
      }
    }

    if (recovering && run?.status === 'running' && lastOperation !== 'recover') {
      run.recover(run.runId)
      this.appendRecord(session, GATHER_EVENT, event('recover', run.runId))
      events = session.snapshotEvents()
    }
    this.cache.set(id, { run, eventCount: events.length })
    return run
  }

  save(session, run, operation, args) {
    this.appendRecord(session, GATHER_EVENT, event(operation, run.runId, args))
    this.cache.set(String(session.id), { run, eventCount: session.snapshotEvents().length })
  }

  start(session, args) {
    const existing = this.load(session)
    if (existing?.isActive()) fail('当前会话已有未停止的清单；请先 status、stop 或 resume')
    const run = new GatherRun(args)
    this.save(session, run, 'start', {
      items: args.items,
      ...args.maxCycles === undefined ? {} : { maxCycles: args.maxCycles },
      ...args.maxNoProgress === undefined ? {} : { maxNoProgress: args.maxNoProgress },
      ...args.autopilot === undefined ? {} : { autopilot: args.autopilot },
      createdAt: run.createdAt,
    })
    return run.snapshot()
  }

  status(session) {
    return this.load(session)?.snapshot() ?? emptyGatherStatus()
  }

  report(session, args) {
    const run = this.load(session)
    if (!run) fail('当前会话没有采集清单，请先 start')
    const result = run.report(args)
    this.save(session, run, 'report', args)
    return result
  }

  pause(session, runId) {
    const run = this.load(session)
    if (!run) fail('当前会话没有采集清单，请先 start')
    const result = run.pause(runId)
    this.save(session, run, 'pause')
    return result
  }

  resume(session, runId, observed) {
    const run = this.load(session)
    if (!run) fail('当前会话没有采集清单，请先 start')
    const result = run.resume(runId, observed)
    this.save(session, run, 'resume', observed === undefined ? undefined : { observed })
    return result
  }

  stop(session, runId) {
    const run = this.load(session)
    if (!run) fail('当前会话没有采集清单，请先 start')
    const result = run.stop(runId)
    this.save(session, run, 'stop')
    return result
  }
}
