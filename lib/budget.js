export const ROLE_DEFAULTS = Object.freeze({
  root: 16384,
  planner: 2048,
  executor: 16384,
  verifier: 12288,
  repair: 16384,
  probe: 64,
})

const CONTEXT_RESERVE_TOKENS = 512
const TOKENS_PER_IMAGE_BLOCK = 1_200
const TRUNCATION_NOTICE_RE = /\n…\[(?:中间)?已截断 \d+ 字\](?:…\n)?/
const OMISSION_MARKER_RE = /^\[中间 \d+ 条消息因上下文预算(?:已)?省略\]$/

function effortOutputTarget(role, effort, profileDefault) {
  if (role === 'probe') return 64
  if (role === 'planner') return 2048
  if (role === 'root') return ROLE_DEFAULTS.root
  const normalized = String(effort ?? '').trim().toLowerCase()
  if (normalized === 'low' || normalized === 'minimal' || normalized === 'none') return 4096
  if (normalized === 'medium' || normalized === 'high') return 12288
  if (normalized === 'xhigh' || normalized === 'max') return role === 'verifier' ? 12288 : 16384
  const roleDefault = ROLE_DEFAULTS[role] ?? ROLE_DEFAULTS.executor
  return profileDefault ? Math.min(roleDefault, profileDefault) : roleDefault
}

function positiveInt(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0
}

function isImageBlock(block) {
  return Boolean(
    block
      && typeof block === 'object'
      && (block.type === 'image' || block.type === 'image_url' || block.type === 'input_image'),
  )
}

function isToolCallBlock(block) {
  return Boolean(
    block
      && typeof block === 'object'
      && (block.type === 'tool-call' || block.type === 'tool_use'),
  )
}

function isToolResultBlock(block) {
  return Boolean(
    block
      && typeof block === 'object'
      && (block.type === 'tool-result' || block.type === 'tool_result'),
  )
}

function supportsParameter(capability, name) {
  return Array.isArray(capability?.supportedParameters) && capability.supportedParameters.includes(name)
}

function stringifySafe(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

export function estimateTextTokens(value) {
  const text = String(value ?? '')
  if (!text) return 0
  const cjkCount = (text.match(/[　-〿㐀-䶿一-鿿豈-﫿]/g) ?? []).length
  return Math.max(1, Math.ceil(cjkCount + (text.length - cjkCount) / 4))
}

export function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''

  return content.map((block) => {
    if (typeof block === 'string') return block
    if (!block || typeof block !== 'object') return ''
    if (isImageBlock(block)) return '[image]'
    if (typeof block.text === 'string') return block.text
    if (typeof block.content === 'string') return block.content
    if (Array.isArray(block.content)) return contentText(block.content)

    const parts = []
    if (isToolCallBlock(block) && typeof block.name === 'string') parts.push(block.name)
    if (block.arguments !== undefined) parts.push(stringifySafe(block.arguments))
    else if (block.input !== undefined) parts.push(stringifySafe(block.input))
    return parts.filter(Boolean).join(' ')
  }).filter(Boolean).join('\n')
}

export function extractImageBlocks(value) {
  if (!value || typeof value !== 'object') return []
  if (isImageBlock(value)) return [structuredClone(value)]

  if (Array.isArray(value)) {
    const collected = []
    for (const entry of value) {
      if (isImageBlock(entry)) {
        collected.push(structuredClone(entry))
      } else if (entry && typeof entry === 'object' && Array.isArray(entry.content)) {
        collected.push(...extractImageBlocks(entry.content))
      }
    }
    return collected
  }

  if (Array.isArray(value.content)) {
    return extractImageBlocks(value.content)
  }
  return []
}

export function hasImageContent(value) {
  return extractImageBlocks(value).length > 0
}

