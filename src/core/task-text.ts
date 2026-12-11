// 任务文本清洗（兼容层源码重写，契约不变）。
//
// 原则：只剥"包装层"，不动正文。
//   - 剥：goal 外壳标签、system-reminder、dsh-session 会话引用、行首 Objective/目标 标签、悬空引号；
//   - 留：用户给的真实资料链接——那是干活依据，删了就做不成事；
//   - 判：只认 goal_* 与 system-reminder 两种最确定的信封写法，避免误伤用户正文。
//
// 清洗顺序固定：标签 → 会话引用 → 首尾引号 → 行首标签 → 首尾引号 → 空白归一。
// 引号剥两次，是因为前两步剥掉标签后可能露出新的悬空引号。

/* ───────────── 一、匹配规则 ───────────── */

/** 宿主信封标签（开闭都剥）：goal_*、system-reminder、available_skills 等 */
const ENVELOPE_TAG = /<\/?(?:goal_[a-z]+|system-reminder|available_skills|goal_round|goal_complete)\b[^>]*>/gi
/** 会话内引用链接 @[标题](dsh-session:...)：只删这一种，真实 URL 一律保留 */
const SESSION_LINK = /@?\[([^\]]*)\]\(dsh-session:[^)]*\)/gi
/** 行首标签：Objective: / 目标： */
const LEADING_LABEL = /^\s*(?:Objective|目标)\s*[:：]\s*/i
/** 首尾引号：中英文引号、弯引号都算，连同前后空白一起剥 */
const LEADING_QUOTES = /^\s*["“”'‘’]+/
const TRAILING_QUOTES = /["“”'‘’]+\s*$/
/** 判定"只是宿主信封"的探针：只认 goal_* 与 system-reminder */
const ENVELOPE_PROBE = /<(?:goal_[a-z]+|system-reminder)\b/i
/** 生成任务指纹时要去掉的中英文尾部标点 */
const TRAILING_PUNCTUATION = /[。；;，,！!？?、]+$/

/* ───────────── 二、清洗 ───────────── */

/** 剥掉首尾引号（两侧各一次，顺序无关） */
function trimQuotes(text: string): string {
  return text.replace(LEADING_QUOTES, '').replace(TRAILING_QUOTES, '')
}

/**
 * 把宿主包装层洗掉，返回干净的任务正文。
 * 空值安全：null/undefined 经 String(raw ?? '') 变成空串，不会抛异常。
 */
export function cleanTaskText(raw: string): string {
  let text = String(raw ?? '').replace(/\r\n?/g, '\n')

  // 1) 先剥信封标签与会话引用：它们最容易被误当正文
  text = text.replace(ENVELOPE_TAG, ' ')
  text = text.replace(SESSION_LINK, ' ')

  // 2) 再剥悬空引号与行首标签；剥完标签可能又露出引号，所以引号剥两次
  text = trimQuotes(text)
  text = text.replace(LEADING_LABEL, '')
  text = trimQuotes(text)

  // 3) 统一空白：行内多空格压一个，连续空行最多留两行，首尾不留空白
  return text.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
}

/* ───────────── 三、指纹与信封判定 ───────────── */

/**
 * 任务指纹：清洗 → 压空白 → 去尾部标点 → 转小写。
 * "同一件事"被重复触发时据此判重；因此清洗后的文本与原始文本必须得到同一指纹。
 */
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
