// Observe DSH's own job lifecycle. Never run a command, consume output,
// infer ownership from a label or stop work belonging to another turn.
export function imageCommand(value) {
  try {
    const { command } = typeof value === 'string' ? JSON.parse(value) : value
    if (typeof command !== 'string' || command.length > 16384) return false
    return /^\s*agy\s+(?:(?:--disable-slash-commands|--print-timeout [0-9]+s|--output-format (?:text|json))\s+)*(?:-p|--prompt)\s+(?:'[^'\r\n]+'|"[^"\\$`\r\n]+")\s*$/.test(
      command,
    )
  } catch {
    return false
  }
}

const blocked = {
  START_BLOCKED: '本轮生图任务未能启动，请说明授权或启动原因，勿重复提交。',
  ALREADY_INSERTED: '同一生成文件已在本轮插入并保存，请勿重复插入。',
  LOGIN_REQUIRED: '请用户先在本机登录生图工具，登录前停止生成。',
  OUTPUT_DENIED: '请用户确认生图输出目录的写入权限，勿修改环境或重复启动。',
  GENERATION_FAILED: '后台生图任务未成功，不自动重启，请查看后台任务详情。',
  RESULT_UNAVAILABLE: '未取得唯一的本机图片路径，可查看一次该 job_id 的 job_output，勿猜测路径。',
}

