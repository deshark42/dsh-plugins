/**
 * Browser half: edit human prompts and manage candidates of the latest turn,
 * or of the latest human reply when later background turns exist.
 * Registered as an external client module; no build step.
 */

window.__ModuleLoader__.load({
  id: '@local/dsh-swipe',

  meta() {
    return {
      stylesheets: {
        'style.css': {
          text: () => styleText(),
        },
      },
    }
  },

  factory(require) {
    const React = require('react')
    const {
      Button,
      Modal,
      Tooltip,
      IconEditOutlineRegular,
      IconChevronLeftOutlineRegular,
      IconChevronRightOutlineRegular,
      IconRefreshOutlineRegular,
    } = require('@deepseek-ai/dsh-client-ui-primitives')

    const h = React.createElement
    const { useEffect, useState } = React
    const NS = 'swipe'
    const BUSY = '正在生成回复，暂时无法操作。'
    const STALE = '这条回复已不是最新回复，请刷新后重试。'

    const zh = {
      'action.edit': '编辑此消息',
      'action.reroll': '重新生成',
      'action.previous': '上一个候选',
      'action.next': '下一个候选',
      'action.candidates': '候选 {index}/{count}',
      'action.confirm.title': '确认操作',
      'action.confirm.discard': '这条回复之后的对话将被移除。已接入的工作区会回到该轮的状态，工具可能再次执行。',
      'action.confirm.cancel': '取消',
      'action.confirm.proceed': '继续',
      'edit.title': '编辑消息',
      'edit.label': '消息内容',
      'edit.close': '关闭',
      'edit.save': '重新生成',
      'edit.cancel': '取消',
      'edit.discard': '这条消息之后的对话将被移除。已接入的工作区会回到本轮开始前，工具可能再次执行。',
      'edit.confirm': '确认重新生成',
      'edit.back': '返回编辑',
      'error.busy': BUSY,
      'error.stale': STALE,
      'error.generic': '操作失败，请重试。',
    }
    const en = {
      'action.edit': 'Edit message',
      'action.reroll': 'Regenerate',
      'action.previous': 'Previous candidate',
      'action.next': 'Next candidate',
      'action.candidates': 'Candidate {index}/{count}',
      'action.confirm.title': 'Confirm action',
      'action.confirm.discard': 'Later turns will be discarded. Connected workspaces return to that turn and tools may run again.',
      'action.confirm.cancel': 'Cancel',
      'action.confirm.proceed': 'Continue',
      'edit.title': 'Edit message',
      'edit.label': 'Message text',
      'edit.close': 'Close',
      'edit.save': 'Regenerate',
      'edit.cancel': 'Cancel',
      'edit.discard': 'Later messages will be discarded. Connected workspaces will return to the start of this turn. Tools may run again.',
      'edit.confirm': 'Confirm regenerate',
      'edit.back': 'Back to editing',
      'error.busy': 'A reply is being generated; try again when it finishes.',
      'error.stale': 'This reply is no longer the latest; refresh and try again.',
      'error.generic': 'The operation failed; try again.',
    }

    const INITIAL = {
      loaded: false,
      revision: 0,
      end: 0,
      index: 0,
      count: 0,
      assistantId: null,
      userId: null,
      human: null,
      busy: false,
      pending: false,
      error: null,
      errorFor: null,
    }

    function failure(error) {
      return error instanceof Error && error.message ? error.message : '操作失败，请重试。'
    }

    function position(value) {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
      return Object.freeze({
        assistantId: value.assistantId ?? null,
        userId: value.userId ?? null,
        index: Number.isSafeInteger(value.index) ? value.index : 0,
        count: Number.isSafeInteger(value.count) ? value.count : 0,
      })
    }

    class SwipeSession {
      constructor(ctx, sessionId) {
        this.ctx = ctx
        this.sessionId = sessionId
        this.state = INITIAL
        this.listeners = new Set()
        this.ticket = 0
        this.inflight = null
        this.session = undefined
        this.unsubscribe = null
        this.running = false
        this.busyTimer = null
        this.busyTries = 0
        this.bindTimer = null
        this.syncedRevision = 0
        this.getSnapshot = () => this.state
        this.subscribe = (listener) => {
          this.listeners.add(listener)
          if (this.listeners.size === 1) this.start()
          let active = true
          return () => {
            if (!active) return
            active = false
            this.listeners.delete(listener)
            if (this.listeners.size === 0) this.stop()
          }
        }
      }

      start() {
        if (this.unsubscribe !== null) return
        const session = this.ctx.sessions.binding(this.sessionId)?.session
        if (session === undefined) {
          this.scheduleBind()
          return
        }
        this.bindTimer = null
        this.session = session
        this.running = session.getSnapshot().running
        this.unsubscribe = session.subscribe(() => {
          const running = session.getSnapshot().running
          if (running === this.running) return
          this.running = running
          if (running) {
            this.clearBusy()
            this.publish({ busy: true })
          } else void this.refresh()
        })
        void this.refresh()
      }

      scheduleBind() {
        if (this.bindTimer !== null) return
        this.bindTimer = setTimeout(() => {
          this.bindTimer = null
          if (this.listeners.size > 0) this.start()
        }, 250)
      }

      rebind() {
        if (this.listeners.size === 0) return
        this.stop()
        this.start()
      }

      stop() {
        this.clearBusy()
        if (this.bindTimer !== null) clearTimeout(this.bindTimer)
        this.bindTimer = null
        const unsubscribe = this.unsubscribe
        this.unsubscribe = null
        this.session = undefined
        if (unsubscribe !== null) unsubscribe()
      }

      clearBusy() {
        if (this.busyTimer !== null) clearTimeout(this.busyTimer)
        this.busyTimer = null
        this.busyTries = 0
      }

      scheduleBusy() {
        if (this.busyTimer !== null) {
          clearTimeout(this.busyTimer)
          this.busyTimer = null
        }
        if (this.state.busy !== true) {
          this.busyTries = 0
          return
        }
        const session = this.session
        if (this.state.pending || session === undefined) return
        if (session.getSnapshot().running) {
          this.busyTries = 0
          return
        }
        // The agent turns idle before the durable turn is fully recorded. Poll
        // briefly so controls do not stay disabled after the last append.
        const delay = this.busyTries < 10 ? 300 : 2000
        this.busyTries += 1
        this.busyTimer = setTimeout(() => {
          this.busyTimer = null
          void this.refresh()
        }, delay)
      }

      publish(patch) {
        this.state = Object.freeze({ ...this.state, ...patch })
        for (const listener of this.listeners) listener()
      }

      async call(request) {
        const result = await this.ctx.connection.rpc.call('/api', 'swipe/swipe', { args: { request } })
        if (result?.ok !== true) throw new Error(result?.error?.message || '操作失败，请重试。')
        return result.value
      }

      applyStatus(value) {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          throw new Error('会话状态无效。')
        }
        this.publish({
          loaded: true,
          revision: Number.isSafeInteger(value.revision) ? value.revision : 0,
          end: value.end,
          index: Number.isSafeInteger(value.index) ? value.index : 0,
          count: Number.isSafeInteger(value.count) ? value.count : 0,
          assistantId: value.assistantId ?? null,
          userId: value.userId ?? null,
          human: position(value.human),
          busy: value.busy === true,
        })
      }

      async refresh(force = false) {
        if (this.inflight !== null) return this.inflight
        if (this.state.pending && !force) return false
        const ticket = ++this.ticket
        const task = (async () => {
          try {
            const value = await this.call({ sessionId: this.sessionId, action: 'status' })
            if (ticket !== this.ticket) return
            const previous = this.state.revision
            const loaded = this.state.loaded
            this.applyStatus(value)
            if (loaded && value.revision !== previous && value.revision !== this.syncedRevision) {
              this.syncedRevision = value.revision
              try {
                await this.resync()
              } catch (error) {
                this.publish({ error: failure(error) })
              }
            }
            this.scheduleBusy()
          } catch (error) {
            if (ticket === this.ticket) this.publish({ error: failure(error) })
          }
        })()
        this.inflight = task
        try {
          await task
        } finally {
          if (this.inflight === task) this.inflight = null
        }
      }

      resync() {
        return this.ctx.sessionRevision.resync(this.sessionId)
      }

      async mutate(action, detail) {
        if (this.state.pending) return false
        const ticket = ++this.ticket
        this.publish({ pending: true, error: null, errorFor: null })
        try {
          if (this.inflight !== null) await this.inflight
          if (ticket !== this.ticket) return false
          if (this.state.busy) throw new Error(BUSY)
          if (action !== 'edit' && detail.messageId !== this.state.assistantId
            && detail.messageId !== this.state.human?.assistantId) throw new Error(STALE)
          const request = {
            sessionId: this.sessionId,
            action,
            messageId: detail.messageId,
            revision: action === 'edit' ? detail.revision : this.state.revision,
            end: action === 'edit' ? detail.end : detail.end ?? this.state.end,
          }
          if (action === 'edit') request.text = detail.text
          if (action === 'select') request.index = detail.index
          const selected = await this.call(request)
          if (ticket !== this.ticket) return false
          if (Number.isSafeInteger(selected?.revision)) this.syncedRevision = selected.revision

          let resyncError = null
          try {
            await this.resync()
          } catch (error) {
            resyncError = error
          }
          await this.refresh(true)
          if (resyncError !== null) throw new Error(`操作已完成，但界面刷新失败：${failure(resyncError)}`)
          return true
        } catch (error) {
          if (ticket === this.ticket) {
            this.publish({ error: failure(error), errorFor: detail.messageId ?? null })
          }
          return false
        } finally {
          this.publish({ pending: false })
          this.scheduleBusy()
        }
      }
    }

    function userNode(ctx, sessionId, messageId) {
      try {
        const binding = ctx.sessions.binding(sessionId)
        if (binding === undefined) return undefined
        const snapshot = ctx.uiConversation.binding(binding).target('chat').getSnapshot()
        // A steering message renders under its own kind but is still the prompt
        // the session recorded, so match every content-bearing node by identity.
        return snapshot?.legacy?.nodes?.find(item => item.messageId === messageId && Array.isArray(item.content))
      } catch {
        return undefined
      }
    }

    function promptText(node) {
      if (node === undefined) return ''
      return node.content
        .filter(block => block?.type === 'text' && typeof block.text === 'string')
        .map(block => block.text)
        .join('')
    }

    // Editing only ever rewrites a person's own prompt. Background prompts are
    // replayable turns but stay untouched, matching the API's rejection.
    function humanPrompt(node) {
      if (node === undefined) return false
      const kind = node.source?.kind
      return kind === undefined || kind === 'user' || kind === 'retry'
    }

    function IconButton({ label, disabled, onClick, children }) {
      return h(Tooltip, { label }, h('button', {
        type: 'button',
        className: 'dsh-swipe-action',
        'aria-label': label,
        disabled,
        onClick,
      }, children))
    }

    function ErrorLine({ state, messageId }) {
      if (state.error === null || state.errorFor !== messageId) return null
      return h('span', { className: 'dsh-swipe-failure', role: 'status' }, state.error)
    }

    function UserActions({ messageId, t, useSwipe, controller, promptOf, humanOf }) {
      const state = useSwipe(snapshot => snapshot)
      const [draft, setDraft] = useState(null)
      const [confirm, setConfirm] = useState(false)
      if (!humanOf(messageId)) return null
      const busy = !state.loaded || state.pending || state.busy
      const close = () => {
        if (!state.pending) setDraft(null)
      }
      const start = () => {
        setDraft({ messageId, revision: state.revision, end: state.end, text: promptOf(messageId) })
        setConfirm(false)
      }
      const save = async () => {
        if (busy || !draft.text.trim()) return
        if (!confirm) setConfirm(true)
        else if (await controller.mutate('edit', draft)) setDraft(null)
      }

      const panel = draft && h(Modal, {
        key: 'edit-panel', open: true, onClose: close, closeLabel: t('edit.close'),
        title: t('edit.title'), tone: confirm ? 'warning' : undefined,
        description: confirm ? t('edit.discard') : undefined,
        footer: [
          h(Button, {
            key: 'cancel', disabled: state.pending,
            onClick: confirm ? () => setConfirm(false) : close,
          }, confirm ? t('edit.back') : t('edit.cancel')),
          h(Button, {
            key: 'save', variant: 'primary', disabled: busy || !draft.text.trim(), onClick: save,
          }, confirm ? t('edit.confirm') : t('edit.save')),
        ],
      }, [
        h('textarea', {
          key: 'editor', className: 'dsh-swipe-editor', rows: 5, 'data-modal-autofocus': '',
          'aria-label': t('edit.label'), readOnly: state.pending, value: draft.text,
          onChange: event => {
            setDraft({ ...draft, text: event.currentTarget.value })
            setConfirm(false)
          },
        }),
        h(ErrorLine, { key: 'error', state, messageId }),
      ])

      return h('span', {
        className: 'dsh-swipe',
        'aria-busy': state.pending || state.busy || undefined,
        'data-action-ongoing': draft !== null || undefined,
      }, [
        h(IconButton, {
          key: 'edit', label: t('action.edit'), disabled: busy, onClick: start,
        }, h(IconEditOutlineRegular)),
        panel,
      ])
    }

    function AssistantActions({ messageId, t, useSwipe, controller }) {
      const state = useSwipe(snapshot => snapshot)
      const [confirm, setConfirm] = useState(null)

      useEffect(() => {
        void controller.refresh()
      }, [controller, messageId])

      if (!state.loaded) return null
      // Controls belong to the latest completed turn when it is shown, and
      // always to the latest human reply so a later background turn cannot
      // take them away from the reader.
      const latest = state.assistantId === messageId
      const early = !latest && state.human?.assistantId === messageId ? state.human : null
      if (!latest && early === null) return null
      const target = latest ? state : early
      const discards = early !== null
      const busy = state.pending || state.busy
      const previous = target.index > 0
      const next = target.index >= 0 && target.index + 1 < target.count
      const count = target.count > 0 ? `${target.index + 1}/${target.count}` : ''
      const run = (action, detail) => {
        if (discards) setConfirm({ action, detail, end: state.end })
        else void controller.mutate(action, detail)
      }

      return h('span', {
        className: 'dsh-swipe',
        'aria-busy': state.pending || state.busy || undefined,
        'data-action-ongoing': state.pending || undefined,
      }, [
        h(IconButton, {
          key: 'previous',
          label: t('action.previous'),
          disabled: busy || !previous,
          onClick: () => run('select', { messageId, index: target.index - 1 }),
        }, h(IconChevronLeftOutlineRegular)),
        h('span', {
          key: 'count',
          className: 'dsh-swipe-count',
          'aria-label': t('action.candidates', { index: target.index + 1, count: target.count }),
        }, count),
        h(IconButton, {
          key: 'next',
          label: t('action.next'),
          disabled: busy || !next,
          onClick: () => run('select', { messageId, index: target.index + 1 }),
        }, h(IconChevronRightOutlineRegular)),
        h(IconButton, {
          key: 'reroll',
          label: t('action.reroll'),
          disabled: busy,
          onClick: () => run('reroll', { messageId }),
        }, h(IconRefreshOutlineRegular)),
        h(ErrorLine, { key: 'error', state, messageId }),
        confirm && h(Modal, {
          key: 'confirm', open: true, onClose: () => setConfirm(null),
          closeLabel: t('action.confirm.cancel'), title: t('action.confirm.title'), tone: 'warning',
          description: t('action.confirm.discard'),
          footer: [
            h(Button, {
              key: 'cancel', disabled: state.pending, onClick: () => setConfirm(null),
            }, t('action.confirm.cancel')),
            h(Button, {
              key: 'go', variant: 'primary', disabled: state.pending,
              onClick: async () => {
                const pending = confirm
                setConfirm(null)
                await controller.mutate(pending.action, { ...pending.detail, end: pending.end })
              },
            }, t('action.confirm.proceed')),
          ],
        }),
      ])
    }

    return {
      name: 'dsh-swipe',
      inject: ['slots', 'sessions', 'uiConversation', 'connection', 'locale', 'sessionRevision'],

      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-swipe: locale')

        const sessions = new Map()
        const controllerFor = (sessionId) => {
          let controller = sessions.get(sessionId)
          if (controller === undefined) {
            controller = new SwipeSession(ctx, sessionId)
            sessions.set(sessionId, controller)
          }
          return controller
        }

        const refreshAll = () => {
          for (const controller of sessions.values()) {
            if (controller.listeners.size > 0) void controller.refresh()
          }
        }
        const onVisibility = () => {
          if (document.visibilityState === 'visible') refreshAll()
        }
        window.addEventListener('focus', refreshAll)
        document.addEventListener('visibilitychange', onVisibility)
        ctx.effect(() => () => {
          window.removeEventListener('focus', refreshAll)
          document.removeEventListener('visibilitychange', onVisibility)
          for (const controller of sessions.values()) controller.stop()
          sessions.clear()
        }, 'dsh-swipe: tab refresh and session controllers')
        ctx.on('connection/reset', () => {
          for (const controller of sessions.values()) controller.rebind()
          refreshAll()
        })

        ctx.slots.inject('conversation.chat.user-actions', () => ctx.slots.register({
          name: 'conversation.chat.user-actions',
          id: 'swipe-edit',
          order: 20,
          locale: NS,
          inject: (sessionId) => {
            const controller = controllerFor(sessionId)
            return {
              hooks: { swipe: controller },
              controller,
              promptOf: (messageId) => promptText(userNode(ctx, sessionId, messageId)),
              humanOf: (messageId) => humanPrompt(userNode(ctx, sessionId, messageId)),
            }
          },
        }, UserActions))

        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'swipe-candidates',
          order: 20,
          locale: NS,
          inject: (sessionId) => {
            const controller = controllerFor(sessionId)
            return { hooks: { swipe: controller }, controller }
          },
        }, AssistantActions))
      },
    }
  },
})

