// 任务文本清洗（9.1.0 第六次全量重写）。
// 原则：只剥"包装层"——goal 外壳标签、dsh-session 会话引用、行首 Objective/目标 标签、
// 悬空的首尾引号；用户给的真实资料链接必须原样保留，那是干活依据，删了就做不成事。
//
// 为什么不一次把所有标签都剥掉：宿主信封是会变的，剥多了会误伤用户正文；
// 所以"判定是不是信封"只认 goal_* 与 system-reminder 两种最确定的写法。

/* ── 一、剥除规则 ───────────────────────────────────────────────────── */

/** 信封标签：goal_*、system-reminder、available_skills 等，开闭标签都剥掉 */
const ENVELOPE_TAGS = /<\/?(?:goal_[a-z]+|system-reminder|available_skills|goal_round|goal_complete)\b[^>]*>/gi
/** 会话内引用链接 @[标题](dsh-session:...)：只删这一种，真实 URL 保留 */
const SESSION_LINK = /@?\[([^\]]*)\]\(dsh-session:[^)]*\)/gi
/** 行首标签：Objective: / 目标： */
const LEADING_LABEL = /^\s*(?:Objective|目标)\s*[:：]\s*/i
/** 首尾引号：中英文引号、弯引号都算；连同前后空白一起剥 */
const LEADING_QUOTES = /^\s*["“”'‘’]+/
const TRAILING_QUOTES = /["“”'‘’]+\s*$/
/** 判定"只是宿主信封"的标签：只认 goal_* 与 system-reminder */
const ENVELOPE_PROBE = /<(?:goal_[a-z]+|system-reminder)\b/i
/** 任务指纹末尾要去掉的中英文标点 */
const TRAILING_PUNCTUATION = /[。；;，,！!？?、]+$/

/* ── 二、清洗 ───────────────────────────────────────────────────────── */

/** 剥掉首尾引号（两侧各一次，顺序无关） */
function stripQuoteEdges(text: string): string {
  return text.replace(LEADING_QUOTES, '').replace(TRAILING_QUOTES, '')
}

/**
 * 清洗顺序固定（每一步都可能露出新的可剥层，所以引号剥两次）：
 * 标签 → 会话引用 → 首尾引号 → 行首标签 → 首尾引号 → 空白归一。
 */
export function cleanTaskText(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')

  text = text.replace(ENVELOPE_TAGS, ' ')
  text = text.replace(SESSION_LINK, ' ')

  text = stripQuoteEdges(text)
  text = text.replace(LEADING_LABEL, '')
  // 去标签/去引用后可能又露出悬空引号，再剥一次
  text = stripQuoteEdges(text)

  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

/* ── 三、指纹与信封判定 ─────────────────────────────────────────────── */

/** 任务指纹：清洗 + 压空白 + 去尾部标点 + 转小写；"同一件事"重复触发时据此判重 */
export function taskFingerprint(raw: string): string {
  return cleanTaskText(raw)
    .replace(/\s+/g, ' ')
    .replace(TRAILING_PUNCTUATION, '')
    .trim()
    .toLowerCase()
}

/** 这段文本是否只是宿主信封（不是真人任务本体） */
export function isEnvelopeText(raw: string): boolean {
  return ENVELOPE_PROBE.test(String(raw ?? ''))
}
