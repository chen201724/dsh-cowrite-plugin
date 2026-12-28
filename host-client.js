import { discussionClient } from './host-discussion-client.js'
import { noImageImport, toolProtocol } from './host-protocol.js'
// Use the same authenticated transport as the DSH client. Relative paths also
// work when the Web application is served beneath a URL prefix.
export function connect({
  sessionId,
  call,
  stop,
  onError,
  onUpdateRequired,
  onPreview,
  onConnection,
  afterClose,
  parked = false,
  background,
  onWriting,
  onImages,
  onTurn,
}) {
  if (!sessionId) throw new Error('请先选择会话')
  const documentToken = crypto.randomUUID()
  const controller = new AbortController()
  const { signal } = controller
  const send = globalThis.__DSH_TRANSPORT__?.fetch ?? globalThis.fetch.bind(globalThis)
  let legacyTools = false
  let imageImport = false
  const updateNotice =
    '写文档刚更新过，还没在 DSH 里生效。到插件管理里把它重新启用一次，就能让 AI 写和改了。'
  let active,
    preview,
    clearTimer,
    stoppedThrough = -1
  const stopped = new Set()
  let ready,
    opened = false
  const initialized = new Promise((resolve) => {
    ready = resolve
  })
  function blocked({ callId, turn, name }) {
    if (name && !['write_content', 'delete_content', 'undo_last_edit'].includes(name))
      return false
    return stopped.has(callId) || (turn > 0 && turn <= stoppedThrough)
  }
  function clear() {
    clearTimeout(clearTimer)
    if (!preview) return
    preview = undefined
    onPreview?.(null)
  }
  async function post(kind, fields = {}, cancel) {
    // A lost handshake must not strand the composer or block a requested stop.
    const timeout =
      kind === 'poll' ? 14000 : kind.endsWith('Writing') || kind === 'stopImages' ? 8000 : 0
    const control = cancel ? AbortSignal.any([signal, cancel]) : signal
    const response = await send('api/cowrite', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        kind,
        sessionId,
        documentToken,
        ...(kind === 'poll' ? { toolProtocol, imageImport: true } : {}),
        ...fields,
      }),
      ...(kind === 'close'
        ? { keepalive: true }
        : {
            signal: timeout
              ? AbortSignal.any([control, AbortSignal.timeout(timeout)])
              : control,
          }),
    })
    if (response.status === 410 && kind === 'result') return
    if (kind === 'readImages' && [409, 410].includes(response.status))
      throw Error(
        'IMAGE_REQUEST_EXPIRED: 本次取图请求失效（' +
          response.status +
          '），没有插图。停止本轮插图，不要重复调用。请用户保存后重开文档，核对连接再继续。',
      )
    if (kind === 'startWriting' && response.status === 410) throw Error(updateNotice)
    if (!response.ok)
      throw new Error(
        response.status === 409
          ? '这篇稿子在另一个窗口里也开着，AI 只能写那一边的。'
          : '和 DSH 的连接断了，正在重新连。',
      )
    return response.json()
  }
  async function run(message) {
    const { id, name, args } = message
    active = message
    let receipt
    try {
      if (message.turn !== undefined && blocked(message)) {
        clear()
        throw new Error('STOPPED: 用户已停止本轮写入。请勿重试修改，等待用户下一轮指令。')
      }
      if (name === 'write_content' && args.payload?.images !== undefined && !imageImport) {
        clear()
        throw Error(noImageImport)
      }
      const readImages = async (cancel, repeated) => {
        const response = await post(
          'readImages',
          { id, ...(repeated?.length ? { repeated } : {}) },
          cancel,
        )
        if (response.error) throw Error(response.error)
        return response.images
      }
      const result = await call(
        name,
        args,
        message.callId,
        readImages,
        message.illustrating === true ? message.turn : undefined,
        message.turn,
        message.note,
      )
      // A new panel can still enforce narrow selection and image checks for
      // a legacy host. Its schema lacks type=markdown and scope=table.
      if (legacyTools && name === 'get_document_info') {
        const hint = result.emptyRef
          ? '空稿用 emptyRef 作 targetRef，type=text、operation=replace 一次写完整 Markdown。'
          : '只改选区须有 selectionRef。'
        receipt = {
          result: { ...result, imageImport: false, toolNotice: updateNotice + '。' + hint },
        }
      } else if (name === 'get_document_info')
        receipt = {
          result: { ...result, imageImport: imageImport && result.canWrite === true },
        }
      else receipt = { result }
    } catch (error) {
      receipt = {
        error:
          error.code && !error.message?.startsWith(error.code + ':')
            ? [error.code, error.message].filter(Boolean).join(': ')
            : error.message || 'TOOL_FAILED',
      }
    } finally {
      if (name === 'write_content') clear()
    }
    if (active === message) active = undefined
    if (!signal.aborted) await post('result', { id, ...receipt })
  }
  function report(e) {
    if (!signal.aborted) onError?.(e)
  }
  const discussions = discussionClient(post)
  let connected,
    key,
    types = ['text']
  function connection(state) {
    if (!state) discussions.reset(key)
    if (state !== connected) {
      connected = state
      onConnection?.(state, !!key)
    }
  }
  // A new file uses a fresh token. Wait for the previous file to relinquish
  // its slot before polling, without blocking local editing or other sessions.
  let polling = false
  // A browser allows six requests to one origin. Every open document used to
  // hold one of them, so a seventh could not even start. Out of sight and
  // quiet, a document asks once a second and leaves the line free. Timers are
  // throttled while the whole window is hidden, so it waits as usual then.
  let quiet = false
  const resting = () => quiet && background?.() === true
  async function rest() {
    for (let i = 0; i < 5 && resting() && !signal.aborted; i++)
      await new Promise((resolve) => setTimeout(resolve, 200))
  }
  async function listen() {
    if (afterClose) await afterClose
    if (signal.aborted) return
    polling = true
    let reported = false
    while (!signal.aborted) {
      try {
        if (resting()) await rest()
        if (signal.aborted) break
        const message = await post('poll', {
          ...(parked ? { parked: true } : {}),
          ...(resting() ? { brief: true } : {}),
        })
        if (signal.aborted) break
        quiet = ['idle', 'ready'].includes(message.kind) && !active
        // An unloaded host resolves an outstanding poll with 'closed'. The
        // same client can outlive hot reload, so only our own abort is final.
        if (message.kind === 'closed') {
          clear()
          if (active) stop()
          connection(false)
          await new Promise((resolve) => setTimeout(resolve, 400))
          continue
        }
        if (message.kind === 'ready') {
          if (opened) onWriting?.({ state: 'interrupted' })
          opened = true
          ready(true)
          const outdated = message.toolProtocol !== toolProtocol
          imageImport = !outdated && message.imageImport === true
          if (outdated && !legacyTools) onUpdateRequired?.(updateNotice)
          legacyTools = outdated
          key = message.discussionKey
          types = Array.isArray(message.discussionTypes) ? message.discussionTypes : ['text']
          discussions.reset(key)
        }
        connection(true)
        reported = false
        if (message.kind === 'writing') onWriting?.(message)
        if (message.kind === 'imageProgress') onImages?.(message)
        if (message.kind === 'turn') onTurn?.(message)
        if (message.kind === 'preview') {
          const { snapshot, turn } = message
          clearTimeout(clearTimer)
          // Keep a validated preview across the polls separating end and execute.
          // A declined or delayed call must still relinquish the editor promptly.
          if (message.handoff && !snapshot && preview && !active) {
            clearTimer = setTimeout(clear, 1200)
          } else if (!snapshot || active || blocked({ callId: snapshot.id, turn })) clear()
          else {
            preview = { id: snapshot.id, turn }
            onPreview?.(snapshot, turn)
            if (message.handoff) clearTimer = setTimeout(clear, 1200)
          }
        }
        if (message.kind === 'call') {
          clearTimeout(clearTimer)
          if (message.name !== 'write_content') clear()
          void run(message).catch(report)
        }
        if (message.kind === 'stop' && active?.id === message.id) stop()
      } catch (error) {
        if (signal.aborted) break
        connection(false)
        clear()
        if (active) stop()
        if (!reported) onError?.(error)
        reported = true
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
    }
  }
  connection(false)
  void listen()
  function disconnect() {
    if (signal.aborted) return
    discussions.reset()
    ready(false)
    controller.abort()
    clear()
    if (active) stop()
    if (!polling) return afterClose
    // A dead transport must not strand a new file. The host still checks its
    // exclusive lease and the normal reconnect loop handles a failed close.
    return new Promise((resolve) => {
      const deadline = setTimeout(resolve, 1500)
      const settle = () => {
        clearTimeout(deadline)
        resolve()
      }
      post('close').then(settle, settle)
    })
  }
  disconnect.startWriting = async (task) => {
    let timeout
    const deadline = new Promise((resolve) => {
      timeout = setTimeout(() => resolve(false), 8000)
    })
    try {
      if (!(await Promise.race([initialized, deadline])) || !connected || signal.aborted)
        throw new Error('还没连上 DSH，过几秒再试。')
      if (legacyTools) throw new Error(updateNotice)
      await post('startWriting', task)
    } catch (error) {
      if (error.name === 'TimeoutError') throw new Error('等太久了，没连上 DSH。再试一次。')
      throw error
    } finally {
      clearTimeout(timeout)
    }
  }
  disconnect.stopWriting = (requestId) => post('stopWriting', { requestId }).catch(report)
  disconnect.stopImages = (turn) => post('stopImages', { turn })
  disconnect.revealWriting = () => {
    if (!parked || signal.aborted) return
    parked = false
    return post('revealWriting').catch(report)
  }
  disconnect.discuss = async (...args) => {
    if (!connected || signal.aborted) throw new Error('还没连上 DSH，过几秒再试。')
    // DSH can reload client.js before reloading the installed host. The older
    // protocol only supports selected text. Never post a full document to it.
    if (key && !types.includes(args[0]?.type ?? 'text')) throw new Error(updateNotice)
    return discussions.discuss(...args)
  }
  disconnect.cancelPreview = (id) => {
    if (signal.aborted || !id) return
    if (stopped.size >= 256) stopped.delete(stopped.values().next().value)
    stopped.add(id)
    if (preview?.id === id && Number.isInteger(preview.turn))
      stoppedThrough = Math.max(stoppedThrough, preview.turn)
    if (preview?.id === id) clear()
    if (active && blocked(active)) stop()
    return post('cancelPreview', { id }).catch(report)
  }
  return disconnect
}
