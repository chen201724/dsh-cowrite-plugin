import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import { maxImages, maxImageBytes, raster } from './host-image-format.js'

const tooLarge = 'TOO_LARGE: 每次最多导入 8 张图片，合计不超过 16 MiB，请分次插入。'
const invalidPath =
  'INVALID_IMAGE: 请提供工作区内图片的相对路径、本机图片的绝对路径或当前会话的图片附件。'
const missing =
  'INVALID_IMAGE: 未找到本会话的图片附件，请从 cowrite_get_document_info 的 imageAttachments 核对 attachmentId。'

// Only the session's own committed image blocks can authorize attachment reads.
// Keep filenames, chat text and image bytes out of the document outline.
function sessionImages(session) {
  const refs = new Map()
  for (const message of session.deriveMessages?.() ?? []) {
    if (message.role !== 'user' && message.role !== 'tool') continue
    for (const block of message.content ?? []) {
      const ref = block.type === 'image' && block.attachment
      if (ref?.attachmentId) {
        refs.delete(ref.attachmentId)
        refs.set(ref.attachmentId, ref)
      }
    }
  }
  return refs
}

export function imageAttachments(session) {
  return Array.from(sessionImages(session).values())
    .slice(-maxImages)
    .map(({ attachmentId, width, height }) => ({ attachmentId, width, height }))
}

// A relative path never grants access outside the working directory, including
// through a symlink. Explicit absolute paths can be approved once by DSH.
async function localFiles(ctx, exec, inputs, signal) {
  const { agent, callId } = exec
  const dir = ctx.get('workingDirectory')
  const fs = ctx.get('fs')
  const readers = new Map()
  const outside = new Set()
  try {
    if (!dir || !fs || exec.host || dir.host(agent.session)) throw Error(invalidPath)
    const cwd = await dir.ensure(agent, signal)
    const root = await fs.resolve(cwd, { signal })
    for (const input of inputs) {
      if (
        /[:\\]|^\/\/|(?:^|\/)\.\.(?:\/|$)/.test(input) ||
        !/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(input)
      )
        throw Error(invalidPath)
      const path = input.startsWith('~/') ? homedir() + input.slice(1) : input
      const file = await fs.resolve(path, { cwd, signal })
      const resolved = fs.processPath(file)
      if (!fs.contains(root, file)) {
        if (!isAbsolute(path)) throw Error(invalidPath)
        if (/[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/.test(resolved))
          throw Error(invalidPath)
        outside.add(resolved)
      }
      readers.set(input, async (remaining) => {
        // A symlink may have changed while the user was reviewing the batch.
        const current = await fs.resolve(path, { cwd, signal })
        if (
          fs.processPath(current) !== resolved ||
          (await fs.stat(current, signal))?.type !== 'file'
        )
          throw Error(invalidPath)
        return fs.readBytes(current, signal, remaining)
      })
    }
  } catch {
    signal.throwIfAborted()
    throw Error(invalidPath)
  }
  if (outside.size) {
    const approval = ctx.get('approval')
    const outcome = await approval
      ?.request({
        agent,
        callId,
        toolName: 'cowrite_write_content',
        reason:
          '读取以下工作区外的本机图片，并将副本保存到当前文档？\n' + [...outside].join('\n'),
        signal,
      })
      .catch(() => 'unavailable')
    signal.throwIfAborted()
    if (outcome !== 'allowed-once')
      throw Error('STOPPED: 未获准读取工作区外的图片，未写入。请等待用户指令，不要换路径重试。')
  }
  return readers
}

// Only the arguments of the live tool call can supply paths or attachment IDs.
export async function loadImages(ctx, exec, images, signal = exec.signal) {
  if (!Array.isArray(images) || !images.length || images.length > maxImages)
    throw Error(tooLarge)
  signal.throwIfAborted()
  if (
    images.some(
      (input) =>
        typeof input !== 'string' ||
        !input.trim() ||
        input.length > 4096 ||
        /[\x00-\x1f]/.test(input),
    )
  )
    throw Error(invalidPath)
  const paths = images.filter((input) => !input.startsWith('attachment:'))
  const files = paths.length ? await localFiles(ctx, exec, paths, signal) : new Map()
  const refs = paths.length < images.length ? sessionImages(exec.agent.session) : undefined
  let remaining = maxImageBytes
  const encoded = []
  for (const input of images) {
    signal.throwIfAborted()
    const read = files.get(input)
    const ref = read ? undefined : refs.get(input.slice('attachment:'.length))
    if (!read && !ref) throw Error(missing)
    if (ref?.bytes > remaining) throw Error(tooLarge)
    let data
    try {
      data = read
        ? await read(remaining)
        : (await ctx.get('attachments').readImage(ref, signal)).data
    } catch (error) {
      signal.throwIfAborted()
      if (error?.code === 'FS_TOO_LARGE') throw Error(tooLarge)
      throw Error(read ? invalidPath : missing)
    }
    signal.throwIfAborted()
    remaining -= data.byteLength
    if (remaining < 0) throw Error(tooLarge)
    if (!raster(data))
      throw Error('INVALID_IMAGE: 第 ' + (encoded.length + 1) + ' 张不是支持的图片。')
    encoded.push(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('base64'))
  }
  return encoded
}
