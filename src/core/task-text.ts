// 任务文本清洗（9.1.0 第二次全量重写）。
// 只剥"包装层"：goal 外壳、dsh-session 引用、系统提醒；真实资料链接必须保留。

const ENVELOPE_TAGS =
  /<\/?(?:goal_[a-z]+|system-reminder|available_skills|goal_round|goal_complete)\b[^>]*>/gi
const SESSION_LINK = /@?\[([^\]]*)\]\(dsh-session:[^)]*\)/gi
const LEADING_LABEL = /^\s*(?:Objective|目标)\s*[:：]\s*/i

export function cleanTaskText(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')

  // 1) 信封标签：不管闭没闭合都剥掉
  text = text.replace(ENVELOPE_TAGS, ' ')

  // 2) 只删 dsh-session 引用；真实 URL/文件链接保留
  text = text.replace(SESSION_LINK, ' ')

  // 3) 引用常被包在引号里
  text = text.replace(/^\s*["“”'‘’]+/, '').replace(/["“”'‘’]+\s*$/, '')

  // 4) 行首标签
  text = text.replace(LEADING_LABEL, '')

  // 5) 去标签后可能又露出悬空引号
  text = text.replace(/^\s*["“”'‘’]+/, '').replace(/["“”'‘’]+\s*$/, '')

  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

export function taskFingerprint(raw: string): string {
  return cleanTaskText(raw)
    .replace(/\s+/g, ' ')
    .replace(/[。；;，,！!？?、]+$/g, '')
    .trim()
    .toLowerCase()
}

export function isEnvelopeText(raw: string): boolean {
  return /<(?:goal_[a-z]+|system-reminder)\b/i.test(String(raw ?? ''))
}