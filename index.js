import { randomUUID } from 'node:crypto'
import { assistantPreview } from './host-stream.js'
import { discussions } from './host-discussion.js'
import { imageAttachments, loadImages } from './host-images.js'
import { registerWritingPrompt, writingTask } from './host-writing.js'
import { TABLE_GUIDE_COMPACT } from './host-table-guide.js'
import { imageJobs } from './host-writing-jobs.js'
import definitions from './host-definitions.js'
import { changedDocument, noImageImport, toolProtocol } from './host-protocol.js'

export const inject = [
  'tools',
  'connection',
  'agents',
  'llm',
  'sessionQuery',
  'sessionProjections',
  'agentDefaultModel',
  'systemPrompt',
]
const changes = new Set(['write_content', 'delete_content', 'undo_last_edit'])

// Use the same public names in descriptions and recovery instructions.
function toolNames(text) {
  return String(text).replace(
    /\b(?:read_content|find_content|delete_content|reveal_content)\b/g,
    (tool) => 'cowrite_' + tool,
  )
}

// The host knows which document is open and how panel selections are
// captured. Keep these hints next to the parameters the agent will use.
// One sentence travels next to an edit, for the person reading the document.
// It never reaches the SDK, whose schema and retries know nothing about it.
const explained = new Set(['write_content', 'delete_content'])
const noteGuide =
  '改已有内容时在 note 用一句大白话告诉用户改了什么、为什么（如「长句拆短了，去掉了客套话。」），不提工具、引用和行号；起草时不填。'
function describe(name, description) {
  if (name === 'get_document_info')
    return (
      '当前会话已打开文稿，独立于工作区文件；查改文稿只用 cowrite 工具，勿用 glob、grep 或 ls。' +
      toolNames(description) +
      '修改需传 documentToken（令牌与引用仅供工具使用，勿向用户展示）。选字见 selectedText，直接用 selectionRef 作 targetRef（格内选字类型为 text），复读传 cowrite_read_content 的 source={selectionRef}；caretRef 仅代表光标，要求改选字但无选区时先请用户选择。配图前核对 imageImport 与 imageAttachments。'
    )
  if (name === 'write_content')
    return (
      '依次输出 documentToken、targetRef、新 operationId（仅同参重试复用原 ID），最后输出 payload。' +
      '改正文或格内选字用 text、replace、payload.source（替换整个目标，在 cowrite_find_content 只查要改的短词）。改表值用 table、replace、payload.cells，按 header 对准列，仅限同一 targetRef 的 editable 格。verifiedText、verifiedCells 为写后读回结果，已核对部分不必重读；更多上下文将 readBack 原样传给 cowrite_read_content。' +
      '空稿用 emptyRef、markdown、replace；混排追加用 markdown、insert、placement=after（前插 before）；单组件用对应类型及完整原文（代码块含首尾围栏，末尾不加换行）。' +
      TABLE_GUIDE_COMPACT +
      noteGuide +
      '插新图先确认 imageImport，单图用 image、混排用 markdown（如 {"source":"![入场券](image:1)","images":["素材/入场券.png"]}），核对 imageReceipt.inserted。replace 不传 placement。写后旧引用失效。仅 localSave.status=saved 确认本机保存，SAVE_FAILED 时停止重试。'
    )
  if (name === 'find_content')
    return (
      '按原词取可直接修改的 targetRef，无需先读全文。区分大小写；scope 默认 text 查单行正文，table 查可见格值，all 查两者（代码等组件用 cowrite_read_content 按目录 first 与 revision 读取）。' +
      '表内命中含零基 row、col、同行 cells 与列名（以及只读对照的 rowFields、rowSource），仅可改此引用返回的 editable 格；一起改不同行须先用 cowrite_read_content 取覆盖各行的同一引用。续查传 nextCursor。'
    )
  if (name === 'reveal_content')
    return '仅在用户要求定位或滚动到目标时调用。需用当前版本的 targetRef（修改后旧引用失效）；写后核对用 verifiedText、verifiedCells 或 readBack。'
  if (name === 'select_content')
    return '仅在用户要页面选中文字或组件时调用，返回冻结的 selectionRef。读写与删除均无需先选中；只滚动用 cowrite_reveal_content。'
  if (name === 'highlight_content') return '文稿临时高亮。' + toolNames(description)
  if (name === 'delete_content')
    return (
      '仅删除明确目标：可用 cowrite_find_content 命中的 targetRef，删选字用 selectionRef 作 targetRef（格内选字类型为 text，无选区先询问），删除空行请先用 cowrite_read_content({source:{line,revision}}) 读取该空行再删。整块引用会删除整个组件。重试复用原 operationId。' +
      noteGuide
    )
  if (name === 'undo_last_edit')
    return '仅撤销最近一步助手修改。用 cowrite_get_document_info 的 revision 作 expectedRevision（可加 expectedOperationId 校验 undoableOperationId），撤销本身给新 operationId。无 undoableOperationId 即停下，勿刷新版本重试或重写模拟。'
  return toolNames(description)
}

