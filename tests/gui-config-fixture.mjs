// Local-only catalog/stream observer in the disposable, installed Web profile.
import { appendFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

export const inject = ['llm', 'credentials']
export function apply(ctx) {
  const root = process.env.MBOT_GUI_CONFIG_ROOT
  void setup(ctx, root).catch(error => writeFile(join(root, 'fixture-error.txt'), error.stack ?? String(error)))
}
async function setup(ctx, root) {
  const fromPackage = createRequire(process.env.MBOT_GUI_PACKAGE)
  const { LlmAdapter } = await import(fromPackage.resolve('@deepseek-ai/dsh-llm'))
  const originalFetch = globalThis.fetch
  globalThis.fetch = (...args) => {
    const input = args[0], url = typeof input === 'string' || input instanceof URL ? String(input) : input.url
    if (!/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::|\/)/u.test(url)) throw new Error('Configuration fixture refuses external requests')
    return originalFetch(...args)
  }
  ctx.effect(() => () => { globalThis.fetch = originalFetch })
  class Local extends LlmAdapter {
    async listModels(provider) { return ['first', 'second'].map(id => ({ provider, id, name: id })) }
    // Native model switching reserves the default 64K compaction headroom.
    async resolveModel(provider, model) { return { provider, id: model, name: model, context: { contextWindow: 262144 } } }
    async *stream(request) {
      const text = request.messages.filter(message => message.role === 'user').flatMap(message => message.content)
        .filter(block => block.type === 'text' && /^config-[ab]-/u.test(block.text)).at(-1)?.text
      const runtime = ctx.get('mbotRuntime')
      appendFileSync(join(root, 'requests.jsonl'), JSON.stringify({ sessionId: request.sessionId,
        provider: request.provider, model: request.model, purpose: request.purpose ?? null, text,
        workers: runtime?.workersEnabled, compactMaxBytes: runtime?.compactMaxBytes }) + '\n')
      if (!request.purpose && !text) throw new Error('Unexpected configuration fixture business request')
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: request.purpose ? 'Configuration fixture' : `GUI reply: ${text}` } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['mbot-config-one', 'mbot-config-two'], new Local())
  ctx.llm.registerConfigurableProviders(['mbot-config-one', 'mbot-config-two'].map(provider => ({
    provider, displayName: provider, settingsNs: 'fixture-unconfigured', settingsPath: [],
    nativeAuth: { env: ['MBOT_CONFIG_FIXTURE_KEY'], oauth: false },
  })))
  // A disposable value exercises the actual Credentials service. It is never used for a request.
  await ctx.credentials.set('MBOT_CONFIG_FIXTURE_KEY', 'isolated-configuration-fixture-value')
  ctx.on('session/event', (session, event) => appendFileSync(join(root, 'events.jsonl'), JSON.stringify({ sessionId: session.id, event }) + '\n'))
  await writeFile(join(root, 'fixture-ready'), '')
}