export function estimateMessagesTokens(messages, tools, system = '') {
  let total = estimateTextTokens(system)

  for (const message of Array.isArray(messages) ? messages : []) {
    total += 4
    const content = message?.content
    if (typeof content === 'string') {
      total += estimateTextTokens(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (isImageBlock(block)) {
          total += TOKENS_PER_IMAGE_BLOCK
        } else {
          total += estimateTextTokens(contentText([block]))
        }
      }
    }

    if (Array.isArray(message?.tool_calls)) {
      for (const call of message.tool_calls) {
        total += estimateTextTokens(call?.function?.name ?? call?.name ?? '')
        total += estimateTextTokens(stringifySafe(call?.function?.arguments ?? call?.arguments))
      }
    }
  }

  if (tools !== undefined && tools !== null) {
    total += estimateTextTokens(stringifySafe(tools))
  }

  return total
}

export function resolveBudget(input = {}) {
  const role = input.role ?? 'executor'
  const capability = input.capability
  const runtime = input.runtimeInfo

  const contextWindow = positiveInt(runtime?.context?.contextWindow) || positiveInt(capability?.contextWindow) || 8192
  const roleDefault = ROLE_DEFAULTS[role] ?? ROLE_DEFAULTS.executor
  const explicit = positiveInt(input.requestedMaxTokens)
  const profileDefault = positiveInt(input.profile?.maxOutputTokens)
  const runtimeDefault = positiveInt(runtime?.defaultMaxTokens)
  const capabilityMaxOutput = positiveInt(capability?.maxOutputTokens)

  const hasRemainingCap = input.remainingTokens !== undefined
    && input.remainingTokens !== null
    && Number.isFinite(Number(input.remainingTokens))
  const remainingTokens = hasRemainingCap ? Math.floor(Number(input.remainingTokens)) : null

  const promptLimit = positiveInt(capability?.maxPromptTokens) || Number.MAX_SAFE_INTEGER
  const estimatedInputTokens = estimateMessagesTokens(input.messages, input.tools, input.system)

  if (hasRemainingCap && remainingTokens <= 0) {
    const maxInputTokens = Math.max(256, Math.min(promptLimit, contextWindow - CONTEXT_RESERVE_TOKENS))
    return {
      role,
      maxTokens: 0,
      budgetExhausted: true,
      maxInputTokens,
      contextWindow,
      estimatedInputTokens,
      explicitMaxTokens: explicit || null,
      maxContextChars: Math.max(800, Math.floor(maxInputTokens * 1.8)),
      overBudget: true,
      sources: {
        context: runtime?.context ? 'dsh' : capability?.contextWindow ? 'openrouter' : 'fallback',
        output: 'remaining-budget-exhausted',
      },
    }
  }

  const desired = explicit
    || (role === 'root'
      ? (input.isSimpleFreeRoot ? (profileDefault || 4096) : (runtimeDefault || ROLE_DEFAULTS.root))
      : effortOutputTarget(role, input.reasoningEffort, profileDefault))

  const ceilings = [desired, Math.max(1, Math.floor(contextWindow / 2))]
  if (Array.isArray(input.messages) && input.messages.length > 0) {
    ceilings.push(Math.max(64, contextWindow - estimatedInputTokens - CONTEXT_RESERVE_TOKENS))
  }
  const modelCeilingCandidates = [capabilityMaxOutput, !explicit ? runtimeDefault : 0].filter((value) => value > 0)
  const modelCeiling = modelCeilingCandidates.length > 0 ? Math.min(...modelCeilingCandidates) : 0
  if (capabilityMaxOutput) ceilings.push(capabilityMaxOutput)
  if (!explicit && runtimeDefault) ceilings.push(runtimeDefault)
  if (!explicit && role !== 'root' && role !== 'probe' && role !== 'planner' && modelCeiling > 0 && modelCeiling <= 24576) {
    ceilings.push(Math.max(2048, Math.floor(modelCeiling / 2)))
  }
  if (hasRemainingCap && remainingTokens > 0) ceilings.push(remainingTokens)

  const maxTokens = Math.max(1, Math.min(...ceilings))
  const maxInputTokens = Math.max(256, Math.min(promptLimit, contextWindow - maxTokens - CONTEXT_RESERVE_TOKENS))

  return {
    role,
    maxTokens,
    budgetExhausted: false,
    maxInputTokens,
    contextWindow,
    estimatedInputTokens,
    explicitMaxTokens: explicit || null,
    maxContextChars: Math.max(800, Math.floor(maxInputTokens * 1.8)),
    overBudget: estimatedInputTokens > maxInputTokens,
    sources: {
      context: runtime?.context ? 'dsh' : capability?.contextWindow ? 'openrouter' : 'fallback',
      output: capabilityMaxOutput
        ? 'openrouter-capability'
        : explicit
          ? 'explicit-within-safe-ceiling'
          : runtimeDefault
            ? 'dsh-default'
            : 'role-default',
    },
  }
}

