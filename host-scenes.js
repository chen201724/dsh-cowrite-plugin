// Describing a picture or editing its caption is not an illustration
// request. Keep a separate request in the same message ("..., 再配图").
function pictureInstructions(text) {
  const editorial =
    /转述|复述|翻译|解释|提到|原样复制|改成|改为|换成|替换|改名|重命名|润色|校对|错别字|(?:插图|配图)(?:说明|格式|图注|保持不变|保留原样)/i
  if (!editorial.test(text)) return text
  return text
    .replace(/“[^”\n]*”|「[^」\n]*」|"[^"\n]*"|`[^`\n]*`/g, ' ')
    .split(/[，,。；;！!？?\n]|并(?=生成|配图|补图)/)
    .filter((part) => !editorial.test(part))
    .join('，')
}

function awaitsPictureApproval(text) {
  return (
    /(?:(?:等到?|待|须经|需经|先由|先让|给|未经)我|我(?:需要|要)?先)(?:本人|明确)?(?:确认|同意|批准|点头|说可以)(?=$|[，,。！!？?；;\s]|后|再|才|构图|画面|风格|方案|草图)/.test(
      text,
    ) || /我(?:确认|同意|批准)(?:构图|画面|风格|方案|草图)?(?:之)?后[，,\s]*(?:再|才)/.test(text)
  )
}

function pictureCount(value) {
  if (/^\d+$/.test(value)) return Number(value)
  const digits = '零一二三四五六七八九'
  const n = value.replace('两', '二')
  if (n.length === 1 && n !== '十') return digits.indexOf(n)
  const match = /^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/.exec(n)
  if (match) return (digits.indexOf(match[1]) || 1) * 10 + digits.indexOf(match[2])
}

// Accept only an unambiguous generation count or overall picture cap.
// Never infer a budget by adding up subjects or multiplying batches.
function pictureLimit(text) {
  const limits = [],
    requests = []
  for (const clause of text.split(/[，,。；;！!？?\n]/)) {
    const part = clause.replace(/\s+/g, '')
    const match = /([一二两三四五六七八九十\d]{1,16})[张幅]/.exec(part)
    if (!match) continue
    const before = part.slice(0, match.index)
    if (
      /每[天日批次张幅章节个]|分批|各|第[一二两三四五六七八九十\d]+[天日批次张幅章节]/.test(
        before,
      ) ||
      /(?:已经?|上次|此前|刚才|先)(?:用[^，,。；;\n]{1,10})?(?:生成|画|绘制|配图)$/i.test(before)
    )
      continue
    const generate =
      /(?:生成|绘制|(?<!插)画|生图)(?:图片|插画|插图|配图|图像)?$/.exec(before) ||
      (/(?:插画|插图|封面)/.test(part) ? /(?:配|补)$/.exec(before) : null)
    const overall =
      /(?:总[量数计共]|合计|一共|上限|限额|最多|至多|不超过|仅限|只[配需要许准])(?:为|是)?$/.exec(
        before.slice(0, generate?.index),
      )
    const total =
      overall &&
      (/图|插画|封面|照片|生成|全篇|全文/.test(part) ||
        (overall.index === 0 && part.endsWith(match[0])))
    if (!generate && !total) continue
    const count = pictureCount(match[1])
    if (!Number.isSafeInteger(count) || count < 1) continue
    if (count === 1 && /(?:和|及|另|再做|、|，|,)\s*[一二两三四五六七八九十\d]+[张幅]/.test(text))
      return
    if (total) limits.push(count)
    else requests.push(count)
  }
  const counts = limits.length ? limits : requests
  if (counts.length === 1) return counts[0]
}

