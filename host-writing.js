import { scenes, writingIntent } from './host-scenes.js'
import { TABLE_GUIDE_FULL } from './host-table-guide.js'
import { imageCommand } from './host-writing-jobs.js'

// Only fixed instructions are elevated to the system prompt. Neither user
// input nor file names, web responses or generated paths are interpolated.
function wordsOf(message) {
  const content = message?.content
  if (Array.isArray(content))
    return content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
  return typeof content === 'string' ? content : ''
}
const intentOf = (message) => writingIntent(wordsOf(message))

// DSH reports a declined choice as a *successful* tool result. Bind it to
// the relevant question IDs; never retain user messages or answer text.
function generationQuestions(input) {
  try {
    const { questions } = typeof input === 'string' ? JSON.parse(input) : input
    if (!Array.isArray(questions)) return []
    return questions.flatMap(({ id, question, options }) => {
      const labels = Array.isArray(options) ? options.map((o) => o?.label).join(' ') : ''
      if (
        !/\bagy\b|生图|生成.{0,8}(?:图|画|封面)|(?:配图|插图|插画).{0,12}(?:生成|授权|付费)/i.test(
          question + ' ' + labels,
        )
      )
        return []
      const styleOnly =
        /风格|配色|构图|画幅|比例|横版|竖版|主题/.test(question) &&
        !/是否|允许|同意|授权|许可|可以|能否|可否|付费|不生成|不需要/.test(question + labels)
      return [{ id, styleOnly, maximum: writingIntent(String(question)).imageLimit }]
    })
  } catch {
    return []
  }
}

function generationAnswer(message, questions) {
  if (!message || message.isError) return
  try {
    const text = message.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
    const { answers } = JSON.parse(text)
    if (!Array.isArray(answers)) return
    let limit = Infinity
    for (const { id, styleOnly, maximum } of questions) {
      const matching = answers.filter((a) => a?.id === id)
      if (!id || matching.length !== 1) return
      const choices = matching[0].selected
      if (!Array.isArray(choices) || !choices.length) return
      for (const answer of choices) {
        if (typeof answer !== 'string' || !answer.trim()) return
        const value = answer
          .trim()
          .replace(/\s+/g, '')
          .replace(/[（(](?:推荐|recommended)[)）]$/i, '')
        if (
          /不|拒|取消|跳过|稍后|先别|以后|等|暂|禁止|无需|只用|原图|仅用|仅保留|别生|方案|预览|如果|询价|先看|\b(?:no|later|cancel|skip)\b/i.test(
            value,
          )
        )
          return
        // This only removes our pending-question block. DSH still owns both
        // execution and file approval. A style choice adds no permission.
        if (styleOnly) continue
        if (
          !/^(?:同意|允许|确认|可以|继续|好[的]?|是|要|yes|approve)[。！!.]?$|^(?:同意|允许|确认|可以|继续|现在|立即|好[的]?|是|要)?[，,]?(?:请|直接)?(?:使?用[a-z][\w-]*)?(?:生成|画一|生图|绘制)|^(?:同意|允许|确认)使?用[a-z][\w-]*$/i.test(
            value,
          )
        )
          return
        limit = Math.min(
          limit,
          maximum ?? Infinity,
          writingIntent(value).imageLimit ?? Infinity,
        )
      }
    }
    return { limit }
  } catch {
    return
  }
}

const notConfirmed =
  '配图询问未答复、未获同意或无法确认。停止本轮配图，不重问、不生成、不读取图片，仅汇报已完成内容并保留原文。'
const waitApproval =
  '先给出简短构图方案和所需张数，等待用户明确同意。当前不生成、不插入，不把未答复的询问当作授权。'

const imagesStart =
  '处理配图前先单独调用 cowrite_get_document_info({})，仅 canWrite 和 imageImport 均为 true 时才可导入图片。优先使用用户指定素材和本会话 imageAttachments。'
const generate =
  '若需生成新图，须获用户允许并遵守指定张数上限（未指定时最多两张并行）。后台生图任务传 run_in_background=true，运行期间可先写正文；完成后从 cowrite_get_document_info 的 imageJobs.ready 取实际文件路径（按 jobId 核对用途），任务记录缺失时可查一次 job_output，用户叫停时用 job_kill 取消本轮未结束任务。遇到 blocked 按 nextStep 处理，勿猜测路径、探查目录或改动插件环境。'