export function truncateStringIdempotent(text, limit) {
  const str = String(text ?? '')
  if (str.length <= limit) return str
  if (TRUNCATION_NOTICE_RE.test(str)) return str
  if (limit <= 80) {
    const keep = Math.max(0, limit - 24)
    const omitted = Math.max(1, str.length - keep)
    return `${str.slice(0, keep)}\n…[已截断 ${omitted} 字]`
  }
  const reserve = 32
  const keepTotal = Math.max(16, limit - reserve)
  const headLen = Math.ceil(keepTotal * 0.65)
  const tailLen = Math.max(0, keepTotal - headLen)
  const omitted = Math.max(1, str.length - headLen - tailLen)
  return `${str.slice(0, headLen)}\n…[中间已截断 ${omitted} 字]…\n${tailLen > 0 ? str.slice(str.length - tailLen) : ''}`
}

function cloneMessage(message) {
  if (!message || typeof message !== 'object') return { role: 'user', content: [{ type: 'text', text: '' }] }
  return structuredClone(message)
}

function clipMessage(message, limit) {
  const cloned = cloneMessage(message)
  const budget = Math.max(48, Math.floor(Number(limit) || 48))

  if (typeof cloned.content === 'string') {
    if (cloned.content.length <= budget || TRUNCATION_NOTICE_RE.test(cloned.content)) {
      return cloned
    }
    return {
      ...cloned,
      content: [{ type: 'text', text: truncateStringIdempotent(cloned.content, budget) }],
    }
  }

  if (!Array.isArray(cloned.content)) {
    return cloned
  }

  const hasSpecialBlocks = cloned.content.some((block) => isImageBlock(block) || isToolCallBlock(block) || isToolResultBlock(block))
  if (!hasSpecialBlocks) {
    const fullText = contentText(cloned.content)
    if (fullText.length <= budget || TRUNCATION_NOTICE_RE.test(fullText)) {
      return cloned
    }
    return {
      ...cloned,
      content: [{ type: 'text', text: truncateStringIdempotent(fullText, budget) }],
    }
  }

  let remaining = budget
  cloned.content = cloned.content.map((block) => {
    if (!block || typeof block !== 'object') return block
    if (isImageBlock(block) || isToolCallBlock(block)) return block
    if (isToolResultBlock(block)) {
      if (typeof block.content === 'string') {
        const nextText = truncateStringIdempotent(block.content, Math.max(60, remaining))
        remaining = Math.max(60, remaining - nextText.length)
        return { ...block, content: nextText }
      }
      if (Array.isArray(block.content)) {
        const inner = contentText(block.content)
        const nextText = truncateStringIdempotent(inner, Math.max(60, remaining))
        remaining = Math.max(60, remaining - nextText.length)
        return { ...block, content: [{ type: 'text', text: nextText }] }
      }
      return block
    }
    if (typeof block.text === 'string') {
      const nextText = truncateStringIdempotent(block.text, Math.max(60, remaining))
      remaining = Math.max(60, remaining - nextText.length)
      return { ...block, text: nextText }
    }
    return block
  })
  return cloned
}