function styleText() {
  return `
.dsh-swipe {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
}
.dsh-swipe-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: calc(28px + var(--dsh-content-font-delta, 0px));
  height: calc(28px + var(--dsh-content-font-delta, 0px));
  padding: 6px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-tertiary);
  cursor: pointer;
}
.dsh-swipe-action svg {
  flex: none;
  width: calc(16px + var(--dsh-content-font-delta, 0px));
  height: calc(16px + var(--dsh-content-font-delta, 0px));
}
@media (hover: hover) {
  .dsh-swipe-action:hover:not(:disabled) {
    background: var(--dsw-alias-interactive-bg-hover);
    color: var(--dsw-alias-label-secondary);
  }
}
.dsh-swipe-action:disabled {
  cursor: default;
  opacity: 0.4;
}
.dsh-swipe-action:focus-visible {
  outline: 2px solid var(--dsw-alias-state-business-primary);
  outline-offset: 1px;
}
.dsh-swipe-count {
  min-width: 2.4em;
  padding: 0 2px;
  color: var(--dsw-alias-label-tertiary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  line-height: 18px;
  text-align: center;
  user-select: none;
}
.dsh-swipe-editor {
  display: block;
  width: 100%;
  min-height: 100px;
  max-height: 45vh;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-l4);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font: inherit;
  line-height: 1.5;
  resize: vertical;
}
.dsh-swipe-editor:focus {
  outline: none;
  border-color: var(--dsw-alias-state-business-primary);
}
.dsh-swipe-failure {
  max-width: 240px;
  padding-left: 4px;
  color: var(--dsw-alias-label-error);
  font-size: 12px;
  line-height: 18px;
}
`
}
