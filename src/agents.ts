import type { RuntimePluginContext } from "./context.js"
import type { ParsedAdvisor, ParsedOptions } from "./options.js"
import { advisorAgentID } from "./options.js"
import { BASE_POLICY } from "./prompt.js"

export async function registerAdvisorAgents(
  ctx: RuntimePluginContext,
  options: ParsedOptions,
): Promise<{ dispose: () => Promise<void> }> {
  return ctx.agent.transform((agents) => {
    for (const advisor of options.advisors) {
      if (!advisor.enabled) continue
      const id = advisorAgentID(advisor.slug)
      agents.update(id, (agent) => {
        agent.description = `Passive reviewer: ${advisor.name}`
        agent.mode = "all"
        agent.hidden = true
        agent.system = BASE_POLICY
        agent.permissions = [{ action: "*", resource: "*", effect: "deny" }]
        if (advisor.model) {
          agent.model = {
            id: advisor.model.modelID,
            providerID: advisor.model.providerID,
            variant: advisor.model.variant,
          }
        } else if (options.defaultModel) {
          agent.model = {
            id: options.defaultModel.modelID,
            providerID: options.defaultModel.providerID,
            variant: options.defaultModel.variant,
          }
        }
      })
    }
  })
}
