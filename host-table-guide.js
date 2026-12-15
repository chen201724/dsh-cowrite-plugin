// Shared table authoring guidance for guided drafting, main-chat tools and
// in-document discussions. Kept static so system prompts remain cacheable.
export const TABLE_GUIDE_FULL = [
  '自主新建表格时优先用 YMD HTML 表格（不用 Markdown 管道表），使标题行属性与表头配色持久生效并适配窄栏：',
  '- 根标签写 rowHead="true" fitWidth="true"（首列亦为维度标题时加 colHead="true"），直接写 <tr>，不套 <thead>/<tbody>，首行用 <th>，所有属性值必须带双引号。',
  '- 表头配色写在 <table> 的 headBg、headColor 属性（低饱和浅色，严禁深底白字，不必在每个 <th> 重复写行内 backgroundColor）：默认（通用/技术/需求/对比表）用浅蓝 headBg="#d9eafc" headColor="#00346b"；周报/复盘/进度/日程/旅行用浅绿 headBg="#e8f7cf" headColor="#2a4200"；清单/极简风省略 headBg/headColor 走默认浅灰（仅写 rowHead="true" fitWidth="true"）；风险/告警/重点对照可选浅红 headBg="#fbe4e7" headColor="#70000d"。',
  '- HTML 单元格内禁用 **粗体**、[文字](url) 等 Markdown 语法，改用 <strong>、<a href="...">、<br>；状态列可用 <p><label-card label="完成" colorIndex="2" /></p>。',
  '- 示例：<table rowHead="true" fitWidth="true" headBg="#d9eafc" headColor="#00346b"><tr><th>项目</th><th>负责人</th><th>状态</th></tr><tr><td>索引分块</td><td>林川</td><td><p><label-card label="完成" colorIndex="2" /></p></td></tr></table>',
  '- 仅 AI 自主新建表格时使用；若用户已提供 Markdown 管道表并要求原样写入或保留对齐，或修改已有表格时，务必保持原表格语法不变。',
].join('\n')

export const TABLE_GUIDE_COMPACT =
  '自主新建表格时优先用 YMD HTML 表格（不用管道表）：根标签带 rowHead="true" fitWidth="true"（首列亦为标题加 colHead="true"），直接写 <tr> 不套 <thead>/<tbody>，首行用 <th>，属性值均带双引号；默认浅蓝表头 headBg="#d9eafc" headColor="#00346b"（周报/复盘/进度/日程/旅行用浅绿 headBg="#e8f7cf" headColor="#2a4200"，清单/极简风可省略走默认浅灰，风险/告警可选浅红 headBg="#fbe4e7" headColor="#70000d"，严禁深底白字），如 <table rowHead="true" fitWidth="true" headBg="#d9eafc" headColor="#00346b"><tr><th>列1</th><th>列2</th></tr><tr><td>值1</td><td>值2</td></tr></table>。HTML 格内禁用 **粗体**、[文字](url) 等 Markdown 语法，改用 <strong>、<a href="...">、<br>。仅 AI 自主新建表格时使用；用户已提供管道表要求原样写入/保留对齐，或修改已有表格时，务必保持原表格语法不变。'