// DSH only accepts object roots and a subset of JSON Schema. Preserve each
// alternative's fields for discovery. The live SDK validates the original
// (stricter) union, constraints and additional properties before executing.
function parameters({ name, inputSchema }) {
  const schema = JSON.parse(
    JSON.stringify(inputSchema, (key, value) =>
      [
        'pattern',
        'minimum',
        'maximum',
        'minLength',
        'maxLength',
        'minItems',
        'maxItems',
      ].includes(key)
        ? undefined
        : value,
    ),
  )
  const branches = schema.oneOf ?? [schema]
  const fields = changes.has(name)
    ? {
        documentToken: {
          type: 'string',
          description: '从 cowrite_get_document_info 获取的当前文档令牌，仅用于工具调用。',
        },
      }
    : {}
  if (name === 'write_content') fields.targetRef = branches[0].properties.targetRef
  for (const branch of branches) {
    for (const [key, spec] of Object.entries(branch.properties)) {
      const prev = fields[key]
      if (!prev) fields[key] = spec
      else if (prev.enum && spec.enum) prev.enum = [...new Set([...prev.enum, ...spec.enum])]
      else if (JSON.stringify(prev) !== JSON.stringify(spec))
        fields[key] = { oneOf: [prev, spec] }
    }
  }
  const required = branches[0].required.filter((key) =>
    branches.every((b) => b.required.includes(key)),
  )
  if (explained.has(name))
    fields.note = {
      type: 'string',
      description: '给用户看的一句话，说清这一处改了什么、为什么，不超过 30 字。',
    }
  if (changes.has(name)) {
    required.unshift('documentToken')
    fields.operationId.description = '每次新修改的唯一标识；仅同参重试时复用。'
  }
  if (name === 'get_document_info' && fields.cursor)
    fields.cursor.description = '首页省略；续读只原样传回同一查询的 nextCursor。'
  if (name === 'find_content' && fields.scopeRef)
    fields.scopeRef.description =
      '限定正文范围或单张表的引用；在同一行内继续查其他词时传上次命中的 lineRef。'
  if (name === 'read_content') {
    fields.rowStart.description =
      '零基行号，表头为 0。查指定表项优先用 cowrite_find_content(scope="table")。'
    fields.rowLimit.description = '返回行数（含起始行）。只读表头传 rowStart=0、rowLimit=1。'
    fields.source.description =
      '全文传 "document"；其他定位传对象（如 {"line":2,"revision":0}），不要转成字符串。删空行须用 {line,revision} 读取整行。单表可用 "document" 加 format=cells（或 type=table、format=source）；多表先用 cowrite_find_content 定位。'
    fields.format.description =
      'cells 取格值与坐标；source 取原文（partial=true 表示局部只读，读完整 source 用目录 {line:first,revision}）。'
  }
  if (name === 'write_content') {
    fields.operation.description =
      '已有稿另起段落用 insert 和同级 placement，编辑器自动补段间空行；markdown 只在空稿可 replace。'
    const { payload } = fields
    const cells = payload.oneOf.find((branch) => branch.properties.cells).properties.cells
    cells.description =
      '填目标格零基 row、col 与 header；value 只填可见纯文本，原格式自动保留。'
    cells.items.properties.header = {
      type: 'string',
      description:
        '校验目标列名（按 header 或 headers[visualColumn ?? col] 原样填写）；无表头时省略。',
    }
    payload.oneOf.find((branch) => branch.properties.source).properties.images = {
      type: 'array',
      items: { type: 'string' },
      description:
        '仅插新图时填写：工作区相对路径、本机绝对路径或 "attachment:完整attachmentId"。source 中独立一行写 ![说明](image:1)（从 1 起，最多 8 张、共 16 MiB，不填网址或 Base64）。',
    }
    payload.description =
      'source 须非空；insert 的 placement 与 operation 同级；删除内容请用 cowrite_delete_content。'
    delete fields.payload
    fields.payload = payload
  }
  return { type: 'object', properties: fields, required, additionalProperties: false }
}

const reply = (data, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } })
const sessionOf = (agent) => agent?.session?.id

