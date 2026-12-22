/**
 * Reviewer isolation checks: the `egm_reviewer` spawn tool must start children in
 * the read-only preset, and the reviewer tool guard must keep only read/search
 * tools and deny every other call.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const require = createRequire(import.meta.url)
const reviewer = await import(pathToFileURL(require.resolve('../../adapters/dsh/reviewer-host.js')).href)
const tools = await import(pathToFileURL(require.resolve('../../adapters/dsh/reviewer-tools.js')).href)

/** Minimal Cordis-like context for the reviewer tool plugin. */
function createReviewerContext(options = {}) {
  const registeredTools = []
  const activations = []
  const createdListeners = []
  const guards = []
  const context = {
    effects: [],
    effect(callback) {
      const disposer = callback()
      this.effects.push(disposer)
      return typeof disposer === 'function' ? disposer : () => {}
    },
    on(event, listener) {
      if (event === 'agent/created') createdListeners.push(listener)
      return () => {}
    },
    get(name) {
      if (name === 'agentPresets') {
        if (options.withoutPresets === true) return undefined
        return {
          async list() {
            return options.presets ?? [{ id: 'egm-reviewer' }]
          },
          composedPreset(agentContext) {
            return options.composedPreset?.(agentContext)
          },
        }
      }
      return undefined
    },
    subagents: {
      ...(options.withoutProviderLookup ? {} : {
        getProvider(name) {
          return (options.providers ?? ['spawn']).includes(name) ? { name } : undefined
        },
      }),
      ...(options.legacyActivation ? { list: () => options.providers ?? ['spawn'] } : {}),
      async startActivation(spec) {
        activations.push(spec)
        return { childId: 'child-reviewer-1', name: 'agent-1', messageId: 'message-1', result: Promise.resolve({}), dispose: async () => {} }
      },
    },
    tools: {
      register(definition) {
        registeredTools.push(definition)
        return () => {}
      },
      guard(check) {
        guards.push(check)
        return () => {}
      },
    },
  }
  return { context, registeredTools, activations, createdListeners, guards }
}

test('the reviewer plugin registers the egm_reviewer tool and starts preset children', async () => {
  const { context, registeredTools, activations } = createReviewerContext()
  reviewer.apply(context)
  assert.equal(registeredTools.length, 1, 'one reviewer tool must be registered')
  const tool = registeredTools[0]
  assert.equal(tool.name, 'egm_reviewer')
  assert.equal(context.subagents.list, undefined, 'current DSH exposes getProvider(), not list()')
  assert.match(tool.description, /read-only/iu)
  assert.match(tool.description, /Name the persona file \(for persona-based reviewers\) and every input path/u)
  assert.match(tool.parameters.properties.prompt.description, /`Persona: <absolute path>`/u)
  assert.match(tool.parameters.properties.prompt.description, /egm-lite reviewer prompt carries its own role and rubric/u)
  assert.doesNotMatch(JSON.stringify(tool), /persona text/u)
  const result = await tool.execute(
    { description: 'comprehension reviewer', prompt: 'You are a naive reader.' },
    { agent: { id: 'parent-1' }, signal: new AbortController().signal },
  )
  assert.deepEqual(result, { kind: 'activation', subagentId: 'child-reviewer-1' })
  assert.equal(activations.length, 1, 'the tool must start exactly one activation')
  const spec = activations[0]
  assert.equal(spec.provider, 'spawn')
  assert.equal(spec.delivery, 'parent')
  assert.equal(spec.agentPreset, 'egm-reviewer', 'the child must mount the read-only preset')
  assert.equal(spec.maxDepth, 1, 'a reviewer must not be able to delegate further')
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'You are a naive reader.' }])
  assert.deepEqual(spec.parent, { id: 'parent-1' })
  assert.equal(spec.request, undefined, 'modern DSH must receive flattened activation fields')
  const empty = createReviewerContext()
  reviewer.apply(empty.context)
  const prompt = 'Mode: REVIEW\nTargetFile: /fixture/design.md\nGoldfishContext: []'
  await empty.registeredTools[0].execute({description:'empty context',prompt}, {
    agent:{id:'private-parent', history:['PARENT_SENTINEL']}, signal:new AbortController().signal,
  })
  assert.deepEqual(empty.activations[0].prompt, [{type:'text',text:prompt}])
  assert(!JSON.stringify(empty.activations[0].prompt).includes('PARENT_SENTINEL'))

})

