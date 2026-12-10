// 任务文本清洗：把"包装层"剥掉，只留用户真正的任务内容。
// 目的：goal_round 外壳、@[引用](session:...) 链接、指令性前缀都不应该被当成任务内容，
// 否则同一件事会因为外壳不同而被反复判定/反复建计划。
/**
 * 1) 去掉 <goal_round>/<goal_complete> 这类外壳，只保留里面的 Objective 正文；
 * 2) 去掉 @[标题](dsh-session:...) 这类引用——标题不是"交付物说明"；
 * 3) 去掉行首的 Objective:/目标：标签。
 */
export function cleanTaskText(raw) {
    let text = String(raw ?? '').replace(/\r\n?/g, '\n');
    // 外壳：<goal_round>...</goal_round> / <goal_complete>...</goal_complete>
    text = text.replace(/<goal_(?:round|complete)>\s*([\s\S]*?)\s*<\/goal_(?:round|complete)>/gi, '$1');
    text = text.replace(/<\/?goal_(?:round|complete)>/gi, '');
    // 引用链接：@[标题](dsh-session:...) / [标题](dsh-session:...)
    text = text.replace(/@?\[[^\]]*\]\([^)]*\)/g, ' ');
    // 行首标签
    text = text.replace(/^\s*(?:Objective|目标)\s*[:：]\s*/i, '');
    return text
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}
/** 任务指纹：清洗后再做归一，用于"同一件事不重复建计划" */
export function taskFingerprint(raw) {
    return cleanTaskText(raw)
        .replace(/\s+/g, ' ')
        .replace(/[。；;，,！!？?、]+$/g, '')
        .trim()
        .toLowerCase();
}
