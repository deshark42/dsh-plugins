import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import * as MockModel from '@deepseek-ai/dsh-llm-mock'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SqliteSessionSearch from '@deepseek-ai/dsh-session-search-sqlite'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import RevisableAgents from '../packages/session-revision/index.js'
import RevisionStore from '../packages/session-revision/persistence/index.js'

async function runtime(t) {
  const root = await mkdtemp(join(tmpdir(), 'revision-agent-'))
  const ctx = new Context()
  t.after(async () => {
    try { await ctx.fiber.dispose() } finally { await rm(root, { recursive: true, force: true }) }
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(MockModel, { reply: 'confirmed' })
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(RevisionStore, { root })
  await ctx.plugin(RevisableAgents)
  await ctx.plugin(AgentLoop, {})
  return ctx
}

const agentOptions = { provider: 'mock', model: 'mock' }
const prompt = text => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

async function exchange(ctx) {
  const { agent } = await ctx.agents.create({ sessionId: 'main', agentOptions })
  agent.followup(prompt('copper'))
  await agent.whenIdle()
  const view = await ctx.sessionRevision.inspect(agent)
  assert.ok(view.turn.reply)
  const edit = { turnId: view.turn.id, side: 'before', messages: [prompt('silver')] }
  return { agent, view, edit }
}

test('forking a live session without agent options preserves the cut and adds one seed marker', async t => {
  const ctx = await runtime(t)
  const { agent } = await ctx.agents.create()
  agent.session.append('turn/start', { turn: 1 })
  agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const data = await agent.session.readonlyView().fork('child', { at: 1 })
  const child = await ctx.agents.createFromData(data)
  await child.dispose()
  const reader = await ctx.sessionPersistence.open('child', 'read')
  try {
    const { events } = await reader.read()
    assert.deepEqual(events.slice(0, 2), await agent.session.readEvents(0))
    assert.deepEqual(events.slice(2).map(event => [event.type, event.data.inherited]), [['session/end-seed', true]])
  } finally {
    await reader.close()
  }
})

test('search follows same-ID edits and switching back to a previously indexed reply', async t => {
  const ctx = await runtime(t)
  await ctx.plugin(SqliteSessionSearch, { indexPath: ':memory:', warmup: false })
  const { agent, view, edit } = await exchange(ctx)
  async function hits(query) {
    const result = await ctx.sessionSearch.searchSession({ sessionId: agent.id, query, fields: ['prompt'] })
    return result.items.map(item => item.snippet)
  }
  assert.deepEqual(await hits('copper'), ['copper'])
  await ctx.sessionRevision.restore(agent, view, edit)
  const edited = ctx.agents.get(agent.id)
  await edited.whenIdle()
  assert.deepEqual(await hits('copper'), [])
  assert.deepEqual(await hits('silver'), ['silver'])
  await ctx.sessionRevision.restore(edited, await ctx.sessionRevision.inspect(edited), { turnId: view.turn.id, side: 'after' })
  assert.deepEqual(await hits('silver'), [])
  assert.deepEqual(await hits('copper'), ['copper'])
})

for (const failure of ['agent/created', 'session/flush']) {
  test(`a failed ${failure} leaves the edit recoverable exactly once`, async t => {
    const ctx = await runtime(t)
    const { agent, view, edit } = await exchange(ctx)
    const stop = ctx.on(failure, () => { throw new Error('interrupted restart') })
    await assert.rejects(ctx.sessionRevision.restore(agent, view, edit), /interrupted restart/)
    stop()
    assert.equal(ctx.agents.get(agent.id), undefined)
    for (let attempt = 0; attempt < 2; attempt++) {
      const handle = await ctx.agents.resume({ resumeSessionId: agent.id, agentOptions })
      await handle.agent.whenIdle()
      const events = await handle.agent.session.readEvents(0)
      assert.deepEqual(events.filter(event => event.type === 'user/message').map(event => event.data.id), [edit.messages[0].id])
      assert.equal(events.filter(event => event.type === 'assistant/message').length, 1)
      await handle.dispose()
    }
  })
}
