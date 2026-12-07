import { classifyFailure, cooldownForFailure, failureMessage, publicFailure } from './errors.js'
import { UsageLedger } from './usage.js'

const DEFAULT_MIN_INTERVAL_MS = 5_000
const MAX_FAILURE_TRACES = 100

const NON_MODEL_FAULT_KINDS = new Set([
  'cancelled',
  'max-tokens',
  'budget',
  'stall',
  'step-limit',
  'timeout',
])

function toAbortError(reason) {
  if (reason instanceof Error) return reason
  const error = new Error(String(reason ?? 'Request cancelled'))
  error.name = 'AbortError'
  return error
}

async function waitWithSignal(ms, signal) {
  if (!(ms > 0)) return
  let timer = null
  let onAbort = null
  try {
    await new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(toAbortError(signal.reason))
        return
      }
      timer = setTimeout(resolve, ms)
      onAbort = () => {
        clearTimeout(timer)
        reject(toAbortError(signal?.reason))
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
    })
  } finally {
    if (timer !== null) clearTimeout(timer)
    if (onAbort) signal?.removeEventListener?.('abort', onAbort)
  }
}

export class RequestScheduler {
  constructor(options = {}) {
    this.minIntervalMs = options.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? waitWithSignal
    this.queues = new Map()
    this.lastStarted = new Map()
    this.health = new Map()
    this.traces = []
    this.usage = new UsageLedger()
  }

  attach(sessionId, record, role) {
    this.usage.attach(sessionId, record, role)
  }

  detach(sessionId) {
    this.usage.detach(sessionId)
  }

  prune(maxBindings = 200) {
    return this.usage.prune(maxBindings)
  }

  contextFor(sessionId) {
    return this.usage.binding(sessionId)
  }

  profileFor(sessionId) {
    return this.usage.profileFor(sessionId)
  }

  key(provider, model) {
    return `${provider}/${model}`.toLowerCase()
  }

  async acquire(provider, model, signal) {
    if (signal?.aborted) {
      throw toAbortError(signal.reason)
    }

    const key = this.key(provider, model)
    const previousTail = this.queues.get(key) ?? Promise.resolve()

    let releaseTurn
    const turnFinished = new Promise((resolve) => {
      releaseTurn = resolve
    })
    const currentTail = previousTail.catch(() => {}).then(() => turnFinished)
    this.queues.set(key, currentTail)

    let released = false
    const release = () => {
      if (released) return
      released = true
      releaseTurn()
      if (this.queues.get(key) === currentTail) {
        this.queues.delete(key)
      }
    }

    let onAbort = null
    try {
      const waitPrevious = previousTail.catch(() => {})
      if (signal) {
        await Promise.race([
          waitPrevious,
          new Promise((_, reject) => {
            if (signal.aborted) {
              reject(toAbortError(signal.reason))
              return
            }
            onAbort = () => reject(toAbortError(signal.reason))
            signal.addEventListener?.('abort', onAbort, { once: true })
          }),
        ])
      } else {
        await waitPrevious
      }

      if (signal?.aborted) {
        throw toAbortError(signal.reason)
      }

      const currentHealth = this.health.get(key)
      if (currentHealth && currentHealth.until > this.now()) {
        const circuitError = new Error(`Model circuit open until ${new Date(currentHealth.until).toISOString()}: ${currentHealth.kind}`)
        circuitError.code = 'MODEL_CIRCUIT_OPEN'
        throw circuitError
      }

      const lastAt = this.lastStarted.get(key) ?? 0
      const waitMs = Math.max(0, lastAt + this.minIntervalMs - this.now())
      if (waitMs > 0) {
        await this.sleep(waitMs, signal)
      }

      if (signal?.aborted) {
        throw toAbortError(signal.reason)
      }

      this.lastStarted.set(key, this.now())
      return release
    } catch (error) {
      release()
      throw error
    } finally {
      if (onAbort) signal?.removeEventListener?.('abort', onAbort)
    }
  }

  healthy(provider, model) {
    const state = this.health.get(this.key(provider, model))
    return !state || state.until <= this.now()
  }

  recordSuccess(provider, model) {
    this.health.delete(this.key(provider, model))
  }

  recordFailure(provider, model, error) {
    const at = this.now()
    const cooldown = cooldownForFailure(error, at)
    if (cooldown.until > at && !NON_MODEL_FAULT_KINDS.has(cooldown.kind)) {
      this.health.set(this.key(provider, model), cooldown)
    }
    const summary = publicFailure(error)
    this.traces.push({ at, provider, model, ...summary })
    if (this.traces.length > MAX_FAILURE_TRACES) {
      this.traces.splice(0, this.traces.length - MAX_FAILURE_TRACES)
    }
    return cooldown
  }

  async *stream(options, next, settings = {}) {
    const serialized = settings.serialized !== false
    const release = serialized
      ? await this.acquire(options.provider, options.model, options.signal)
      : () => {}

    let ticket = null
    let finishedCleanly = false
    let streamFailed = false
    try {
      ticket = this.usage.begin(options)
      for await (const chunk of next()) {
        if (chunk?.type === 'usage') {
          this.usage.observe(ticket, chunk.usage)
        }
        if (chunk?.type === 'finish') {
          const finishKind = chunk.reason?.kind
          if (finishKind === 'error') {
            streamFailed = true
            this.recordFailure(options.provider, options.model, chunk.reason.failure ?? chunk.reason)
          } else if (finishKind === 'aborted') {
            // Never record model failure when a stream is aborted by user or controller.
            streamFailed = true
          } else if (finishKind === 'max-tokens' || finishKind === 'length') {
            // Output length truncation is not a provider/model health failure.
            finishedCleanly = true
          } else {
            finishedCleanly = true
          }
        }
        yield chunk
      }
      if (finishedCleanly && serialized) {
        this.recordSuccess(options.provider, options.model)
      }
    } catch (error) {
      streamFailed = true
      if (serialized) {
        const kind = classifyFailure(error)
        const skipFailureRecord = error?.code === 'WORKPLAN_BUDGET_EXCEEDED'
          || error?.code === 'MODEL_CIRCUIT_OPEN'
          || error?.name === 'AbortError'
          || Boolean(options?.signal?.aborted)
          || NON_MODEL_FAULT_KINDS.has(kind)
        if (!skipFailureRecord) {
          this.recordFailure(options.provider, options.model, error)
        }
      }
      throw error
    } finally {
      this.usage.finish(ticket, { refund: streamFailed && !ticket?.usage })
      release()
    }
  }

  snapshot() {
    return {
      minIntervalMs: this.minIntervalMs,
      activeModels: this.queues.size,
      health: Object.fromEntries(
        [...this.health.entries()].map(([key, value]) => [key, { ...value }]),
      ),
      recentFailures: this.traces.slice(-10).map((item) => ({
        ...item,
        detail: failureMessage(item.detail),
      })),
      activeBudgetBindings: this.usage.bindings.size,
    }
  }
}