function hasAssistantToolCalls(message) {
  if (message?.role !== 'assistant') return false
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) return true
  return Array.isArray(message.content) && message.content.some(isToolCallBlock)
}

function isToolResponseMessage(message) {
  if (!message || typeof message !== 'object') return false
  if (message.role === 'tool') return true
  return message.role === 'user' && Array.isArray(message.content) && message.content.length > 0 && message.content.every(isToolResultBlock)
}

function partitionAtomicUnits(rows) {
  const units = []
  let index = 0
  while (index < rows.length) {
    const current = rows[index]
    if (hasAssistantToolCalls(current)) {
      const group = [current]
      let cursor = index + 1
      while (cursor < rows.length && isToolResponseMessage(rows[cursor])) {
        group.push(rows[cursor])
        cursor += 1
      }
      units.push(group)
      index = cursor
      continue
    }
    if (isToolResponseMessage(current)) {
      // Drop stray orphan tool messages that lack a preceding assistant tool-call.
      index += 1
      continue
    }
    units.push([current])
    index += 1
  }
  return units
}

function unitCharLength(unit) {
  return unit.reduce((sum, msg) => sum + contentText(msg?.content).length, 0)
}

function clipUnit(unit, unitBudget) {
  if (unit.length === 1) return [clipMessage(unit[0], unitBudget)]
  const perMessage = Math.max(80, Math.floor(unitBudget / unit.length))
  return unit.map((msg) => clipMessage(msg, perMessage))
}

function isAlreadyCompactedShape(rows) {
  if (rows.length !== 3) return false
  const middleText = contentText(rows[1]?.content).trim()
  if (!OMISSION_MARKER_RE.test(middleText)) return false
  const firstText = contentText(rows[0]?.content)
  const lastText = contentText(rows[2]?.content)
  return (firstText.length <= 260 || TRUNCATION_NOTICE_RE.test(firstText))
    && (lastText.length <= 260 || TRUNCATION_NOTICE_RE.test(lastText))
}

function normalizeRoleSequence(messages) {
  const result = []
  for (const msg of messages) {
    const cloned = cloneMessage(msg)
    const previous = result.at(-1)
    if (
      previous
      && previous.role === 'user'
      && cloned.role === 'user'
      && !isToolResponseMessage(previous)
      && !isToolResponseMessage(cloned)
    ) {
      const prevBlocks = Array.isArray(previous.content)
        ? previous.content
        : [{ type: 'text', text: String(previous.content ?? '') }]
      const nextBlocks = Array.isArray(cloned.content)
        ? cloned.content
        : [{ type: 'text', text: String(cloned.content ?? '') }]
      previous.content = [...prevBlocks, ...nextBlocks]
      continue
    }
    result.push(cloned)
  }
  return result
}

