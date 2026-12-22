/**
 * Reviewer delegation for dsh-egm.
 *
 * Registers the `egm_reviewer` tool, which starts a Goldfish reviewer as a fresh
 * child agent in the `egm-reviewer` agent preset. That preset has no write tools,
 * no command or job tools, no user-question tool, no session-reading tools, and no
 * delegation tools, so reviewer isolation is enforced by the Harness rather than by
 * a persona instruction. `subagent_fork` is never used.
 *
 * The preset itself is declared in cordis.patch.yml and its tool guard is
 * `reviewer-tools.js`. This module owns the model-facing spawn tool and the
 * agent-scope restriction that keeps the reviewer's visible schema read-only.
 */
import { apply as applyReviewerTools } from './reviewer-tools.js'

export const name = 'dsh-egm-reviewer'

export const inject = ['tools', 'subagents', 'agents']

const REVIEWER_PRESET = 'egm-reviewer'

/** Exact refusal a parent gets when it tries to continue a finished or running reviewer. */
export const REUSE_DENIED = 'EGM Goldfish reviewers are single-use: do not message or resume a reviewer. Start a fresh egm_reviewer with the full prompt instead.'

/** The tool's model-facing schema: a description and a self-contained prompt. */
const PARAMETERS = {
  type: 'object',
  additionalProperties: false,
  properties: {
    description: {
      type: 'string',
      description: 'Short label for this reviewer activation, such as the reviewer role and the document under review.',
    },
    prompt: {
      type: 'string',
      description: 'The complete reviewer prompt, including every input path the fresh child needs; the child reads them itself. For persona-based EGM reviewers, include the envelope with `Persona: <absolute path>`; an egm-lite reviewer prompt carries its own role and rubric. The child sees none of this conversation.',
    },
  },
  required: ['description', 'prompt'],
}

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    kind: { type: 'string', enum: ['activation'] },
    subagentId: { type: 'string' },
  },
  required: ['kind', 'subagentId'],
}

/** Return the exact error text for a composition that cannot host reviewers. */
function reviewerSupportError(ctx) {
  if (ctx.get('agentPresets') === undefined) {
    return 'the agent-presets service is not composed, so the read-only egm-reviewer preset cannot be selected'
  }
  // DSH 0.2.2 exposes getProvider(), not the removed subagents.list().
  // Fail closed if the provider or provider lookup is unavailable.
  if (ctx.subagents.getProvider?.('spawn') === undefined) {
    return 'no in-process "spawn" subagent provider is composed'
  }
  return undefined
}

/**
 * Register the `egm_reviewer` tool and the agent-scope restriction that keeps the
 * reviewer's tool schema read-only.
 * @param {import('@deepseek-ai/cordis').Context} ctx owning plugin context.
 */
export function apply(ctx) {
  const presets = ctx.get('agentPresets')
  // Upstream: "Do not fork the conversation or resume a previous reviewer." DSH starts
  // every local child as continuable, so refuse follow-up messages to reviewers here.
  const reviewers = new Set()
  ctx.effect(() => ctx.tools.guard((exec) => {
    if (exec.name !== 'send_message') return undefined
    // DSH 0.3 names the send_message target `agent`; earlier releases used agent_id.
    const target = exec.arguments?.agent_id ?? exec.arguments?.agent
    return typeof target === 'string' && reviewers.has(target) ? REUSE_DENIED : undefined
  }))
  ctx.effect(() => ctx.on('agent/created', ({ agent }) => {
    if (presets === undefined) return
    try {
      if (presets.composedPreset(agent.ctx) !== REVIEWER_PRESET) return
      applyReviewerTools(agent.ctx, agent)
    } catch (error) {
      throw new Error(`egm_reviewer isolation failed: ${error instanceof Error ? error.message : String(error)}`, { cause: error })
    }
  }))

  const definition = {
    name: 'egm_reviewer',
    description:
      'Start a fresh-context, read-only Goldfish reviewer for an Elephant-Goldfish Model design review. '
      + 'The child runs in the read-only `egm-reviewer` agent preset: it can read and search files but cannot write, edit, run commands, ask the user, read this conversation, or delegate. '
      + 'Name the persona file (for persona-based reviewers) and every input path in `prompt`; the child reads them itself and sees none of this conversation. '
      + 'Use this tool only for EGM reviewer activations and never use `subagent` or `subagent_fork` for a review.',
    parameters: PARAMETERS,
    output: {
      schema: OUTPUT_SCHEMA,
      render(_args, value) {
        return [{ type: 'text', text: `started read-only EGM reviewer ${value.subagentId}` }]
      },
    },
    async execute(args, exec) {
      const supportError = reviewerSupportError(ctx)
      if (supportError !== undefined) throw new Error(`egm_reviewer unavailable: ${supportError}`)
      const parent = exec.agent
      if (parent === undefined) throw new Error('egm_reviewer requires a calling agent')
      const declared = await ctx.get('agentPresets').list()
      const preset = declared.find((preset) => preset.id === REVIEWER_PRESET)
      if (preset === undefined) {
        throw new Error(`egm_reviewer unavailable: the "${REVIEWER_PRESET}" agent preset is not installed; reinstall dsh-egm`)
      }
      if (preset.broken !== undefined) throw new Error(`egm_reviewer unavailable: the reviewer preset is broken: ${String(preset.broken)}`)
      if (typeof args.prompt !== 'string' || args.prompt.trim() === '') {
        throw new Error('egm_reviewer requires a non-empty prompt')
      }
      const request = {
        prompt: [{ type: 'text', text: args.prompt }],
        parent,
        agentPreset: REVIEWER_PRESET,
        // Depth 1 admits this child and forbids it from delegating further.
        maxDepth: 1,
      }
      // DSH 0.2.1-rc.5 expects { request }; 0.2.2-rc.3 accepts the
      // activation fields directly and has removed the legacy list() API.
      // Select the matching shape before dispatch rather than retrying a
      // possibly side-effecting activation on error.
      const activationInput = typeof ctx.subagents.list === 'function' ? { request } : request
      const activation = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: typeof args.description === 'string' && args.description.trim() !== '' ? args.description : 'EGM Goldfish reviewer',
        ...activationInput,
        signal: exec.signal,
        delivery: 'parent',
      })
      reviewers.add(activation.childId)
      if (typeof activation.name === 'string') reviewers.add(activation.name)
      return { kind: 'activation', subagentId: activation.childId }
    },
  }
  ctx.effect(() => ctx.tools.register(definition))
}