test('legacy DSH activation receives its request envelope', async () => {
  const { context, registeredTools, activations } = createReviewerContext({ legacyActivation: true })
  reviewer.apply(context)
  const result = await registeredTools[0].execute(
    { description: 'legacy reviewer', prompt: 'Read design.md.' },
    { agent: { id: 'legacy-parent' }, signal: new AbortController().signal },
  )
  assert.deepEqual(result, { kind: 'activation', subagentId: 'child-reviewer-1' })
  assert.equal(activations.length, 1)
  assert.equal(activations[0].parent, undefined)
  assert.equal(activations[0].request.agentPreset, 'egm-reviewer')
  assert.equal(activations[0].request.maxDepth, 1)
  assert.deepEqual(activations[0].request.parent, { id: 'legacy-parent' })
  assert.deepEqual(activations[0].request.prompt, [{ type: 'text', text: 'Read design.md.' }])
})

test('a started reviewer cannot be messaged or resumed', async () => {
  const { context, registeredTools, guards } = createReviewerContext()
  reviewer.apply(context)
  const guard = (args) => guards.map((check) => check({ name: 'send_message', arguments: args })).find(Boolean)
  assert.equal(guard({ agent_id: 'child-reviewer-1', message: 'resend' }), undefined, 'unknown ids are not reviewers yet')
  assert.equal(guard({ agent: 'agent-1', message: 'resend' }), undefined, 'unknown names are not reviewers yet')
  await registeredTools[0].execute({ description: 'r', prompt: 'Persona: /p/agents/style.md' }, { agent: { id: 'parent' } })
  assert.equal(guard({ agent_id: 'child-reviewer-1', message: 'resend' }), reviewer.REUSE_DENIED)
  assert.equal(guard({ agent: 'agent-1', message: 'resend' }), reviewer.REUSE_DENIED, 'DSH 0.3 names the send_message target "agent"')
  assert.equal(guard({ agent_id: 'other-child', message: 'hi' }), undefined, 'other subagents keep send_message')
  assert.equal(guards.map((check) => check({ name: 'read', arguments: {} })).find(Boolean), undefined)
})

test('the reviewer tool fails closed when reviewer support is missing', async () => {
  const cases = [
    { options: { withoutPresets: true }, pattern: /agent-presets service/iu },
    { options: { providers: [] }, pattern: /spawn/iu },
    { options: { withoutProviderLookup: true }, pattern: /spawn/iu },
    { options: { presets: [{ id: 'standard' }] }, pattern: /not installed/iu },
    { options: { presets: [{ id: 'egm-reviewer', broken: 'missing guard module' }] }, pattern: /preset is broken/iu },
  ]
  for (const { options, pattern } of cases) {
    const { context, registeredTools, activations } = createReviewerContext(options)
    reviewer.apply(context)
    const tool = registeredTools[0]
    await assert.rejects(
      () => tool.execute({ description: 'x', prompt: 'y' }, { agent: { id: 'p' }, signal: new AbortController().signal }),
      pattern,
      `reviewer tool must fail closed for ${JSON.stringify(options)}`,
    )
    assert.equal(activations.length, 0)
  }
})

test('reviewer agents get every non-read tool hidden at the agent scope', () => {
  const restrictions = []
  const reviewerAgentContext = {
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    tools: {
      guard() { return () => {} },
      schemas() {
        return [
          { name: 'read' },
          { name: 'grep' },
          { name: 'egm_reviewer' },
          { name: 'working_directory' },
          { name: 'load_workspace_dependencies' },
        ]
      },
      restrict(filter) {
        restrictions.push(filter)
        return () => {}
      },
    },
  }
  const standardAgentContext = { ...reviewerAgentContext }
  const { context, createdListeners } = createReviewerContext({
    composedPreset: (agentContext) => (agentContext === reviewerAgentContext ? 'egm-reviewer' : 'standard'),
  })
  reviewer.apply(context)
  assert.equal(createdListeners.length, 1, 'the reviewer plugin must observe agent creation')
  createdListeners[0]({ agent: { ctx: standardAgentContext } })
  assert.equal(restrictions.length, 0, 'non-reviewer agents must not be restricted')
  createdListeners[0]({ agent: { ctx: reviewerAgentContext } })
  assert.equal(restrictions.length, 1, 'a reviewer agent must get one deny-list restriction')
  assert.deepEqual(restrictions[0].deny.sort(), ['egm_reviewer', 'load_workspace_dependencies', 'working_directory'].sort())
})

