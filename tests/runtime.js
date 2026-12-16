import { registerHooks } from 'node:module'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

// Resolve the same built peers as the local dsh runtime.
const checkout = resolve(process.env.DSH_CHECKOUT ?? join(homedir(), 'deepseek-harness'))
const checkoutURL = pathToFileURL(checkout).href + '/'
const anchor = pathToFileURL(join(checkout, 'packages/core/agent-loop/package.json')).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (!specifier.startsWith('@deepseek-ai/') || context.parentURL?.startsWith(checkoutURL)) {
      return nextResolve(specifier, context)
    }
    return nextResolve(specifier, { ...context, parentURL: anchor })
  },
})
