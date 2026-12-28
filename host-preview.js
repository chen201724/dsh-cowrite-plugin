// Preview only. The real tool still requires DSH approval and complete SDK validation.
const keys = [
  'documentToken',
  'targetRef',
  'operation',
  'placement',
  'type',
  'operationId',
  'note',
  'payload',
]
const payloadKeys = ['source', 'images', 'type', 'placement', 'targetRef', 'operation']
const choices = {
  operation: ['insert', 'replace'],
  placement: ['before', 'after'],
  type: ['text', 'table', 'code', 'calendar', 'diagram', 'image', 'markdown'],
}

export function parsePreview(text) {
  if (typeof text !== 'string' || text.length > 128 * 1024) return
  const result = {}
  const topSeen = new Set()
  const pending = Symbol()
  const invalid = Symbol()
  let i = 0
  function peek() {
    while (/[ \t\n\r]/.test(text[i] ?? '')) i++
    if (i === text.length) throw pending
    return text[i]
  }
  function expect(ch) {
    if (peek() !== ch) throw invalid
    i++
  }

  // Scan only to find the last complete escape. JSON.parse decodes the string itself.
  function string(key) {
    expect('"')
    const start = i - 1
    while (i < text.length && text[i] !== '"') {
      if (text[i] === '\\') {
        if (i + 1 === text.length) break
        if (text[i + 1] === 'u') {
          const hex = text.slice(i + 2, i + 6)
          if (/[^0-9a-f]/i.test(hex)) throw invalid
          if (hex.length < 4) break
          i += 6
        } else i += 2
      } else i++
    }
    const closed = text[i] === '"'
    let value = JSON.parse(text.slice(start, i) + '"')
    if (!closed && /[\uD800-\uDBFF]$/.test(value)) value = value.slice(0, -1)
    if (/[\0\uD800-\uDFFF]/u.test(value)) throw invalid
    if (key === 'source') result.source = value
    else if (key === 'image') {
      if (value.length > 1024 || /[\x00-\x1f]/.test(value)) throw invalid
    } else if (value.length > 256 || /[\x00-\x1f]/.test(value)) throw invalid
    if (!closed) throw pending
    i++
    return value
  }

  function stringArray() {
    expect('[')
    if (peek() === ']') {
      i++
      return
    }
    let count = 0
    while (true) {
      if (++count > 16) throw invalid
      const value = string('image')
      if (!value.trim()) throw invalid
      const next = peek()
      if (next === ']') {
        i++
        return
      }
      expect(',')
    }
  }

  function assignMeta(key, value, fromPayload) {
    if (!value.trim()) throw invalid
    if (choices[key] && !choices[key].includes(value)) throw invalid
    if (key === 'operationId' || key === 'note') return
    if (fromPayload) {
      if (Object.hasOwn(result, key)) {
        if (key === 'type' && result.type === 'markdown' && value === 'text') return
        if (result[key] !== value) throw invalid
        return
      }
      result[key] = value
    } else {
      if (Object.hasOwn(result, key) && !topSeen.has(key)) {
        if (
          !(key === 'type' && value === 'markdown' && result.type === 'text') &&
          result[key] !== value
        )
          throw invalid
      }
      result[key] = value
      topSeen.add(key)
    }
    if (result.operation === 'replace' && result.placement) throw invalid
  }

  // The only supported nesting is payload (source, optional images array and guided tolerances).
  function object(payload) {
    expect('{')
    const seen = new Set()
    while (true) {
      const key = string()
      if (seen.has(key) || (payload ? !payloadKeys.includes(key) : !keys.includes(key)))
        throw invalid
      seen.add(key)
      expect(':')
      if (!payload && key === 'payload') object(true)
      else if (payload && key === 'images') stringArray()
      else {
        const value = string(key)
        if (key !== 'source') assignMeta(key, value, payload)
      }
      if (peek() === '}') {
        i++
        return
      }
      expect(',')
    }
  }

  try {
    object(false)
    if (/[^ \t\n\r]/.test(text.slice(i))) return
  } catch (reason) {
    if (reason !== pending) return
  }
  if (Object.keys(result).length) return result
}
