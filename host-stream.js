import { parsePreview } from './host-preview.js'

// One disposable preview per attached document. Capturing a second call is
// unnecessary: the final tool pipeline remains authoritative for every call.
export function assistantPreview(documentToken, publish, stops) {
  let attempt,
    timer,
    microFlush = false,
    expiry,
    visible,
    lastRevision = -1,
    owner
  const issued = new Map()

  function blocked(id, turn) {
    return stops.ids.has(id) || (turn > 0 && turn <= stops.through)
  }
  function stop(id, turn) {
    if (id) {
      if (stops.ids.size >= 256) stops.ids.delete(stops.ids.values().next().value)
      stops.ids.add(id)
    }
    if (Number.isInteger(turn) && turn > 0) stops.through = Math.max(stops.through, turn)
    if (attempt && blocked(attempt.id, attempt.turn)) clear()
  }
  function clear(handoff = false) {
    clearTimeout(timer)
    clearTimeout(expiry)
    timer = expiry = attempt = undefined
    microFlush = false
    if (visible) publish(null, undefined, handoff)
    visible = undefined
  }
  function cancel(id, onStop) {
    if (!issued.has(id)) return false
    const turn = issued.get(id)
    stop(id, turn)
    onStop?.(turn)
    return true
  }
  function flush() {
    clearTimeout(timer)
    timer = undefined
    microFlush = false
    if (!attempt || !attempt.id) return
    const { id, turn, text } = attempt
    const p = parsePreview(text)
    if (p?.documentToken !== undefined && p.documentToken !== documentToken) return clear()
    const complete = p?.documentToken === documentToken && typeof p.source === 'string'
    const snapshot = complete
      ? {
          id,
          targetRef: p.targetRef,
          type: p.type ?? 'text',
          operation: p.operation,
          placement: p.placement,
          source: p.source,
        }
      : { id }
    if (
      visible &&
      visible.source === snapshot.source &&
      visible.type === snapshot.type &&
      visible.targetRef === snapshot.targetRef &&
      visible.operation === snapshot.operation &&
      visible.placement === snapshot.placement
    )
      return
    visible = snapshot
    if (issued.size >= 256 && !issued.has(id)) issued.delete(issued.keys().next().value)
    issued.set(id, turn)
    publish(snapshot, turn)
  }
  function scheduleFirstSource() {
    if (microFlush) return
    microFlush = true
    queueMicrotask(() => {
      if (microFlush) flush()
    })
  }
  function accept(agent, frame) {
    if (frame.type === 'start') {
      if (owner === agent && Number.isInteger(frame.revision) && frame.revision <= lastRevision)
        return
      clear()
      owner = agent
      lastRevision = frame.revision ?? -1
      if (blocked(undefined, frame.turn)) return
      attempt = { key: frame.attemptId, turn: frame.turn, next: 0, text: '' }
      return
    }
    if (!attempt || owner !== agent || attempt.key !== frame.attemptId) return
    if (frame.type === 'end') {
      const ready =
        attempt.closed &&
        frame.index === attempt.next &&
        frame.outcome?.kind === 'committed' &&
        (!Number.isInteger(frame.revision) || frame.revision > lastRevision)
      if (ready) flush()
      return clear(!!ready)
    }
    if (
      frame.type !== 'chunk' ||
      frame.index !== attempt.next++ ||
      (Number.isInteger(frame.revision) && frame.revision <= lastRevision)
    )
      return clear()
    lastRevision = frame.revision ?? lastRevision
    const c = frame.chunk
    if (c.type === 'block-start' && !attempt.id) {
      const block = c.block ?? c
      const tool =
        block.kind === 'tool-call' ||
        block.type === 'tool-call' ||
        c.blockType === 'tool-call' ||
        block.name === 'cowrite_write_content'
      if (
        tool &&
        block.name === 'cowrite_write_content' &&
        block.id &&
        !blocked(block.id, attempt.turn)
      ) {
        attempt.id = block.id
        attempt.index = c.index
        if (typeof block.arguments === 'string' && block.arguments.length <= 131072) {
          attempt.text = block.arguments
        }
      }
      return
    }
    if (c.type === 'block-end' && attempt.id && c.index === attempt.index) {
      if (
        c.block?.id !== attempt.id ||
        c.block.name !== 'cowrite_write_content' ||
        c.block.arguments !== attempt.text
      )
        return clear()
      try {
        JSON.parse(attempt.text)
      } catch {
        return clear()
      }
      attempt.closed = true
      flush()
      return
    }
    if (c.type !== 'tool-call-delta') return
    if (!attempt.id) {
      if (c.name !== 'cowrite_write_content' || !c.id || blocked(c.id, attempt.turn)) return
      attempt.id = c.id
      attempt.index = c.index
    }
    if (c.index !== attempt.index) return
    if (
      attempt.closed ||
      (c.id && attempt.id !== c.id) ||
      (c.name && c.name !== 'cowrite_write_content') ||
      typeof c.argumentsDelta !== 'string' ||
      attempt.text.length + c.argumentsDelta.length > 131072
    )
      return clear()
    attempt.text += c.argumentsDelta
    clearTimeout(expiry)
    expiry = setTimeout(clear, 15000)
    expiry.unref()
    if (!visible) flush()
    else if (!visible.source) {
      const p = parsePreview(attempt.text)
      if (p?.documentToken !== undefined && p.documentToken !== documentToken) return clear()
      if (
        p?.documentToken === documentToken &&
        typeof p.source === 'string' &&
        p.source.length > 0
      )
        scheduleFirstSource()
      else if (!timer) {
        timer = setTimeout(flush, 20)
        timer.unref()
      }
    } else if (!timer) {
      timer = setTimeout(flush, 20)
      timer.unref()
    }
  }
  return { accept, clear, cancel, blocked, stop }
}