const importGuide =
  '插图时 payload 只放 source 和 images（填实际文件路径或 "attachment:" 加完整 attachmentId），每图独立一行写 ![说明](image:1)，每张新图只插一次。空稿用 emptyRef 作顶层 targetRef（markdown、replace）；已有标题下插单图用本版 imageAfterRef（image、insert、after）；新章节混排用 appendRef（markdown、insert、after）。写后旧引用失效，以同版本 imageReceipt.inserted 和 localSave.status=saved 确认已保存，遇 STOPPED 或 SAVE_FAILED 立即停写。'

export function writingInstructions({
  scene,
  resume,
  images,
  materials,
  noPictures,
  noGeneration,
  awaitApproval,
  unanswered,
  imageLimit,
  stopOnly,
}) {
  if (stopOnly && !scene)
    return '用户要求到此停止。不要调用工具，仅简短确认停下，不再追问或继续修改。'
  const lines = []
  if (scene) {
    const { name, outline } = scenes[scene]
    lines.push(
      '文档起草 · ' + name + '。' + outline,
      '若只想讨论就先讨论，信息足够直接写。以用户提供的内容为准，不编造事实；缺少动笔必需的信息时只问一个简短问题，不创建文档。',
      '只在当前会话用 cowrite 工具写正文，不另存工作区文件。先调用 cowrite_get_document_info({})。cowrite_write_content 依次输出 documentToken、targetRef、唯一的 operationId、type:"markdown" 和操作字段，最后输出 payload:{source:"…"}。',
      resume
        ? '先调用 cowrite_read_content({source:"document"}) 阅读现稿，保留用户的编辑，只在末尾补写缺少的内容，不重复开头。末行停在半句或半行时，先读取该末行，用 type:"text"、operation:"replace" 写回「原有文字 + 补完的后半句」，原有文字一字不改，再继续追加。'
        : '空稿使用 emptyRef 作为顶层 targetRef，operation:"replace"。首次只提交标题和简短完整的开头（封面就绪可一并放在标题下），短文可一次写完。已有正文不可覆盖，起草只从末尾追加。',
      '长稿分成少量完整章节追加，表格或代码块一次写完，末尾不附空行。回执或目录有 appendRef 时直接作为下次 targetRef（operation:"insert", placement:"after"）；没有时读取当前末行 {line: lineCount - 1, revision}。遇到停止、拒绝授权或保存失败立即停写。',
      TABLE_GUIDE_FULL,
    )
  }
  if (unanswered) lines.push(notConfirmed)
  else if (awaitApproval) lines.push(waitApproval)
  else if (images)
    lines.push(
      imagesStart,
      noGeneration
        ? '只用获准的已有图片，不运行生成工具。若指定的附件或素材不存在，只向用户询问该文件，不探查其他目录、不留占位。'
        : generate,
      importGuide,
    )
  if (images && !noGeneration && imageLimit)
    lines.push('用户本轮指定的生成上限为 ' + imageLimit + ' 张，已完成的任务也计入。')
  if (materials) lines.push('只整理已有材料，不联网查询，不添加未经提供的事实。')
  if (noPictures && scene) lines.push('按要求只写文字，不生成或插入图片。')
  return lines.join('\n')
}

function sandboxMode(ctx, session) {
  try {
    return ctx.get?.('sandboxPolicy')?.resolve({ session })?.mode
  } catch {
    return undefined
  }
}

