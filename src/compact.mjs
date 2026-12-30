// Register in the preset's own command layer, including when a blank
// conversation switches presets after agent/created.
export const name = 'persistent-compact'
export const inject = ['commands']

export function apply(ctx) {
  ctx.commands.register({
    definitionId: 'dsh-codex-app-server/persistent-compact', name: 'compact',
    description: 'Compact this Codex thread without summarizing it in DSH',
    async handler(invocation) {
      return await invocation.agent.ctx.serial('dsh-codex/compact', invocation) ??
        { kind: 'error', text: 'Empty Persistent is unavailable.' }
    }
  })
}
