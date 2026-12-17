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

function summary(turn, candidates) {
  if (!turn) return { kind: null, userId: null, assistantId: null, index: -1, count: 0 }
  return {
    kind: turn.prompts[0]?.kind ?? null,
    userId: turn.prompts[0]?.id ?? null,
    assistantId: turn.reply ?? null,
    index: candidates.findIndex(item => item.id === turn.id),
    count: candidates.length,
  }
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
  if (action === 'status') {
    return {
      revision: view.revision, end: view.end, busy: view.busy,
      ...summary(view.turn, view.candidates),
      human: view.human ? summary(view.human, view.humanCandidates) : null,
    }
  }
  if (view.busy) throw new Error('请等本轮回复结束再操作。')
  if (revision !== view.revision) throw new Error('这条消息已不在当前位置，请刷新后重试。')
  if (action === 'edit') {
    const turn = view.promptTurn
    const prompt = turn?.prompts.find(item => item.id === messageId)
    if (!prompt) throw new Error('这条消息已不在当前位置，请刷新后重试。')
    // Registered background prompts are replayed, never rewritten by the user.
    if (prompt.human === false) throw new Error('只能编辑自己发送的消息。')
    if (request.end !== view.end) throw new Error('编辑期间会话已更新，请重新打开这条消息。')
    const messages = await replay(agent.session, turn.prompts, request)
    const selected = await revisions.restore(agent, view, { turnId: turn.id, side: 'before', messages })
    return { revision: selected.revision }
  }
  const latest = messageId === view.turn?.reply
  const target = latest ? view.turn : view.human?.reply === messageId ? view.human : undefined
  // Turns whose prompts came from an unknown source have nothing to replay.
  if (!target?.prompts.length) throw new Error('这条消息已不在当前位置，请刷新后重试。')
  const candidates = latest ? view.candidates : view.humanCandidates
  // Acting on an earlier reply discards the turns after it. The client confirms
  // first; the expected end makes that cut exact instead of silent.
  if (!latest && request.end !== view.end) throw new Error('后续对话已更新，请刷新后重试。')
  if (action === 'select') {
    const candidate = Number.isSafeInteger(index) && candidates[index]
    if (!candidate) throw new Error('找不到这条候选回复。')
    if (candidate.id === target.id) return { revision }
    const selected = await revisions.restore(agent, view, { turnId: candidate.id, side: 'after' })
    return { revision: selected.revision }
  }
  const messages = await replay(agent.session, target.prompts)
  const selected = await revisions.restore(agent, view, {
    turnId: target.id, side: 'before', messages, family: target.family,
  })
  return { revision: selected.revision }
}