export function compactMessages(messages, maxChars) {
  const rows = Array.isArray(messages) ? messages : []
  if (rows.length === 0) return []

  const units = partitionAtomicUnits(rows)
  if (units.length === 0) return []

  const cleanRows = units.flat()
  const totalChars = cleanRows.reduce((sum, row) => sum + contentText(row?.content).length, 0)
  const hasOrphansRemoved = cleanRows.length !== rows.length
  const hasConsecutiveUsers = cleanRows.some(
    (row, idx) => idx > 0 && row?.role === 'user' && cleanRows[idx - 1]?.role === 'user'
      && !isToolResponseMessage(row) && !isToolResponseMessage(cleanRows[idx - 1]),
  )

  if (totalChars <= maxChars && !hasOrphansRemoved && !hasConsecutiveUsers) {
    return rows.map(cloneMessage)
  }

  if (isAlreadyCompactedShape(cleanRows) && !hasConsecutiveUsers) {
    return cleanRows.map(cloneMessage)
  }

  if (units.length === 1) {
    return clipUnit(units[0], maxChars)
  }

  const headBudget = Math.max(200, Math.floor(maxChars * 0.28))
  const markerReserve = 60
  const tailBudget = Math.max(200, maxChars - headBudget - markerReserve)

  const headMessages = clipUnit(units[0], headBudget)

  const selectedTailUnits = []
  let usedTailChars = 0
  for (let idx = units.length - 1; idx >= 1; idx -= 1) {
    const candidate = units[idx]
    const candidateLen = unitCharLength(candidate)
    if (selectedTailUnits.length === 0) {
      selectedTailUnits.unshift(clipUnit(candidate, tailBudget))
      usedTailChars += Math.min(candidateLen, tailBudget)
    } else if (usedTailChars + candidateLen <= tailBudget) {
      selectedTailUnits.unshift(candidate.map(cloneMessage))
      usedTailChars += candidateLen
    } else {
      break
    }
  }

  const tailMessages = selectedTailUnits.flat()
  const keptOriginalCount = units[0].length + selectedTailUnits.reduce((sum, u) => sum + u.length, 0)
  const omittedCount = Math.max(0, cleanRows.length - keptOriginalCount)

  if (omittedCount === 0) {
    return normalizeRoleSequence([...headMessages, ...tailMessages])
  }

  const markerText = `[中间 ${omittedCount} 条消息因上下文预算已省略]`
  const headLastRole = headMessages.at(-1)?.role
  const tailFirstRole = tailMessages[0]?.role

  const combined = [...headMessages]
  if (headLastRole === 'user' && tailFirstRole === 'user') {
    combined.push({ role: 'assistant', content: [{ type: 'text', text: markerText }] })
  } else if ((headLastRole === 'assistant' || headLastRole === 'tool') && tailFirstRole === 'assistant') {
    combined.push({ role: 'user', content: [{ type: 'text', text: markerText }] })
  } else if (headLastRole === 'user' && tailFirstRole === 'assistant') {
    const headLast = combined.at(-1)
    const headText = contentText(headLast?.content)
    if (!headText.includes('因上下文预算已省略')) {
      combined[combined.length - 1] = {
        ...headLast,
        content: [
          ...(Array.isArray(headLast.content) ? headLast.content.filter(isImageBlock) : []),
          { type: 'text', text: `${headText}\n${markerText}` },
        ],
      }
    }
  }
  combined.push(...tailMessages)

  return normalizeRoleSequence(combined)
}

function effortLadder(model, requested) {
  const isQwen = /^qwen|(?:^|\/)qwen/i.test(String(model ?? ''))
  if (requested === 'max') {
    return isQwen
      ? ['xhigh', 'max', 'high', 'medium', 'low']
      : ['max', 'xhigh', 'high', 'medium', 'low']
  }
  if (requested === 'xhigh') return ['xhigh', 'max', 'high', 'medium', 'low']
  if (requested === 'high') return ['high', 'medium', 'xhigh', 'low']
  if (requested === 'medium') return ['medium', 'low', 'high']
  if (requested === 'low') return ['low', 'minimal', 'medium']
  if (requested === 'minimal') return ['minimal', 'low']
  return [requested, 'medium', 'low']
}

function capabilityDisallowsEffort(capability) {
  if (!capability || typeof capability !== 'object') return false
  const hasReasoning = supportsParameter(capability, 'reasoning')
  const hasReasoningEffort = supportsParameter(capability, 'reasoning_effort')
  if (!hasReasoning && !hasReasoningEffort) return true
  if (Array.isArray(capability.reasoningEfforts) && capability.reasoningEfforts.length === 0) return true
  if (!hasReasoningEffort && !Array.isArray(capability.reasoningEfforts)) return true
  return false
}