test('the reviewer guard hides non-read tools and denies every non-allowlisted call', () => {
  const restrictions = []
  const guards = []
  const context = {
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    tools: {
      schemas() {
        return [
          { name: 'read' },
          { name: 'grep' },
          { name: 'ops_read_files' },
          { name: 'write' },
          { name: 'edit' },
          { name: 'bash' },
          { name: 'session_event_read' },
          { name: 'ask_user_question' },
        ]
      },
      restrict(filter) {
        restrictions.push(filter)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
  }
  tools.apply(context)
  assert.equal(restrictions.length, 1, 'the guard plugin must restrict once')
  assert.deepEqual(
    restrictions[0].deny.sort(),
    ['ask_user_question', 'bash', 'edit', 'session_event_read', 'write'].sort(),
  )
  assert.equal(guards.length, 1, 'the guard plugin must register one guard')
  const guardFn = guards[0]
  assert.equal(guardFn({ name: 'read' }), undefined, 'read must be allowed')
  assert.equal(guardFn({ name: 'grep' }), undefined, 'grep must be allowed')
  assert.equal(guardFn({ name: 'ops_read_files' }), undefined, 'ops_read_files must be allowed')
  assert.match(guardFn({ name: 'write' }), /read-only/iu)
  assert.match(guardFn({ name: 'bash' }), /read-only/iu)
  assert.match(guardFn({ name: 'session_event_read' }), /read-only/iu)
  assert.match(guardFn({ name: 'ask_user_question' }), /read-only/iu)
  assert.match(guardFn({ name: 'ops_discover_tools' }), /read-only/iu, 'the scope-local discovery selector must be denied too')
})

test('the reviewer guard also reads the DSH 0.3 getAll() tool list', () => {
  const restrictions = []
  const guards = []
  const scopes = []
  const agentScope = { id: 'reviewer-agent' }
  const context = {
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    tools: {
      getAll(scope) {
        scopes.push(scope)
        return [{ name: 'read' }, { name: 'grep' }, { name: 'write' }, { name: 'ops_discover_tools' }]
      },
      restrict(filter) {
        restrictions.push(filter)
        return () => {}
      },
      guard(fn) {
        guards.push(fn)
        return () => {}
      },
    },
  }
  tools.apply(context, agentScope)
  assert.deepEqual(scopes, [agentScope], 'DSH 0.3 getAll must receive the viewing agent, not the unscoped root')
  assert.deepEqual(restrictions[0].deny.sort(), ['ops_discover_tools', 'write'])
  assert.equal(guards[0]({ name: 'read' }), undefined)
  assert.match(guards[0]({ name: 'write' }), /read-only/iu)
})

test('the reviewer host passes the agent scope to a DSH 0.3 reviewer tool list', () => {
  const restrictions = []
  const scopes = []
  const reviewerAgentContext = {
    effect(callback) {
      const disposer = callback()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    tools: {
      guard() { return () => {} },
      getAll(scope) {
        scopes.push(scope)
        return [{ name: 'read' }, { name: 'write' }, { name: 'cua_run_code' }]
      },
      restrict(filter) {
        restrictions.push(filter)
        return () => {}
      },
    },
  }
  const { context, createdListeners } = createReviewerContext({
    composedPreset: (agentContext) => (agentContext === reviewerAgentContext ? 'egm-reviewer' : 'standard'),
  })
  reviewer.apply(context)
  const reviewerAgent = { id: 'child-reviewer-1', ctx: reviewerAgentContext }
  createdListeners[0]({ agent: reviewerAgent })
  assert.deepEqual(scopes, [reviewerAgent])
  assert.deepEqual(restrictions[0].deny.sort(), ['cua_run_code', 'write'])
})


test('reviewer creation fails closed when host isolation cannot be installed', () => {
  const { context, createdListeners } = createReviewerContext({ composedPreset: () => 'egm-reviewer' })
  reviewer.apply(context)
  const installed = []
  const child = {
    effect: fn => fn(),
    tools: {
      guard(fn) { installed.push(fn); return () => {} },
      schemas() { return [{name:'write'}] },
      restrict() { throw new Error('unsupported scope restriction') },
    },
  }
  assert.throws(() => createdListeners[0]({agent:{ctx:child}}), /isolation failed.*unsupported scope restriction/)
  assert.equal(installed.length, 1)
  assert.match(installed[0]({name:'write'}), /read-only/)
})

test('invalid prompts and callers never start activations', async () => {
  const {context, registeredTools, activations} = createReviewerContext()
  reviewer.apply(context)
  for (const prompt of ['', '   ', undefined, [], 42]) {
    await assert.rejects(() => registeredTools[0].execute({prompt}, {agent:{id:'p'}}), /non-empty prompt/)
  }
  await assert.rejects(() => registeredTools[0].execute({prompt:'x'}, {}), /calling agent/)
  assert.deepEqual(activations, [])
})