// These hints can narrow a request. They never grant permission to
// search, generate, spend money or read local files.
export function writingIntent(text = '') {
  // Only a stand-alone cancellation is terminal. Quoted text and requests
  // to continue another task must remain ordinary writing instructions.
  const stopOnly =
    text.length <= 120 &&
    /(?:^|[，,。！!\n])\s*(?:请|先|现在|就)?(?:到这(?:里|儿)?|就此)?(?:停下|停笔|停止(?:写作|修改|配图)?|不用继续)(?:吧|了)?(?:[，,。！!\s]*(?:全文|整篇|文稿|原文|内容)?(?:保留原样|不要动|不用改|保持不变|就这样))?[。！!\s]*$/.test(
      text,
    )
  const request = pictureInstructions(text)
  const illustrated =
    /图文|配图|插图|插画|生图|画一|附图|配上图|illustrat(?:e|ed|ion)|with (?:photos|images)/i.test(
      request,
    ) ||
    /生成.{0,10}(?:图|画|封面|照片|幅)|构图.{0,24}(?:生成|开画)/.test(request) ||
    /(?:补|附|放|加|插入|配|嵌入|用|选)(?:上|入)?(?:附件[中里]?的?)?(?:[一两二三四五六七八九十\d]+[张幅])?(?:图|照片|原片)/.test(
      request,
    )
  const noPictures =
    /(?:不要|不用|无需|禁止|不必|不)(?:添加|插入)?(?:任何)?(?:配图|图片|插图|插画|图像)|纯文字|只写文字|no images|text[- ]only/i.test(
      text,
    )
  const images = !stopOnly && !noPictures && illustrated
  const awaitApproval = images && awaitsPictureApproval(request)
  const noGeneration =
    awaitApproval ||
    /(?:不(?:要|用|许|准|必|得)?|别|禁止|无需)(?:再|自行|另外|另行|额外|重新){0,2}(?:通过[^，,。；;\n]{1,12})?(?:生图|生成|画图|绘制)|(?:不(?:要|用)|别|禁止)再?(?:用|使用|调用)\s*(?:生图工具|[a-z][\w-]*)(?=$|[，,。；;！!？?\s]|生成|生图|配图)|生成\s*(?:零|0)\s*[张幅]|do not generate/i.test(
      request,
    ) ||
    /(?:只|仅)(?:用|允许使用|使用)(?![^，,。；;\n]*?(?<!已)(?:生成|绘制|生图))[^，,。；;\n]{0,12}(?:附件|照片|图片|原片)/i.test(
      request,
    )
  const imageLimit = images && (!noGeneration || awaitApproval) ? pictureLimit(request) : undefined
  const materials =
    /(?:只|仅)(?:按|据|用|整理|允许使用|依据|根据|使用|基于)[^。\n]{0,12}(?:素材|材料|资料|附件|原文)|(?:别|不要|禁止|无需|不)(?:联网|上网|查网)|不查资料|do not browse/i.test(
      text,
    )
  return {
    stopOnly,
    noPictures,
    noGeneration,
    materials,
    images,
    ...(awaitApproval ? { awaitApproval } : {}),
    ...(imageLimit ? { imageLimit } : {}),
  }
}

// Examples are opt-in input text. Only the outline belongs in model instructions.
export const scenes = {
  weekly: {
    name: '项目周报',
    ask: '这周主要推进了什么？',
    hint: '粘贴本周关键进展、阻塞问题与下周计划，零散记录也可以…',
    example:
      '整理本周知识库检索改版周报。灰度首周覆盖 1200 人，180ms 内首屏返回率 92%，目标 95%。8% 慢查询主要卡在含千行大表的长文档。下周上线表格分块索引，周五复盘是否全量。',
    outline: '先写本周最重要的结果，再整理进展、遇到的问题和下周计划。',
  },
  product: {
    name: '产品需求',
    ask: '想解决什么用户问题？',
    hint: '描述核心场景、期望行为或直接粘贴用户反馈…',
    example:
      '为文档外部分享链接增加有效期（默认 7 天）和只读权限控制。过期或被作者停用后立即拦截访问，访客可申请延期。请写清流程、状态说明和验收标准。',
    outline: '从用户场景出发，说明操作流程、关键规则和可验证的验收标准。',
  },
  technical: {
    name: '技术方案',
    ask: '要设计哪项技术能力？',
    hint: '说明目标、架构约束与现有做法，草稿笔记也可以…',
    example:
      '设计一套本地优先的草稿增量同步方案。编辑先写本机存储，联网后按 revision 推送增量补丁，弱网重连或多窗口并发时绝不能静默覆盖新稿。',
    outline: '交代目标和限制，说明设计思路、实现步骤、边界情况和验证方法。',
  },
  review: {
    name: '数据复盘',
    ask: '想复盘哪组关键数据？',
    hint: '附上核心指标、对比基准以及想厘清的变化原因…',
    example:
      '模板库改版首周触达 2400 位新用户，首日成稿率从 38% 升至 52%。1250 篇首稿中套用模板 620、对话起草 430、文内助写 120、纯手写 80。窄屏底部模板曝光偏低，请做复盘。',
    outline: '比较关键指标，区分已知事实和可能原因，提出可验证的改进建议。',
  },
  trip: {
    name: '旅行计划',
    ask: '这次打算去哪里？',
    hint: '说明目的地、天数与节奏偏好，比如每天只排一处主去处…',
    example:
      '两人去江南六天，杭州、绍兴、宁波各住两晚。偏爱园林、藏书楼和安静老街，每天只安排一个核心去处，最后一天午后高铁返程。',
    outline: '先说明路线和适用条件，再按天交代如何到达、游览和返程。留出交通和休息时间。',
  },
  poster: {
    name: '海报文案',
    ask: '想筹备哪场活动或发布？',
    hint: '说明主题、时间地点，以及希望传达的视觉气质…',
    example:
      '周六 14:00–20:00 在美术馆北翼二层举办「纸上建筑 · 独立出版展」，展出四十余种手工装帧画册与彩色丝网版画手稿。请起草明快有书卷气的主副标题与观展须知。',
    outline: '写出简短的活动标题和宣传语，让人一眼看清时间、地点和参与方式。',
  },
  free: {
    name: '文档',
    ask: '今天想写点什么？',
    hint: '描述想写的主题与读者，或直接粘贴已有素材…',
    example:
      '写一封河岸书店周末共读邀请函。周六 14:00 在一楼书吧，带一本最近常翻的书来即可，无需准备发言稿，限 12 席，周五晚前留言留座。语气安静松弛。',
    outline: '按用户指定的文体和读者组织材料，保留用户的语气和重点。',
  },
}