export function selectReasoningEffort(model, requested, capability, runtimeInfo) {
  if (!requested || typeof requested !== 'string') return undefined
  const normalized = requested.trim().toLowerCase()
  if (!normalized || normalized === 'none') return undefined

  if (capabilityDisallowsEffort(capability)) {
    return undefined
  }

  const capEfforts = Array.isArray(capability?.reasoningEfforts)
    ? capability.reasoningEfforts.map((item) => String(item).trim().toLowerCase()).filter(Boolean)
    : []
  const runtimeEfforts = Array.isArray(runtimeInfo?.reasoning?.efforts)
    ? runtimeInfo.reasoning.efforts.map((item) => String(item?.id ?? item).trim().toLowerCase()).filter(Boolean)
    : []

  let allowed = []
  if (capability && typeof capability === 'object') {
    if (capEfforts.length > 0 && runtimeEfforts.length > 0) {
      const intersection = capEfforts.filter((item) => runtimeEfforts.includes(item))
      allowed = intersection.length > 0 ? intersection : capEfforts
    } else if (capEfforts.length > 0) {
      allowed = capEfforts
    } else if (runtimeEfforts.length > 0) {
      allowed = runtimeEfforts
    } else {
      allowed = ['low', 'medium', 'high']
    }
  } else {
    allowed = runtimeEfforts
  }

  if (allowed.length === 0) return undefined
  const candidates = effortLadder(model, normalized)
  return candidates.find((candidate) => allowed.includes(candidate))
}

export function adaptHandBuiltOptions(options, input = {}) {
  const capability = input.capability
  const runtimeInfo = input.runtimeInfo
  const budget = resolveBudget({
    capability,
    runtimeInfo,
    role: input.role,
    profile: input.profile,
    requestedMaxTokens: options.maxTokens,
    remainingTokens: input.remainingTokens,
    messages: options.messages,
    tools: options.tools,
    system: options.system,
  })

  const next = {
    ...options,
    messages: compactMessages(options.messages, budget.maxContextChars),
    maxTokens: budget.maxTokens,
  }

  if (capability && !supportsParameter(capability, 'tools')) {
    delete next.tools
    delete next.toolHistory
    delete next.toolChoice
  }

  if (capability && !supportsParameter(capability, 'max_tokens') && !supportsParameter(capability, 'max_completion_tokens')) {
    delete next.maxTokens
  }

  if (next.reasoningEffort !== undefined) {
    if (capabilityDisallowsEffort(capability)) {
      delete next.reasoningEffort
    } else if (Array.isArray(runtimeInfo?.reasoning?.efforts)) {
      const allowed = runtimeInfo.reasoning.efforts.map((item) => String(item?.id ?? item).toLowerCase()).filter(Boolean)
      if (!allowed.includes(String(next.reasoningEffort).toLowerCase())) {
        delete next.reasoningEffort
      }
    } else if (Array.isArray(capability?.reasoningEfforts) && capability.reasoningEfforts.length > 0) {
      if (!capability.reasoningEfforts.includes(String(next.reasoningEffort).toLowerCase())) {
        delete next.reasoningEffort
      }
    }
  }

  return { options: next, budget }
}

export function childAgentOptions(selection, capability, runtimeInfo, requestedEffort) {
  const role = selection?.role === 'review' || selection?.role === 'recheck' || selection?.role === 'verifier'
    ? 'verifier'
    : selection?.role === 'repair'
      ? 'repair'
      : 'executor'

  const effort = selectReasoningEffort(selection?.model, requestedEffort, capability, runtimeInfo)
  const budget = resolveBudget({
    capability,
    runtimeInfo,
    role,
    profile: selection?.profile,
    requestedMaxTokens: selection?.requestedMaxTokens,
    remainingTokens: selection?.remainingTokens,
    reasoningEffort: effort ?? requestedEffort,
  })

  const output = {
    provider: selection?.provider,
    model: selection?.model,
    maxTokens: budget.maxTokens,
  }

  if (effort !== undefined) {
    output.reasoningEffort = effort
  } else if (selection?.clearUnsupportedEffort === true) {
    output.reasoningEffort = undefined
  }

  return output
}
