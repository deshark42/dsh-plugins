import { principalOf, Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { swipe as perform } from './actions.js'

export const name = 'dsh-swipe'
export const inject = ['sessionController', 'sessionRevision']

const ACTIONS = new Set(['status', 'edit', 'reroll', 'select'])

function check(request) {
  if (request === null || typeof request !== 'object' || Array.isArray(request)) {
    throw new RemoteError('swipe/bad-request', '无效的会话操作请求。', {})
  }
  if (typeof request.sessionId !== 'string' || request.sessionId.length === 0) {
    throw new RemoteError('swipe/bad-request', '缺少会话标识。', {})
  }
  if (!ACTIONS.has(request.action)) {
    throw new RemoteError('swipe/bad-request', '不支持的会话操作。', {})
  }
}

/**
 * Host half: expose the owner-only RPC used by the browser controls.
 * @param {object} ctx - plugin context carrying the session services.
 */
export function apply(ctx) {
  class SwipeRemote extends TypertRemoteService {
    constructor(scope) {
      super(scope, 'swipe')
    }

    /**
     * One endpoint for reading candidate state and changing the active turn.
     * @param {object} request - action request from the browser.
     * @returns {Promise<object>} status or the new revision.
     */
    async swipe(request) {
      if (principalOf(this.ctx.invocation) !== undefined) {
        throw new RemoteError('swipe/owner-only', '只有所有者可以修改会话。', {})
      }
      check(request)
      try {
        return await perform(this.ctx, request)
      } catch (error) {
        if (error instanceof RemoteError) throw error
        throw new RemoteError(
          'swipe/rejected',
          error instanceof Error && error.message ? error.message : '操作失败，请重试。',
          {},
        )
      }
    }
  }

  Remote('swipe')(SwipeRemote.prototype.swipe, {
    kind: 'method',
    name: 'swipe',
    static: false,
    private: false,
    addInitializer(initialize) {
      initialize.call(Object.create(SwipeRemote.prototype))
    },
  })

  ctx.plugin(SwipeRemote)
}
