// Validate before posting a full document and again at the trusted Host boundary.
// Both realms use JS string offsets. A cursor can never divide a CRLF or code point.
export class DiscussionInputError extends Error {}
export function insertionContext(source, context) {
  const raw = context?.source
  const offset = context?.offset
  if (
    source !== '' ||
    typeof raw !== 'string' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > raw.length ||
    (raw[offset - 1] === '\r' && raw[offset] === '\n') ||
    (raw.charCodeAt(offset - 1) >= 0xd800 &&
      raw.charCodeAt(offset - 1) <= 0xdbff &&
      raw.charCodeAt(offset) >= 0xdc00 &&
      raw.charCodeAt(offset) <= 0xdfff)
  )
    throw new DiscussionInputError('这个位置写不进去，把光标放到别处再试。')
  if (raw.length > 262144)
    throw new DiscussionInputError('稿子太长，AI 一次读不完。选中一段来改可以。')
  return { source: raw, offset }
}

// Some desktop transports buffer entire responses and ignore fetch aborts.
// Race locally as well, and never retry a potentially billable start request.
export function discussionClient(post) {
  let key
  const active = new Map()
  function reset(nextKey) {
    for (const controller of active.values()) controller.abort(new Error('和 DSH 的连接断了。'))
    key = nextKey
  }
  async function discuss(
    { threadId, type, source, context, history, suggestion, ask, ideas },
    { signal, onUpdate } = {},
  ) {
    if (signal?.aborted) throw new DOMException('已停下', 'AbortError')
    if (!key) throw new Error('AI 现在用不了。到插件管理里把写文档重新启用一次。')
    if (active.has(threadId)) throw new Error('上一句还没答完。')
    const input = { type, source, history, suggestion, ask, ideas }
    if (Array.isArray(history))
      input.history = history.map((turn) => ({
        ask: turn?.ask,
        reply: turn?.reply,
        draft: turn?.draft,
      }))
    if (type === 'insert') input.context = insertionContext(source, context)
    const controller = new AbortController()
    active.set(threadId, controller)
    const fields = { threadId, id: crypto.randomUUID(), discussionKey: key }
    const cancel = () => controller.abort(new DOMException('已停下', 'AbortError'))
    signal?.addEventListener('abort', cancel, { once: true })
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      })
    })
    let timer,
      pause,
      done = false
    let previous
    try {
      let start = true
      for (;;) {
        controller.signal.throwIfAborted()
        timer = setTimeout(() => controller.abort(new Error('等了太久，DSH 没有回应。')), 10000)
        const request = start
          ? post('discuss', { ...fields, input })
          : post('discussPoll', fields)
        const response = await Promise.race([
          request.catch((error) => {
            if (type === 'insert' && / 413$/.test(error?.message))
              throw new Error('稿子太长，AI 一次读不完。选中一段来改可以。')
            throw new Error('和 DSH 的连接断了。')
          }),
          aborted,
        ])
        clearTimeout(timer)
        controller.signal.throwIfAborted()
        if (response.error) throw new Error(response.error)
        if (response.result) {
          done = true
          return response.result
        }
        const { update } = response
        if (update && (update.reply !== previous?.reply || update.draft !== previous?.draft)) {
          previous = update
          onUpdate?.(update)
        }
        start = false
        await Promise.race([
          new Promise((resolve) => {
            pause = setTimeout(resolve, 50)
          }),
          aborted,
        ])
      }
    } finally {
      signal?.removeEventListener('abort', cancel)
      clearTimeout(timer)
      clearTimeout(pause)
      active.delete(threadId)
      if (!done) void post('discussCancel', fields).catch(() => {})
    }
  }
  return { discuss, reset }
}
