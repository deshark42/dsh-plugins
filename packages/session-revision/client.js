window.__ModuleLoader__.load({
  id: '@local/dsh-session-revision',
  factory() {
    return {
      name: 'dsh-session-revision',
      inject: ['sessions', 'remote'],
      apply(ctx) {
        const removed = new WeakSet()
        const pending = new WeakMap()

        // The rc.2 client tracks per-session sequence watermarks independently
        // for history and projections. A replacement needs a new baseline for both.
        async function resync(id) {
          const session = ctx.sessions.binding(id)?.session
          if (!session) return
          if (pending.has(session)) return pending.get(session)
          session.projections.clear()
          const refresh = session.resync().finally(() => pending.delete(session))
          pending.set(session, refresh)
          await refresh
          const { openState, openError } = session.getSnapshot()
          if (openState === 'error') throw new Error(openError.message)
        }

        ctx.provide('sessionRevision', { resync })
        ctx.remote.$on('api-session/removed', id => {
          const session = ctx.sessions.binding(id)?.session
          if (session) removed.add(session)
        })
        ctx.remote.$on('api-session/added', ({ sessionId }) => {
          const session = ctx.sessions.binding(sessionId)?.session
          if (session && removed.delete(session)) {
            void resync(sessionId).catch(error => ctx.logger.warn(error.message))
          }
        })
      },
    }
  },
})
