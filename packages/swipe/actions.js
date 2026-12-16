import { createUserMessage } from '@deepseek-ai/dsh-llm'

function updatedContent(content, text) {
  const replacement = { type: 'text', text }
  const parts = content.filter(part => part.type !== 'text')
  const first = content.findIndex(part => part.type === 'text')
  parts.splice(first < 0 ? parts.length : first, 0, replacement)
  return parts
}

async function replay(session, prompts, edit) {
  const start = prompts[0].seq
  const events = await session.readEvents(start, prompts.at(-1).seq + 1)
  const messages = []
  for (const prompt of prompts) {
    const event = events[prompt.seq - start]
    if (event?.type !== 'user/message' || event.data.id !== prompt.id) throw new Error('原消息已改变，请刷新。')
    const { content, source } = event.data
    const editing = edit?.messageId === prompt.id
    // Durable attachment references survive replay. A transport receipt belongs
    // only to its original submission and must not deduplicate this prompt.
    const { rpcId, ...origin } = source
    messages.push(createUserMessage({
      content: editing ? updatedContent(content, edit.text) : content,
      source: editing ? { ...origin, kind: 'user' } : origin,
    }))
    if (editing) break
  }
  return messages
}

export async function swipe(ctx, request) {
  const { action, sessionId, messageId, revision, index, text } = request
  if (typeof sessionId !== 'string' || !sessionId || !['status', 'edit', 'reroll', 'select'].includes(action)) {
    throw new Error('无效的会话请求。')
  }
  if (action !== 'status' && (typeof messageId !== 'string' || !messageId || !Number.isSafeInteger(revision))) {
    throw new Error('请选择要修改的消息。')
  }
  if (action === 'edit' && (typeof text !== 'string' || !text.trim())) throw new Error('消息不能为空。')
  const result = await ctx.sessionController.resolveAgent(sessionId)
  if (result.error) throw result.error
  const { agent } = result
  const revisions = ctx.sessionRevision
  const view = await revisions.inspect(agent, action === 'edit' ? messageId : undefined)
  const { turn, candidates } = view
  if (action === 'status') {
    return {
      revision: view.revision, end: view.end, busy: view.busy,
      userId: turn?.prompts[0]?.id ?? null, assistantId: turn?.reply ?? null,
      index: candidates.findIndex(item => item.id === turn.id), count: candidates.length,
    }
  }
  if (view.busy) throw new Error('请等本轮回复结束再操作。')
  if (revision !== view.revision || !turn?.prompts.length || (action !== 'edit' && messageId !== turn.reply)) {
    throw new Error('这条消息已不在当前位置，请刷新后重试。')
  }
  if (action === 'edit' && request.end !== view.end) {
    throw new Error('编辑期间会话已更新，请重新打开这条消息。')
  }
  if (action === 'select') {
    const candidate = Number.isSafeInteger(index) && candidates[index]
    if (!candidate) throw new Error('找不到这条候选回复。')
    if (candidate.id === turn.id) return { revision }
    const selected = await revisions.restore(agent, view, { turnId: candidate.id, side: 'after' })
    return { revision: selected.revision }
  }
  const messages = await replay(agent.session, turn.prompts, action === 'edit' ? request : undefined)
  const selected = await revisions.restore(agent, view, {
    turnId: turn.id, side: 'before', messages, family: action === 'reroll' ? turn.family : undefined,
  })
  return { revision: selected.revision }
}