// A job result is only a reported path. File access, type, byte limits and
// approval are still enforced by loadImages on each actual import.
function output(service, id, owner, event) {
  const fail = (code) => ({ jobId: id, code, nextStep: blocked[code] })
  try {
    const jobs = service?.()
    const job = jobs.get(id, owner)
    if (job?.owner !== owner || job.kind !== 'bash') return fail('RESULT_UNAVAILABLE')
    const { chunks, lossy } = jobs.readAt(id, 0, owner)
    if (lossy || chunks.some((c) => c.gapBefore)) return fail('RESULT_UNAVAILABLE')
    const stdout = chunks
      .filter((c) => !c.channel || c.channel === 'stdout')
      .map((c) => c.text)
      .join('')
    const messages = chunks
      .filter((c) => c.channel !== 'log')
      .map((c) => c.text)
      .join('')
    if (
      /permission denied|operation not permitted|read-only file system|无权写入|没有写入权限/i.test(
        messages,
      )
    )
      return fail('OUTPUT_DENIED')
    const successful =
      event.status === 'completed' &&
      job.status === 'completed' &&
      event.producerReported !== false &&
      (job.exitCode ?? event.exitCode ?? 0) === 0
    // A log about a transient refresh failure must not override real output.
    let response = stdout.trim()
    if (response.startsWith('{')) {
      try {
        response = JSON.parse(response).response
      } catch {
        response = ''
      }
    }
    if (successful && typeof response === 'string' && response.length < 16384) {
      const paths = new Set(
        response
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(
            (line) =>
              /^\/(?!\/)[^\\<>"|\x00-\x1F]{1,1024}\.(?:png|jpe?g|webp)$/i.test(line) &&
              !line.split('/').some((part) => part === '..' || part === '.'),
          ),
      )
      if (paths.size === 1) return { jobId: id, path: [...paths][0] }
    }
    if (/not logged in|please (?:sign|log) in|未登录|请先登录/i.test(messages))
      return fail('LOGIN_REQUIRED')
    return fail(successful ? 'RESULT_UNAVAILABLE' : 'GENERATION_FAILED')
  } catch {
    return fail('RESULT_UNAVAILABLE')
  }
}

export function imageJobs(owner, service) {
  const calls = new Map()
  // A stop may precede DSH registering the root job. Retain only the
  // bounded call ids for the original dispatch window, never arguments.
  const lateStops = new Map()
  const running = new Map()
  const finished = new Map()
  // Retained outputs are bounded. Accounting cannot shrink when a result
  // is consumed or evicted. Count registered jobs, never preflight errors.
  const launches = new Map()
  const stopped = new Set()
  const failedStarts = new Set()

  function status(turn) {
    if (!turn || stopped.has(turn)) return
    const result = { ready: [], running: [], blocked: [] }
    for (const [id, work] of running)
      if (work.turn === turn && !work.stopped) result.running.push(id)
    if (failedStarts.has(turn))
      result.blocked.push({ code: 'START_BLOCKED', nextStep: blocked.START_BLOCKED })
    const seen = new Set()
    for (const work of finished.values()) {
      if (work.turn !== turn || work.stopped || work.used) continue
      if (!work.result.path) result.blocked.push(work.result)
      else if (!seen.has(work.result.path)) {
        seen.add(work.result.path)
        result.ready.push(work.result)
      }
    }
    if (result.ready.length || result.running.length || result.blocked.length) return result
  }
  function imported(turn, paths, result) {
    const receipt = result?.imageReceipt
    if (
      !turn ||
      !paths?.length ||
      !receipt ||
      !Number.isSafeInteger(receipt.inserted) ||
      receipt.inserted < paths.length ||
      receipt.revision !== result.revision ||
      result.localSave?.status !== 'saved' ||
      result.localSave.revision !== result.revision ||
      result.replayed
    )
      return
    for (const work of finished.values())
      if (work.turn === turn && paths.includes(work.result.path)) {
        work.used = true
        work.operationId = result.operationId
      }
  }
  function inserted(turn, paths, operationId) {
    if (!turn || !Array.isArray(paths)) return false
    for (const work of finished.values())
      if (
        work.turn === turn &&
        work.used &&
        paths.includes(work.result.path) &&
        work.operationId &&
        work.operationId !== operationId
      )
        return true
    return false
  }
  function clear(turn) {
    if (turn) launches.delete(turn)
    else launches.clear()
    for (const [id, work] of calls)
      if (work.stopped && (!turn || turn === work.turn)) {
        if (lateStops.size >= 32) lateStops.delete(lateStops.keys().next().value)
        lateStops.set(id, { turn: work.turn, until: Date.now() + 120000 })
      }
    for (const state of [stopped, failedStarts]) {
      if (turn) state.delete(turn)
      else state.clear()
    }
    for (const map of [calls, running, finished])
      for (const [id, work] of map) if (!turn || work.turn === turn) map.delete(id)
  }
  function cancel(id, work) {
    if (work.requested) return
    try {
      const jobs = service?.()
      const job = jobs?.get(id, owner)
      if (job?.owner !== owner || job.kind !== 'bash' || job.status !== 'running') return
      work.requested = jobs.kill(id, owner, '用户已停止本次配图') === 'requested'
    } catch {
      // Job controls are optional. A request is not evidence of settlement.
    }
  }
  function stop(turn) {
    if (!turn) return
    stopped.add(turn)
    for (const work of calls.values()) if (work.turn === turn) work.stopped = true
    for (const [id, work] of running)
      if (work.turn === turn) {
        work.stopped = true
        cancel(id, work)
      }
    for (const work of finished.values()) if (work.turn === turn) work.stopped = true
  }
  function pending(turn, callId) {
    let count = 0
    // A model can issue several tool/call events in one step. Count only
    // earlier invocations when checking one of those pending launches.
    for (const [id, work] of calls) {
      if (id === callId) break
      if (work.turn === turn && !work.stopped) count++
    }
    return count
  }
  function occupied(turn, callId) {
    let count = pending(turn, callId)
    for (const work of running.values()) if (work.turn === turn && !work.stopped) count++
    return count
  }
  function event(type, data, images) {
    if (!data) return
    if (type === 'tool/call') {
      lateStops.delete(data.callId)
      if (data.name === 'web_search' || data.name === 'web_fetch') return 'research'
      if (data.name === 'job_output') {
        try {
          const id = JSON.parse(data.arguments).job_id
          if (!stopped.has(data.turn) && running.get(id)?.turn === data.turn) return 'waiting'
        } catch {
          // Invalid arguments are handled by DSH.
        }
      }
      if (images && data.callId && data.name === 'bash' && imageCommand(data.arguments)) {
        if (calls.size >= 32) calls.delete(calls.keys().next().value)
        const cancelled = stopped.has(data.turn)
        calls.set(data.callId, { turn: data.turn, stopped: cancelled })
        if (!cancelled) return 'generation'
      }
    } else if (type === 'tool/result') {
      const id = data.message?.toolCallId ?? data.callId
      const work = calls.get(id)
      calls.delete(id)
      if (work && !work.stopped && (data.message?.isError || data.error)) {
        const text = data.message?.content?.find?.((b) => b.type === 'text')?.text
        // These own preflight errors do not represent a launch or a
        // permission decision. Keep the next, corrected request possible.
        if (/^(?:Error: )?IMAGE_(?:CHECK|COMMAND|RUNNING|LIMIT|CONSENT):/.test(text)) return
        failedStarts.add(work.turn)
        return { phase: 'blocked', turn: work.turn }
      }
    } else if (type === 'job/registered' && data.owner === owner && data.kind === 'bash') {
      const link = data.toolCall
      if (!link?.callId || link.callId !== link.rootCallId || !data.jobId) return
      const late = lateStops.get(link.callId)
      if (late) {
        lateStops.delete(link.callId)
        if (late.until >= Date.now() && (data.turn == null || data.turn === late.turn))
          cancel(data.jobId, late)
        return
      }
      const work = calls.get(link?.callId)
      if (!work || (data.turn != null && data.turn !== work.turn)) return
      calls.delete(link.callId)
      running.set(data.jobId, work)
      launches.set(work.turn, (launches.get(work.turn) ?? 0) + 1)
      if (work.stopped) cancel(data.jobId, work)
      else return { phase: 'rendering', turn: work.turn }
    } else if (type === 'job/settled' && data.owner === owner) {
      const work = running.get(data.jobId)
      if (!work) return
      running.delete(data.jobId)
      if (work.stopped) return
      if (finished.size >= 32) finished.delete(finished.keys().next().value)
      work.result = output(service, data.jobId, owner, data)
      if (
        work.result.path &&
        [...finished.values()].some(
          (prior) =>
            prior.turn === work.turn && prior.used && prior.result.path === work.result.path,
        )
      )
        work.result = {
          jobId: data.jobId,
          code: 'ALREADY_INSERTED',
          nextStep: blocked.ALREADY_INSERTED,
        }
      finished.set(data.jobId, work)
      return { phase: work.result.path ? 'ready' : 'blocked', turn: work.turn }
    } else if (type === 'turn/end') {
      if (data.reason?.kind !== 'completed') stop(data.turn)
      clear(data.turn)
    }
  }
  return {
    event,
    stop,
    stopped: (turn) => stopped.has(turn),
    occupied,
    submitted: (turn, callId) => (launches.get(turn) ?? 0) + pending(turn, callId),
    status,
    imported,
    inserted,
    clear,
    applied: (turn) => [...finished.values()].some((work) => work.turn === turn && work.used),
  }
}
