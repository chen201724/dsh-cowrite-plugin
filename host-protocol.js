// Bump only when a cached panel can no longer safely execute the host tools.
// DSH can replace either half of a linked plugin first.
// v4 keeps reads made with rowSource.line local to the displayed record.
// Import is negotiated separately: a version alone never grants file access.
export const toolProtocol = 4
export const noImageImport =
  'IMAGE_IMPORT_UNAVAILABLE: 当前文档连接未提供图片导入。停止生图和插图，不重试、不维护环境。请用户保存后重开文档，并确认两端使用同一完整版本。'

// The SDK returns a changed flag for writes, but a status for delete/undo.
export function changedDocument(result) {
  return (
    !!result &&
    !result.replayed &&
    result.changed !== false &&
    (result.changed === true || result.status === 'deleted' || result.status === 'undone')
  )
}
