// 任务文本清洗（9.1.0 第三次全量重写）。
// 原则：只剥"包装层"（goal 外壳、dsh-session 引用、行首标签、悬空引号），
// 用户给的真实资料链接必须原样保留——那是干活依据，删了就做不成事。

/** 信封标签：goal_*、system-reminder、available_skills 等，开闭都剥 */
const ENVELOPE_TAGS = /<\/?(?:goal_[a-z]+|system-reminder|available_skills|goal_round|goal_complete)\b[^>]*>/gi
/** 会话内引用链接：@[标题](dsh-session:...)；只删这种，真实 URL 保留 */
const SESSION_LINK = /@?\[([^\]]*)\]\(dsh-session:[^)]*\)/gi
/** 行首标签：Objective: / 目标： */
const LEADING_LABEL = /^\s*(?:Objective|目标)\s*[:：]\s*/i
/** 首尾引号：中文/英文/弯引号都算 */
const LEADING_QUOTES = /^\s*["“”'‘’]+/
const TRAILING_QUOTES = /["“”'‘’]+\s*$/

/** 清洗顺序固定：标签 → 会话引用 → 首尾引号 → 行首标签 → 首尾引号 → 空白归一 */
export function cleanTaskText(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')

  text = text.replace(ENVELOPE_TAGS, ' ')
  text = text.replace(SESSION_LINK, ' ')

  text = text.replace(LEADING_QUOTES, '').replace(TRAILING_QUOTES, '')
  text = text.replace(LEADING_LABEL, '')
  // 去标签/去引用后可能又露出悬空引号，再剥一次
  text = text.replace(LEADING_QUOTES, '').replace(TRAILING_QUOTES, '')

  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

/** 任务指纹：清洗 + 压空白 + 去尾部标点 + 小写；"同一件事"重复触发时据此判重 */
export function taskFingerprint(raw: string): string {
  return cleanTaskText(raw)
    .replace(/\s+/g, ' ')
    .replace(/[。；;，,！!？?、]+$/g, '')
    .trim()
    .toLowerCase()
}

/** 这段文本是否只是宿主信封（不是真人任务本体） */
export function isEnvelopeText(raw: string): boolean {
  return /<(?:goal_[a-z]+|system-reminder)\b/i.test(String(raw ?? ''))
}
