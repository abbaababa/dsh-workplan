// Test-only request selector. It never reads credentials or changes profile files.
// The rewritten workplan remains loaded from this workspace by the adjacent patch.
export function apply(ctx) {
  ctx.on('agent/pre-step', async (payload, next) => {
    const model = String(process.env.DSH_WORKPLAN_TEST_MODEL || '').trim()
    if (!model) return next()
    const provider = String(process.env.DSH_WORKPLAN_TEST_PROVIDER || 'openrouter').trim()
    const current = payload?.agent?.model?.current?.()
    if (current?.provider !== provider || current?.model !== model) {
      console.error(`[ruflo-fixture] provider=${provider} model=${model}`)
      payload.agent.model.select({ provider, model })
    }
    return next()
  })
}
