import { resolve } from 'node:path'
import {
  areaFor, DeleteError, eraseSessionFiles, eraseStaged, recoverStagedDeletes, sessionDirectory, stagedPath,
} from './session-files.js'

const DELETE_PATH = '/api/dsh-session-delete'
const ORIGINAL = Symbol.for('cordis.original')
const EFFECT = Symbol.for('cordis.effect')

export const inject = ['agentLoop', 'agents', 'connection', 'sessionPersistence', 'sessions', 'workspaceRegistry']

// DSH 0.2.2-rc.1 keeps the stop-and-drain disposer in an AgentLoop effect.
// Match the exact nested scope identity before invoking the effect's own disposer.
function disposerFor(ctx, agent) {
  const loop = ctx.agentLoop[ORIGINAL] ?? ctx.agentLoop
  const scopeEffect = agent.ctx.fiber.dispose[EFFECT]
  const effects = loop.ctx?.fiber?._disposables
  if (scopeEffect !== undefined && effects !== undefined) {
    for (const dispose of effects) {
      const metadata = dispose[EFFECT]
      if (metadata?.label === `agentLoop.scope(${agent.id})` && metadata.children.includes(scopeEffect)) return dispose
    }
  }
  throw new DeleteError('lifecycle', 'The installed AgentLoop cannot release this agent safely')
}

function deletionOrder(rootId, headers) {
  const childrenByParent = new Map()
  for (const header of headers) {
    if (header.origin !== 'subagent' || header.parentSession === undefined) continue
    const children = childrenByParent.get(header.parentSession) ?? []
    children.push(header.id)
    childrenByParent.set(header.parentSession, children)
  }
  const queue = [rootId]
  const seen = new Set(queue)
  for (const id of queue) {
    for (const child of childrenByParent.get(id) ?? []) {
      if (seen.has(child)) continue
      seen.add(child)
      queue.push(child)
    }
  }
  return queue.reverse()
}

async function clearCatalog(ctx, id) {
  for (const workspace of ctx.workspaceRegistry.list()) {
    if (workspace.sessionIds.includes(id)) await workspace.detachSession(id)
  }
  await ctx.workspaceRegistry.unpinSession(id)
  await ctx.workspaceRegistry.unarchiveSession(id)
}

async function deleteSession(ctx, root, id) {
  const { sessionPersistence: persistence, workspaceRegistry: registry } = ctx
  const stored = await persistence.stat(id)
  const live = ctx.sessions.get(id)
  const header = live?.header ?? stored?.header
  if (header === undefined) {
    const area = await areaFor(root)
    if (area !== undefined) await eraseStaged(stagedPath(area, id))
    await clearCatalog(ctx, id)
    ctx.emit('api-session/removed', id)
    return
  }
  if (header.id !== id || header.origin === 'subagent' || header.cwd === undefined) {
    throw new DeleteError('not-found', 'The requested session is not a sidebar conversation')
  }
  if (stored?.location !== undefined) await sessionDirectory(root, stored)
  const initialAgent = ctx.agents.get(id)
  if (initialAgent !== undefined) disposerFor(ctx, initialAgent)

  const wasArchived = registry.archivedSessionIds.includes(id)
  const wasPinned = registry.pinnedSessionIds.includes(id)
  const removed = new Set()
  try {
    if (wasArchived) await ctx.parallel('workspace/session-stop', { sessionId: id })
    else await registry.archiveSession(id, { stopActivity: true })

    const agent = ctx.agents.get(id)
    if (agent !== undefined) {
      const dispose = disposerFor(ctx, agent)
      await ctx.get('subagents')?.drainDescendants([agent])
      await dispose()
    }
    const isLive = sessionId => ctx.sessions.get(sessionId) !== undefined || ctx.agents.get(sessionId) !== undefined
    if (isLive(id)) throw new DeleteError('busy', 'The session is still attached')
    const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, async () => [])
    if (activity.length !== 0) throw new DeleteError('busy', 'The session still has active work')

    const snapshots = await persistence.list()
    const headers = [...snapshots.map(item => item.header), ...ctx.sessions.list().map(item => item.header)]
    const ids = deletionOrder(id, headers)
    if (ids.some(isLive)) throw new DeleteError('busy', 'A related session is still attached')
    const area = await areaFor(root, true)
    for (const sessionId of ids) {
      await eraseSessionFiles(persistence, root, area, sessionId, isLive, committedId => { removed.add(committedId) })
      removed.add(sessionId)
      ctx.emit('api-session/removed', sessionId)
      await clearCatalog(ctx, sessionId)
    }
  } catch (failure) {
    try {
      if (!wasArchived && !removed.has(id) && registry.archivedSessionIds.includes(id)) {
        await registry.unarchiveSession(id)
        if (wasPinned) await registry.pinSession(id)
      }
    } catch (restoreFailure) {
      throw new DeleteError('partial', 'Deletion also failed to restore the original sidebar state', {
        cause: new AggregateError([failure, restoreFailure]),
      })
    }
    if (removed.size !== 0) {
      for (const sessionId of removed) ctx.emit('api-session/removed', sessionId)
      throw new DeleteError('partial', 'Some session files were already removed', { cause: failure })
    }
    throw failure
  }
}

function rejected(code, status = 409) {
  return Response.json({ ok: false, error: { code } }, { status })
}

export function apply(ctx, config) {
  const persistence = ctx.sessionPersistence
  if (persistence.name !== 'session-persistence-jsonl') {
    throw new Error('dsh-session-delete requires the DSH JSONL session store')
  }
  const root = resolve(persistence.config?.root ?? config.sessionsRoot)
  let queue = recoverStagedDeletes(root).catch(error => {
    ctx.logger.warn('dsh-session-delete: staged file cleanup failed', error)
  })

  ctx.effect(() => () => queue, 'session-delete: drain accepted deletions')
  ctx.connection.fetch.register({
    path: DELETE_PATH,
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return rejected('invalid', 415)
      }
      const payload = await request.json().catch(() => null)
      if (payload?.confirm !== true || typeof payload.sessionId !== 'string'
          || payload.sessionId.length === 0 || payload.sessionId.length > 255) return rejected('invalid', 400)

      const operation = queue.then(async () => {
        request.signal.throwIfAborted()
        await deleteSession(ctx, root, payload.sessionId)
      })
      queue = operation.then(() => {}, () => {})
      try {
        await operation
        return Response.json({ ok: true })
      } catch (error) {
        if (error?.name === 'SessionAlreadyOwnedError') return rejected('busy')
        ctx.logger.warn('dsh-session-delete: deletion did not finish', error)
        return rejected(error instanceof DeleteError ? error.code : 'failed')
      }
    },
  })
}
