// 任务文本清洗（9.1.0 重写）：只留用户真正的任务内容。
//
// 病根修复：
//   1. 9.0.0 只认"闭合的" goal 外壳；目标续跑消息常常是分段注入的，结果外壳没剥干净，
//      同一件事因为外壳不同被反复建计划。现在按标签逐个剥，不要求闭合。
//   2. 9.0.0 把任务里所有 markdown 链接都删了（注释说只删 dsh-session 引用），
//      用户给的资料链接会被吞掉。现在只删 dsh-session 引用。
//   3. 去掉引用后残留的引号/悬空标点一并清理，避免指纹被噪声污染。
/** 宿主注入的各种信封标签（goal 续跑、目标完成、系统提醒等） */
const ENVELOPE_TAGS = /<\/?(?:goal_[a-z]+|system-reminder|available_skills|goal_round|goal_complete)\b[^>]*>/gi;
/** 只匹配 dsh-session 引用链接：@[标题](dsh-session:...) 或 [标题](dsh-session:...) */
const SESSION_LINK = /@?\[([^\]]*)\]\(dsh-session:[^)]*\)/gi;
/** 行首的 Objective/目标 标签 */
const LEADING_LABEL = /^\s*(?:Objective|目标)\s*[:：]\s*/i;
export function cleanTaskText(raw) {
    let text = String(raw ?? '').replace(/\r\n?/g, '\n');
    // 1) 信封标签：不管闭没闭合都剥掉
    text = text.replace(ENVELOPE_TAGS, ' ');
    // 2) 只删 dsh-session 引用；真实 URL/文件链接保留（用户可能就是要用这份资料）
    text = text.replace(SESSION_LINK, ' ');
    // 3) 引用常被包在引号里：去掉成对/悬空的引号
    text = text.replace(/^\s*["“”'‘’]+/, '').replace(/["“”'‘’]+\s*$/, '');
    // 4) 行首标签
    text = text.replace(LEADING_LABEL, '');
    // 5) 去标签后可能又露出悬空引号：再清一次
    text = text.replace(/^\s*["“”'‘’]+/, '').replace(/["“”'‘’]+\s*$/, '');
    // 6) 空白归一
    return text
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
/** 任务指纹：清洗后再归一，用于"同一件事不重复建计划"与缓存键 */
export function taskFingerprint(raw) {
    return cleanTaskText(raw)
        .replace(/\s+/g, ' ')
        .replace(/[。；;，,！!？?、]+$/g, '')
        .trim()
        .toLowerCase();
}
/** 这段文本是不是目标/系统信封（用于日志与看板说明，不再参与"是不是任务"的判定） */
export function isEnvelopeText(raw) {
    return /<(?:goal_[a-z]+|system-reminder)\b/i.test(String(raw ?? ''));
}