// A connection may precede the first visible tab. Until its exact prompt
// has been claimed, a parked editor is invisible to unrelated chat turns.
export function writingTask(send, preview, parked, jobs, abortWrite) {
  let task, imageTurn, claimed, backgroundTurn, checked, feedbackTurn, told
  function notify(state, extra) {
    send({ kind: 'writing', requestId: task.requestId, turn: task.turn, state, ...extra })
  }
  function progress(phase, turn) {
    // In ordinary chat the guided draft card is absent. Send only state
    // and counts to the panel which owns the file, never a job id or path.
    if (turn && imageTurn === turn && !task && !parked && phase && phase !== 'research') {
      if (phase !== 'stopped' && jobs.stopped(turn)) return
      feedbackTurn = turn
      send({
        kind: 'imageProgress',
        turn,
        phase,
        running: jobs.status(turn)?.running.length ?? 0,
      })
      return
    }
    if (!phase || !task?.turn || turn !== task.turn || phase === task.phase) return
    task.phase = phase
    notify('progress', { phase })
  }
  function finish(state) {
    if (!task) return
    if (task.turn && state !== 'completed') preview.stop(undefined, task.turn)
    notify(state)
    task = undefined
  }
  return {
    progress,
    drafting: (turn) => !!turn && task?.turn === turn,
    supplementing: (turn) =>
      !!turn && !task && !parked && imageTurn === turn && !jobs.stopped(turn),
    checkedImages(turn, allowed) {
      if (turn && (imageTurn === turn || (task?.turn === turn && task.images)))
        checked = { turn, allowed }
    },
    // A tool guard can only decline a call. It cannot bypass DSH approval,
    // the shell sandbox, or the per-file import prompt. Ordinary chat and
    // jobs belonging to other sessions are never subject to a draft.
    guard(turn, name, args, callId) {
      const drafting = !!turn && task?.turn === turn && task.images
      const request = turn && claimed?.turn === turn ? claimed : undefined
      if (name === 'bash' && imageCommand(args)) {
        if (request?.awaitApproval || request?.unanswered || request?.questions?.size)
          return 'IMAGE_CONSENT: 本轮未获生成确认，保持原图，不再请求或重试。'
        if (request?.noPictures || request?.noGeneration)
          return 'IMAGE_STOPPED: 本轮不生成图片，请勿重试。'
      }
      if (!drafting && !(turn && (imageTurn === turn || request?.images))) return
      if (
        name === 'plugin_manager' &&
        /^(?:enable|disable|start|stop|install|uninstall|update|reload|restart)$/.test(
          args?.action,
        )
      )
        return 'WRITING_ONLY: 图文起草不维护插件。请保留文稿，说明无法完成的部分。'
      if (name !== 'bash' || typeof args?.command !== 'string') return
      const cmd = args.command.trim()
      if (
        /^(?:(?:npm|tnpm|pnpm|yarn)\s+(?:run\s+)?(?:build|install|publish)|node\s+(?:\.\/)?build\.m?js|dsh\s+plugin\s+(?:enable|disable|install|update|restart))\b/.test(
          cmd,
        )
      )
        return 'WRITING_ONLY: 图文起草不构建、安装或重启程序。请保留文稿，说明无法完成的部分。'
      if (
        !/^(?:agy(?:\s|$)|(?:which|type|command\s+-v)\s+agy\b|mkdir\s+[^;&|\n]+&&\s*agy\b)/.test(
          cmd,
        )
      )
        return
      if (
        jobs.stopped(turn) ||
        (claimed?.turn === turn && (claimed.noGeneration || claimed.noPictures))
      )
        return 'IMAGE_STOPPED: 本轮不生成图片，请勿重试。'
      if (checked?.turn !== turn)
        return 'IMAGE_CHECK: 先单独调用 cowrite_get_document_info，确认允许导入再处理获准的配图。'
      if (!checked.allowed)
        return 'IMAGE_UNAVAILABLE: 文档不支持导入，停止生图，说明原因，不要改动环境。'
      const state = jobs.status(turn)
      if (state?.blocked.length)
        return 'IMAGE_BLOCKED: 本轮已有失败，不再启动生成，按 imageJobs.blocked 处理。'
      if (!imageCommand(args) || args.run_in_background !== true)
        return 'IMAGE_COMMAND: 只运行单条获准的后台生图命令，填写 run_in_background=true，勿探查、建目录或拼接命令。'
      if (jobs.occupied(turn, callId) >= 2)
        return 'IMAGE_RUNNING: 已有两幅正在生成，先处理现有任务，不重复启动。'
      if (request?.imageLimit && jobs.submitted(turn, callId) >= request.imageLimit)
        return 'IMAGE_LIMIT: 已提交用户指定的全部张数。只处理现有结果，不再生成。'
    },
    stopImages(turn) {
      jobs.stop(turn)
      if (feedbackTurn === turn) progress('stopped', turn)
    },
    cancelImages(turn) {
      if (!turn || feedbackTurn !== turn || imageTurn !== turn || task || parked) return false
      this.stopImages(turn)
      return true
    },
    imagesStopped: jobs.stopped,
    awaitingApproval: (turn) =>
      !!turn &&
      claimed?.turn === turn &&
      !!(claimed.awaitApproval || claimed.unanswered || claimed.questions?.size),
    releaseImages: jobs.clear,
    imageStatus: jobs.status,
    imageSubmissions: jobs.submitted,
    imported: jobs.imported,
    inserted: jobs.inserted,
    imageHint(turn, ctx, session) {
      if (!turn || (imageTurn !== turn && !(task?.turn === turn && task.images))) return
      if (jobs.stopped(turn)) return '本轮配图已停止，不再启动或导入，请等待用户下一轮指令。'
      if (claimed?.turn === turn && claimed.unanswered) return notConfirmed
      if (this.awaitingApproval(turn)) return waitApproval
      if (jobs.applied(turn))
        return '本轮已生成并插入的图片已保存。核对已有回执，勿重复插入或擅自增加生成数量。'
      if (claimed?.turn === turn && claimed.noGeneration)
        return '只用用户指定素材，不生成新图。'
      if (sandboxMode(ctx, session) === 'read-only')
        return '本轮命令沙箱只读，无法生成本机图片。不执行命令，改用用户提供的图片，或在回复中说明需要输出权限。'
      return '优先使用指定素材；获准后台生图时设置 "run_in_background":true（只回复本机图片的实际绝对路径），完成后从 imageJobs.ready 取路径直接导入，命令被拒即停，勿探查目录或改动环境。'
    },
    event({ type, data }) {
      const images = (task?.turn === data.turn && task?.images) || imageTurn === data.turn
      if (
        images &&
        claimed?.turn === data.turn &&
        type === 'tool/call' &&
        data.name === 'ask_user_question' &&
        data.callId
      ) {
        const questions = generationQuestions(data.arguments)
        if (questions.length) {
          claimed.questions ??= new Map()
          claimed.questions.set(data.callId, questions)
        }
      }
      if (type === 'tool/result' && claimed?.questions?.size) {
        const key = data.message?.toolCallId ?? data.callId
        const questions = claimed.questions.get(key)
        if (questions) {
          const answer = !data.error && generationAnswer(data.message, questions)
          if (!answer) claimed.unanswered = true
          else if (Number.isFinite(answer.limit))
            claimed.imageLimit = Math.min(answer.limit, claimed.imageLimit ?? Infinity)
          claimed.questions.delete(key)
        }
      }
      const phase = jobs.event(type, data, images)
      if (typeof phase === 'string') progress(phase, data.turn)
      else if (phase) progress(phase.phase, phase.turn)
      if (type === 'turn/end') {
        if (feedbackTurn && feedbackTurn === data.turn) {
          progress(data.reason?.kind === 'completed' ? 'completed' : 'stopped', data.turn)
          feedbackTurn = undefined
        }
        if (data.turn && data.reason?.kind !== 'completed') abortWrite(data.turn)
        if (checked?.turn === data.turn) checked = undefined
        if (claimed?.turn === data.turn) claimed = undefined
        if (imageTurn === data.turn) imageTurn = undefined
        if (task?.turn && task.turn === data.turn) finish(data.reason.kind)
        if (data.turn && told === data.turn) {
          told = undefined
          send({ kind: 'turn', phase: 'end', turn: data.turn, reason: data.reason?.kind })
        }
      }
    },
    arm({ requestId, scene, resume, images }) {
      if (
        task ||
        typeof scene !== 'string' ||
        !Object.hasOwn(scenes, scene) ||
        typeof requestId !== 'string' ||
        !requestId.trim() ||
        requestId.length > 200
      )
        return false
      task = { requestId, scene, resume: resume === true, images: images === true }
      return true
    },
    claim(message, turn) {
      if (
        message.source?.kind &&
        message.source.kind !== 'user' &&
        turn !== task?.turn &&
        turn !== claimed?.turn
      )
        backgroundTurn = turn
      if (
        message.source?.kind === 'user' &&
        (!parked || task?.requestId === message.source.rpcId)
      ) {
        backgroundTurn = undefined
        claimed = { turn, hasText: !!message.content?.length, ...intentOf(message) }
        if (claimed.images) imageTurn = turn
        // The panel names an edit after the words that asked for it. They stay
        // between this session's chat and its own document.
        told = turn
        send({
          kind: 'turn',
          phase: 'start',
          turn,
          text: wordsOf(message).slice(0, 400),
          ...(task && message.source.rpcId === task.requestId ? { guided: true } : {}),
        })
      }
      if (
        !task ||
        task.turn ||
        message.source?.kind !== 'user' ||
        message.source.rpcId !== task.requestId
      )
        return
      task.turn = turn
      const intent = intentOf(message)
      task.images = !intent.noPictures && (task.images || intent.images)
      if (task.images) imageTurn = turn
      notify('started')
    },
    discard(message) {
      if (
        task &&
        !task.turn &&
        message.source?.kind === 'user' &&
        message.source.rpcId === task.requestId
      )
        finish('aborted')
    },
    cancel(requestId) {
      if (task && task.requestId === requestId) {
        jobs.stop(task.turn)
        if (task.turn) abortWrite(task.turn)
        finish('aborted')
      }
    },
    dispose() {
      abortWrite()
      jobs.stop(task?.turn ?? imageTurn)
      if (feedbackTurn) progress('stopped', feedbackTurn)
      feedbackTurn = undefined
      jobs.clear()
      claimed = imageTurn = undefined
      finish('interrupted')
    },
    reveal() {
      parked = false
    },
    available() {
      return !parked || !!task?.turn
    },
    text(ctx, session) {
      if (parked && !task?.turn) return ''
      const boundary = ctx.agents.turnBoundaryOf(session)
      if (
        boundary.lastTurn === backgroundTurn ||
        boundary.openTurnStartSeq == null ||
        (task && boundary.lastTurn !== task.turn)
      )
        return ''
      // Prompt assembly precedes materialization in some DSH turns. The
      // claimed input is the authority; later system reminders are not.
      const user = session
        .deriveMessages?.()
        .findLast((m) => m.role === 'user' && (!m.source?.kind || m.source.kind === 'user'))
      const intent =
        claimed?.turn === boundary.lastTurn && claimed.hasText ? claimed : intentOf(user)
      if (claimed?.turn === boundary.lastTurn && !claimed.hasText && user)
        Object.assign(claimed, intent, { hasText: true })
      if (jobs.stopped(boundary.lastTurn))
        return '当前写入已停止，不再启动、导入或补写，请仅说明已完成部分并等待下一轮。'
      if (intent.images) imageTurn = boundary.lastTurn
      let guidance = writingInstructions({
        ...task,
        ...intent,
        images: !intent.noPictures && (intent.images || task?.images),
        awaitApproval: this.awaitingApproval(boundary.lastTurn) || intent.awaitApproval,
        unanswered: claimed?.turn === boundary.lastTurn && claimed.unanswered,
        noGeneration: this.awaitingApproval(boundary.lastTurn) || intent.noGeneration,
      })
      const state = jobs.status(boundary.lastTurn)
      const submitted = jobs.submitted(boundary.lastTurn)
      if (submitted >= 2 && !intent.noPictures && !intent.noGeneration)
        guidance +=
          '\n本轮已提交 ' +
          submitted +
          ' 个配图任务，含已结束的。用户未明确要求更多图时只处理现有任务，不再发起生成。'
      if (state?.ready.length)
        guidance +=
          '\n有新图已经就绪。下一步用 cowrite_get_document_info 取实际 path，按位置插入或随新章节追加，不要重复生成或探查目录。'
      else if (state?.blocked.length)
        guidance +=
          '\n有配图未成功，按 imageJobs.blocked 的 nextStep 处理，不再启动生成。其他图片成功则继续使用。'
      else if (state?.running.length)
        guidance +=
          '\n仍有图片在后台生成，可先继续撰写正文，稍后通过 cowrite_get_document_info 查看就绪结果。'
      return guidance
    },
  }
}