// DSH sometimes double-encodes a read locator. Normalize
// exactly one layer for reads, then let the SDK check shape and revision.
function readSource(source) {
  if (source.trim() === '"document"') return 'document'
  if (/^\s*\{/.test(source)) {
    try {
      return JSON.parse(source)
    } catch {
      // Preserve the SDK's actionable INVALID_INPUT for malformed JSON.
    }
  }
  return source
}

// Report what this call actually exposed using 0-based coordinates consistently.
function withScope(name, result, windows, turn, source) {
  if (name === 'get_document_info' && result) {
    const notes = {}
    if (result.canWrite === false)
      notes.accessNote =
        '当前文稿只读，可用 cowrite_read_content 或 cowrite_find_content 查阅。'
    if (result.canWrite && result.revision > 0 && !result.undoableOperationId) {
      const reason =
        result.undoBlockedBy === 'untracked_step'
          ? '最新一步不在助手操作记录中，无法单独撤销上次助手修改。'
          : result.undoBlockedBy === 'empty_history'
            ? '编辑器已没有可撤销的步骤。'
            : '当前无可安全撤销的助手操作。'
      notes.undoNote = reason + '本次仅查询状态、未发起撤销，该状态不能证明具体修改来源。'
    } else if (result.undoableOperationId) {
      notes.historyNote = '撤销最近一次助手修改时，使用 undoableOperationId。'
    }
    if (result.blocks?.some((block) => block.type === 'code'))
      notes.codeNote =
        '代码块在当前文稿内，用目录 first 和 revision 读取完整块，替换时保留首尾围栏。'
    if (result.lineCount > 100)
      notes.scopeNote =
        '长文档先用 cowrite_find_content 定位目标' +
        (result.blocks?.some((b) => b.type === 'table') ? '（查表传 scope="table"）。' : '。')
    if (result.appendRef)
      notes.appendNote = '续写章节直接用 appendRef 作顶层 targetRef（insert、after）。'
    if (result.outline?.some((item) => item.imageAfterRef))
      notes.imagePlacement =
        '标题下插单图用对应 imageAfterRef 作 targetRef（image、insert、after），写后刷新目录。'
    return { ...result, ...notes }
  }
  if (
    name === 'find_content' &&
    result?.matches?.length > 1 &&
    result.matchedText &&
    !result.more
  )
    return {
      ...result,
      scopeNote:
        '每个 targetRef 都覆盖整个 matchedText；只改局部值请用更短原词重新查找，或在替换文本中保留原前缀。',
    }
  if (name === 'find_content' && result?.matches?.length === 1 && !result.more) {
    const hit = result.matches[0]
    const line = hit.range?.from?.line
    if (hit.type === 'table' && Number.isInteger(line) && Number.isInteger(hit.row)) {
      const prior = windows
        .filter((w) => w.turn === turn && w.line === line && w.revision === result.revision)
        .map((w) => w.rows)
      const editable = hit.allowedOperations?.includes('replace')
      const readRow =
        editable &&
        hit.headers &&
        hit.cells?.length < hit.headers.length &&
        Number.isInteger(result.revision)
          ? {
              source: { line, revision: result.revision },
              format: 'cells',
              rowStart: hit.row,
              rowLimit: 1,
            }
          : undefined
      return {
        ...result,
        ...(readRow ? { readRow } : {}),
        scopeNote:
          (prior.length ? '本轮此前已读行号 ' + [...new Set(prior)].join('、') + '。' : '') +
          `此引用仅覆盖 row=${hit.row}（首列 col=0）。` +
          (hit.rowSource ? `rowSource 位于 line=${hit.rowSource.line}（0 基）。` : '') +
          (hit.rowFields
            ? 'rowFields 为全行只读 [列名, 值]，可用于核对与计算。'
            : hit.headers
              ? 'headers 给出全部列名。'
              : '') +
          (readRow
            ? '未列入 cells 的列请先将 readRow 传给 cowrite_read_content 取新引用。'
            : '') +
          (editable
            ? `写格值请传纯文本及对应 row、col、header；跨行修改用 cowrite_read_content 读表首 line=${line} 取同一引用。`
            : ''),
      }
    }
    if (
      hit.type === 'text' &&
      hit.excerpt &&
      Number.isInteger(line) &&
      Number.isInteger(hit.revision)
    )
      return {
        ...result,
        scopeNote:
          hit.lineRef && hit.allowedOperations && !hit.allowedOperations.includes('replace')
            ? `line=${line}（0 基），excerpt 为完整本行；仅按 allowedOperations 操作。`
            : hit.lineRef
              ? `line=${line}（0 基），excerpt 为完整本行。targetRef 替换整个 matchedText；只改部分请传 ${JSON.stringify({ scopeRef: hit.lineRef, query: '该行要改的原词' })}。`
              : `line=${line}（0 基），targetRef 仅指 query，excerpt 为上下文。读改整行请用 cowrite_read_content 的 source=${JSON.stringify({ line, revision: hit.revision })}。`,
      }
  }
  if (
    name === 'read_content' &&
    source?.from &&
    result?.type === 'text' &&
    typeof result.payload?.source === 'string'
  ) {
    const first = result.range?.from?.line
    const count = result.payload.source.replace(/\n$/, '').split('\n').length
    if (Number.isInteger(first) && count > 1)
      return {
        ...result,
        scopeNote: `本次返回 line ${first}–${first + count - 1}（0 基）。`,
      }
  }
  if (
    name === 'read_content' &&
    !result?.partial &&
    result?.type === 'table' &&
    result.allowedOperations?.includes('replace')
  ) {
    const count =
      result.syntax === 'pipe' && typeof result.payload?.source === 'string'
        ? result.payload.source.replace(/\r?\n$/, '').split('\n').length - 2
        : 0
    return {
      ...result,
      scopeNote:
        (count > 0
          ? `表头 row=0，分隔线不计行，首条 row=1，末条 row=${count}，首列 col=0。`
          : '') + '只改用户指定行与列，保留未指定的单元格。',
    }
  }
  if (name === 'read_content' && result?.partial && result.cells?.length) {
    const first = result.cells[0].row
    const last = result.cells.at(-1).row
    const rows = first === last ? String(first) : first + '–' + last
    const line = result.range?.from?.line
    if (Number.isInteger(line) && Number.isInteger(turn)) {
      windows.push({ turn, line, revision: result.revision, rows })
      if (windows.length > 8) windows.shift()
    }
    return {
      ...result,
      scopeNote:
        `本次已读取表内行号 ${rows} 的格值（0 基）。` +
        (result.rowSource
          ? `rowSource 仅含 line=${result.rowSource.line} 的单行原文。`
          : '未核对原文格式。'),
    }
  }
  if (name === 'write_content' && result?.verifiedCells?.length) {
    const prior = result.revision - (result.changed ? 1 : 0)
    const seen = windows
      .filter(
        (w) =>
          w.turn === turn && w.line === result.readBack?.source?.line && w.revision === prior,
      )
      .map((w) => w.rows)
    return {
      ...result,
      scopeNote:
        (seen.length && !result.replayed
          ? '本轮写前已读行号包括 ' + [...new Set(seen)].join('、') + '。'
          : '') +
        (result.rowSource
          ? `已核验 verifiedCells，rowSource 为 line=${result.rowSource.line}（0 基）写后单行原文。`
          : '仅核验 verifiedCells 的格值，未核对原文格式。') +
        (result.replayed
          ? '重放返回历史回执。'
          : '若需再读上下文，直接传 readBack，勿复用旧引用。'),
    }
  }
  if (
    name === 'delete_content' &&
    result?.status === 'unchanged' &&
    result.reason === 'empty_range'
  )
    return {
      ...result,
      scopeNote:
        '目标为空范围，未改动文档。若需删除空行，请先用 cowrite_read_content({source:{line,revision}}) 读取该空行（勿用零宽 {from,to}）；若文档已仅剩唯一空行则无法再删。',
    }
  return result
}

// Exactly one mounted editor per session. A second window cannot consume the
// first window's operations. The poll stays open during a write for cancellation.
function channel(
  documentToken,
  stops,
  expire,
  discussion,
  parked,
  panelProtocol,
  panelImages,
  jobs,
) {
  const compatible = panelProtocol === toolProtocol
  const imageImport = compatible && panelImages === true
  const windows = []
  let wake, timer, active
  const events = []
  // Preview snapshots overwrite one slot. A stopped or lagging renderer cannot
  // queue an unbounded stream ahead of tool dispatch or cancellation.
  let pending
  const preview = assistantPreview(
    documentToken,
    (snapshot, turn, handoff) => {
      if (!compatible) return
      if (
        snapshot &&
        snapshot.operation === 'insert' &&
        !snapshot.placement &&
        writing.drafting(turn)
      ) {
        snapshot = { ...snapshot, placement: 'after' }
      }
      if (!snapshot && handoff && pending?.snapshot) {
        pending = { ...pending, handoff: true }
        return
      }
      const message = { kind: 'preview', snapshot, turn, handoff }
      if (wake) wake(message)
      else pending = message
    },
    stops,
  )
  function send(message) {
    if (wake) wake(message)
    else events.push(message)
  }
  // DSH can close a turn or dispose the agent before it aborts a tool's
  // signal. End an outstanding mutation here, including an approval read.
  const writing = writingTask(send, preview, parked, jobs, (turn) => {
    if (active && changes.has(active.name) && (turn === undefined || active.turn === turn))
      active.abort()
  })
  function close() {
    writing.releaseImages()
    clearTimeout(timer)
    discussion.clear()
    wake?.({ kind: 'closed' })
    preview.clear()
    active?.finish(
      new Error('DOCUMENT_CLOSED: 请在此会话重新打开「写文档」，核对当前内容后再操作'),
    )
    expire()
  }
  function touch() {
    clearTimeout(timer)
    timer = setTimeout(close, 20000)
    timer.unref()
  }
  function poll(signal, { opening = false, brief = false } = {}) {
    if (wake) return reply({}, 409)
    touch()
    if (opening)
      return reply({
        kind: 'ready',
        toolProtocol,
        imageImport,
        discussionKey: discussion.key,
        discussionTypes: discussion.types,
      })
    if (events.length) return reply(events.shift())
    if (pending) {
      const message = pending
      pending = undefined
      return reply(message)
    }
    // A document nobody is looking at asks again in a moment instead.
    if (brief) return reply({ kind: 'idle' })
    return new Promise((resolve) => {
      const timeout = setTimeout(() => wake({ kind: 'idle' }), 8000)
      const abort = () => {
        discussion.clear()
        wake({ kind: 'closed' })
        preview.clear()
      }
      wake = (message) => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        wake = undefined
        resolve(reply(message))
      }
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
  }
  function execute(name, input, signal, callId, turn, readImages) {
    signal.throwIfAborted()
    const { note, ...args } = explained.has(name) ? input : { ...input }
    // Older panels may widen a cell selection or a row reference to an
    // entire table. Never dispatch the first lookup to an incompatible UI.
    if (!compatible) {
      writing.checkedImages(turn, false)
      throw new Error(
        'TOOL_UPDATE_REQUIRED: 文档面板版本与主对话不一致。未执行操作，停止本轮写入和生图，不要改动用户环境。请用户等待保存后关闭文档标签，再点「写文档」重开。',
      )
    }
    if (active) throw new Error('BUSY: 前一个文档请求正在处理，请等待完成后再调用')
    preview.clear()
    if (changes.has(name) && preview.blocked(callId, turn))
      throw new Error('STOPPED: 用户已停止本轮写入。请勿重试修改，等待用户下一轮指令。')
    if (readImages && !imageImport) throw Error(noImageImport)
    const { documentToken: token, ...request } = args
    if (name === 'read_content' && typeof request.source === 'string')
      request.source = readSource(request.source)
    if (changes.has(name) && token && token !== documentToken && token === request.targetRef)
      throw Error(
        'INVALID_INPUT: 误将 targetRef 当作 documentToken。未写入。用 cowrite_get_document_info 取得文档令牌并核对版本，目标引用单独填写。',
      )
    if (changes.has(name) && token !== documentToken)
      throw new Error(
        'STALE_DOCUMENT: 文档已切换或重开，请重新调用 cowrite_get_document_info 并核对目标',
      )
    return new Promise((resolve, reject) => {
      const id = randomUUID()
      const abort = (reason) => {
        // The renderer's stopped receipt can arrive after finish clears active.
        // Close the mutation turn now so a late retry cannot start a new edit.
        if (changes.has(name)) preview.stop(callId, reason === 'image-only' ? undefined : turn)
        const queued = events.findIndex((event) => event.id === id)
        if (queued !== -1) events.splice(queued, 1)
        else send({ kind: 'stop', id })
        finish(
          signal.reason ??
            new Error(
              reason === 'image-only' ? 'IMAGE_STOPPED: 用户已停止本轮配图。' : 'STOPPED',
            ),
        )
      }
      function finish(error, result) {
        signal.removeEventListener('abort', abort)
        active?.imageRead?.abort()
        active = undefined
        if (error) return reject(error)
        const value = withScope(name, result, windows, turn, request.source)
        if (changes.has(name) && changedDocument(result)) windows.length = 0
        if (name !== 'get_document_info') return resolve(value)
        const enabled = imageImport && value.imageImport === true && value.canWrite === true
        resolve({
          ...value,
          documentToken,
          imageImport: enabled,
          ...(value.canWrite && !enabled ? { imageNote: noImageImport } : {}),
        })
      }
      active = { id, finish, abort, callId, turn, name, readImages }
      signal.addEventListener('abort', abort, { once: true })
      send({
        kind: 'call',
        id,
        name,
        args: request,
        callId,
        turn,
        ...(typeof note === 'string' && note.trim() ? { note: note.trim().slice(0, 200) } : {}),
        ...(imageImport && writing.supplementing(turn) ? { illustrating: true } : {}),
      })
    })
  }
  async function receive(message, signal) {
    if (message.kind === 'readImages') {
      const request = active
      if (!request?.readImages || message.id !== request.id) return reply({}, 410)
      const read = request.readImages
      request.readImages = undefined
      request.imageRead = new AbortController()
      writing.progress('import', request.turn)
      try {
        const images = await read(
          AbortSignal.any([signal, request.imageRead.signal]),
          message.repeated,
        )
        return active === request ? reply({ images }) : reply({}, 410)
      } catch (error) {
        writing.progress('blocked', request.turn)
        if (error.message?.startsWith('STOPPED:')) {
          writing.stopImages(request.turn)
          preview.stop(request.callId, request.turn)
        }
        return active === request ? reply({ error: error.message }) : reply({}, 410)
      }
    }
    if (['discuss', 'discussPoll', 'discussCancel'].includes(message.kind))
      return reply(discussion.handle(message))
    if (message.kind === 'startWriting') {
      if (!writing.arm(message)) return reply({}, 409)
    } else if (message.kind === 'stopImages') {
      if (!writing.cancelImages(message.turn)) return reply({}, 410)
      if (active?.turn === message.turn && (active.readImages || active.imageRead))
        active.abort('image-only')
    } else if (message.kind === 'stopWriting') writing.cancel(message.requestId)
    else if (message.kind === 'revealWriting') writing.reveal()
    else if (message.kind === 'close') close()
    else if (message.kind === 'cancelPreview') {
      if (!preview.cancel(message.id, writing.stopImages)) return reply({}, 410)
      if (active && changes.has(active.name) && preview.blocked(active.callId, active.turn))
        active.abort()
    } else if (message.kind === 'result' && active && active.id === message.id) {
      if (
        active.name === 'write_content' &&
        ((message.result?.status === 'stopped' && !message.result.replayed) ||
          message.error?.startsWith('STOPPED:'))
      ) {
        writing.stopImages(active.turn)
        preview.stop(active.callId, active.turn)
      }
      if (
        message.error?.startsWith('SAVE_FAILED:') ||
        message.error?.startsWith('IMAGE_REQUEST_EXPIRED:')
      )
        writing.stopImages(active.turn)
      let error = message.error
      if (/^(?:STALE_TARGET|STALE_REVISION):/.test(error) && active.name !== 'undo_last_edit')
        error +=
          '。旧引用和版本已失效。请用 cowrite_find_content 重新查原词或用 cowrite_get_document_info 取新版本；若有手改冲突请停下确认。'
      if (
        active.name === 'read_content' &&
        error?.startsWith('INVALID_TARGET:') &&
        error.includes('范围')
      )
        error += '。整行请用 source={line,revision}，无需猜测行末字符位置。'
      if (
        active.name === 'write_content' &&
        error?.startsWith('INVALID_COMPONENT:') &&
        error.includes('图片')
      )
        error +=
          '。导入新图请在 payload.images 列出本机图片路径或 "attachment:完整attachmentId"，并在 source 单独一行写 ![说明](image:1)。'
      active.finish(error ? new Error(toolNames(error)) : null, message.result)
    } else return reply({}, 410)
    return reply({})
  }
  return { documentToken, poll, execute, receive, close, preview, discussion, writing }
}

// Keep the recipe in sync with the references available in *this* revision.
function readyImageStep(result, count) {
  if (!result.canWrite) return '当前文档不可写，不读取文件或继续生成。'
  const next = result.emptyRef
    ? '空稿用 emptyRef 作顶层 targetRef（markdown、replace），先写标题和开头并放入就绪图片' +
      (count > 1 ? '（多图位置均合适时可同笔按序用 image:1、image:2）。' : '。')
    : (result.outline?.some((item) => item.imageAfterRef)
        ? '已有标题下用对应 imageAfterRef 作顶层 targetRef（单图 image、insert、after）。'
        : '已有段落先读本版整行取 targetRef（单图 image、insert、after）。') +
      (result.appendRef ? '随新章节追加用 appendRef（markdown、insert、after）。' : '') +
      '写后取新引用。'
  return (
    '先插入位置合适的图片，按 jobId 认图，勿按完成顺序。' +
    next +
    '每图独占一行，payload 只含 source 和 images（填 ready 的实际 path）。'
  )
}

export function apply(ctx) {
  const live = new Map()
  registerWritingPrompt(ctx, live)
  // Session turns survive a panel remount. Keep a bounded cancellation history
  // so reconnecting or replacing the document cannot restart a stopped turn.
  const cancellations = new Map()
  function sessionStops(sessionId) {
    if (!cancellations.has(sessionId)) {
      if (cancellations.size >= 256) cancellations.delete(cancellations.keys().next().value)
      cancellations.set(sessionId, { ids: new Set(), through: 0 })
    }
    return cancellations.get(sessionId)
  }
  ctx.effect(
    () => () => {
      for (const doc of live.values()) doc.close()
    },
    'cowrite: release document sessions',
  )
  ctx.on(
    'agent/assistant-stream',
    ({ agent, frame }) => {
      const doc = live.get(sessionOf(agent))
      if (doc?.writing.available()) doc.preview.accept(agent, frame)
    },
    { global: true },
  )
  ctx.on(
    'agent/disposed',
    ({ agent }) => {
      const doc = live.get(sessionOf(agent))
      doc?.preview.clear()
      doc?.discussion.clear()
      doc?.writing.dispose()
    },
    {
      global: true,
    },
  )
  ctx.connection.fetch.register({
    path: '/api/cowrite',
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
        return reply({}, 415)
      const message = await request.json().catch(() => null)
      const { sessionId, documentToken, kind } = message ?? {}
      if (
        typeof sessionId !== 'string' ||
        !sessionId ||
        typeof documentToken !== 'string' ||
        !documentToken
      )
        return reply({}, 400)
      let doc = live.get(sessionId)
      if (!doc && kind === 'poll') {
        doc = channel(
          documentToken,
          sessionStops(sessionId),
          () => live.delete(sessionId),
          discussions(ctx, sessionId),
          message.parked === true,
          message.toolProtocol,
          message.imageImport,
          imageJobs(sessionId, () => ctx.get?.('jobs')),
        )
        live.set(sessionId, doc)
        return doc.poll(request.signal, { opening: true })
      }
      if (!doc || doc.documentToken !== documentToken) return reply({}, 409)
      return kind === 'poll'
        ? doc.poll(request.signal, { brief: message.brief === true })
        : doc.receive(message, request.signal)
    },
  })
  const tools = definitions.map((definition) => {
    const { name, description } = definition
    return {
      name: 'cowrite_' + name,
      description: describe(name, description),
      parameters: parameters(definition),
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      timeoutMs: 120000,
      async execute(args, exec) {
        const { agent, signal, callId } = exec
        const doc = live.get(sessionOf(agent))
        if (!doc?.writing.available())
          throw new Error('DOCUMENT_CLOSED: 请在此会话重新打开「写文档」，核对当前内容后再操作')
        const turn = ctx.agents.turnBoundaryOf(agent.session).lastTurn
        // The intended operation stays at the root. A model may nest a
        // complete chapter envelope inside payload. Only unwrap a unique
        // type and target; never infer a target or an operation.
        if (
          name === 'write_content' &&
          doc.writing.drafting(turn) &&
          args.operation === 'insert' &&
          args.payload?.type === 'markdown' &&
          typeof args.payload.source === 'string'
        ) {
          const { type, targetRef, placement, operation, ...payload } = args.payload
          if (
            (Object.hasOwn(args.payload, 'operation') && operation !== args.operation) ||
            (Object.hasOwn(args, 'type') && args.type !== type) ||
            (Object.hasOwn(args.payload, 'targetRef') &&
              (typeof targetRef !== 'string' ||
                !targetRef ||
                (Object.hasOwn(args, 'targetRef') && args.targetRef !== targetRef))) ||
            (Object.hasOwn(args.payload, 'placement') &&
              (placement !== 'after' ||
                (Object.hasOwn(args, 'placement') && args.placement !== placement)))
          )
            throw Error(
              'INVALID_INPUT: type、targetRef、operation、placement 只在顶层填一次，payload 只放 source 和可选的 images。',
            )
          args = { ...args, type, ...(targetRef ? { targetRef } : {}), payload }
        }
        if (
          name === 'write_content' &&
          args.payload &&
          Object.hasOwn(args.payload, 'targetRef')
        )
          throw Error(
            'INVALID_INPUT: targetRef 应只在顶层与 operation 同级，请将该字段移出 payload。',
          )
        if (
          name === 'write_content' &&
          doc.writing.drafting(turn) &&
          args.operation === 'insert' &&
          args.type === 'markdown' &&
          !args.targetRef
        )
          throw Error(
            'INVALID_INPUT: 未追加。缺少顶层 targetRef。取最新回执或 cowrite_get_document_info 的 appendRef，没有时读取当前末行。保留原有 payload。',
          )
        // A misplaced direction must never reverse the requested edit.
        // Only ignore an exact duplicate of the explicit guided direction.
        if (
          name === 'write_content' &&
          args.payload &&
          Object.hasOwn(args.payload, 'placement')
        ) {
          if (
            args.operation !== 'insert' ||
            args.placement !== 'after' ||
            args.payload.placement !== args.placement ||
            !doc.writing.drafting(turn)
          ) {
            throw Error(
              'INVALID_INPUT: 请去掉 payload.placement。' +
                (args.operation === 'insert'
                  ? 'insert 的 placement 应只在顶层与 operation 同级，指定 before 或 after。'
                  : 'replace 不需要 placement。'),
            )
          }
          const { placement: unused, ...payload } = args.payload
          args = { ...args, payload }
        }
        // A guided draft allows just one direction. The panel still
        // checks the current tail or a permitted single-image anchor.
        if (
          name === 'write_content' &&
          args.operation === 'insert' &&
          !Object.hasOwn(args, 'placement') &&
          doc.writing.drafting(turn)
        )
          args = { ...args, placement: 'after' }
        // Some assistants label the string inside a Markdown chapter
        // like a DSH text message. This is safe only for a text-only
        // guided chapter with an unambiguous top-level Markdown type.
        if (
          name === 'write_content' &&
          doc.writing.drafting(turn) &&
          args.type === 'markdown' &&
          args.payload?.type === 'text' &&
          typeof args.payload.source === 'string' &&
          Object.keys(args.payload).length === 2
        )
          args = { ...args, payload: { source: args.payload.source } }
        // Models sometimes emit an empty optional array on every following
        // text chapter. No file is authorized by [], and a slot still needs
        // a concrete input. Keep unknown payload keys for the SDK to reject.
        if (
          name === 'write_content' &&
          typeof args.payload?.source === 'string' &&
          Array.isArray(args.payload.images) &&
          args.payload.images.length === 0
        ) {
          const { images: unused, ...payload } = args.payload
          args = { ...args, payload }
        }
        const images = name === 'write_content' && args.payload?.images
        if (images && doc.writing.awaitingApproval(turn))
          throw Error('IMAGE_CONSENT: 仍在等用户确认本次配图，未读取图片或改动正文。')
        if (images && doc.writing.imagesStopped(turn))
          throw Error('IMAGE_STOPPED: 本轮配图已停止，保留已写入的内容，不要重试。')
        if (
          images &&
          args.documentToken === doc.documentToken &&
          doc.writing.inserted(turn, images, args.operationId)
        )
          throw Error(
            'IMAGE_ALREADY_INSERTED: 这份生成文件已在本轮插入并保存。不要换编号重复插入，先核对当前文稿。',
          )
        const result = await doc.execute(
          name,
          args,
          signal,
          callId,
          turn,
          images
            ? (cancel, repeated) => {
                // The panel identifies actual Markdown image blocks. Never
                // interpret a literal in a code sample as another placement.
                const ready = doc.writing.imageStatus(turn)?.ready
                if (
                  Array.isArray(images) &&
                  ready?.some(({ path }) => {
                    const first = images.indexOf(path)
                    return (
                      first !== -1 &&
                      (images.lastIndexOf(path) !== first ||
                        (Array.isArray(repeated) && repeated.includes(first)))
                    )
                  })
                )
                  throw Error(
                    'DUPLICATE_IMAGE: 每张新生成的图片只插一次。请删除重复图位，其他文字保持原样。',
                  )
                return loadImages(ctx, exec, images, cancel)
              }
            : undefined,
        )
        if (images) doc.writing.imported(turn, images, result)
        if (
          name === 'write_content' &&
          !result.replayed &&
          result.localSave?.status === 'saved'
        ) {
          const jobs = doc.writing.imageStatus(turn)
          if (jobs?.ready.length)
            return {
              ...result,
              imageNote:
                '图片已就绪。已取到对应 path 且有 appendRef 可随下一小节插入；否则先调用 cowrite_get_document_info 取图和最新位置。',
            }
        }
        if (name === 'get_document_info' && !args.cursor) {
          doc.writing.checkedImages(turn, result.imageImport === true)
        }
        if (name === 'get_document_info' && result.imageImport && !args.cursor) {
          const refs = imageAttachments(agent.session)
          const hint = doc.writing.imageHint(turn, ctx, agent.session)
          const imageJobs = doc.writing.imageStatus(turn)
          if (imageJobs?.ready?.length)
            imageJobs.nextStep = readyImageStep(result, imageJobs.ready.length)
          else if (imageJobs?.running?.length && !imageJobs.blocked.length)
            imageJobs.nextStep =
              '后台任务仍在生成。可先撰写正文，完成后再查看 imageJobs.ready。'
          if (imageJobs) {
            imageJobs.submitted = doc.writing.imageSubmissions(turn)
            if (imageJobs.submitted >= 2 && imageJobs.nextStep)
              imageJobs.nextStep += '若用户未要求更多，不再生成。'
          }
          if (refs.length || hint || imageJobs)
            return {
              ...(imageJobs ? { imageJobs } : {}),
              ...result,
              ...(refs.length ? { imageAttachments: refs } : {}),
              ...(hint && !imageJobs ? { imageNote: hint } : {}),
            }
        }
        if (
          name === 'delete_content' &&
          result?.status === 'unchanged' &&
          result.reason === 'empty_range'
        )
          return {
            ...result,
            scopeNote:
              '目标为空范围，未改动文档。若需删除空行，请先用 cowrite_read_content({source:{line,revision}}) 读取该空行（勿用零宽 {from,to}）；若文档已仅剩唯一空行则无法再删。',
          }
        return result
      },
    }
  })
  const connected = (agent) => !!live.get(sessionOf(agent))?.writing.available()
  if (typeof ctx.tools.include === 'function' && typeof ctx.tools.resolve !== 'function') {
    // DSH 0.3 asks for the complete catalog at registration, then queries as each agent.
    const visible = (scope) => scope === undefined || connected(scope)
    ctx.tools.include({
      get: (name, scope) =>
        visible(scope) ? tools.find((tool) => tool.name === name) : undefined,
      getAll: (scope) => (visible(scope) ? tools : []),
    })
  } else {
    for (const tool of tools)
      ctx.tools.register(tool, { when: ({ agent }) => connected(agent) })
  }
}