export function registerWritingPrompt(ctx, live) {
  const forSession = (session) => live.get(session?.id)?.writing
  ctx.tools?.guard?.(({ agent, name, arguments: args, parent, host, callId }) => {
    if (parent || host || (name !== 'bash' && name !== 'plugin_manager')) return
    const session = agent?.session
    const writing = forSession(session)
    if (!writing) return
    const boundary = ctx.agents.turnBoundaryOf(session)
    if (boundary.openTurnStartSeq != null)
      return writing.guard(boundary.lastTurn, name, args, callId)
  })
  ctx.systemPrompt?.section({
    name: 'dsh-cowrite:writing',
    order: 505,
    interpolate: false,
    text: ({ session }) => forSession(session)?.text(ctx, session) ?? '',
  })
  ctx.on(
    'agent/inbox/claimed',
    ({ agent, message, turn }) => forSession(agent.session)?.claim(message, turn),
    { global: true },
  )
  ctx.on(
    'agent/inbox/discarded',
    ({ agent, message }) => forSession(agent.session)?.discard(message),
    { global: true },
  )
  ctx.on(
    'session/event',
    (session, event) => {
      if (
        ['tool/call', 'tool/result', 'job/registered', 'job/settled', 'turn/end'].includes(
          event.type,
        )
      )
        forSession(session)?.event(event)
    },
    { global: true },
  )
}
