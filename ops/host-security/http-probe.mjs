// Loaded by the actual maintained Web Host; its launcher installs the policy.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { writeFile } from 'node:fs/promises'
import { setImmediate } from 'node:timers/promises'
export const inject = ['appExit']
export function apply(ctx, config) {
  void setImmediate().then(async () => {
    const require = createRequire(config.hostPackage)
    const proxy = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-http-proxy')))
    const fixed = createRequire(require.resolve('@deepseek-ai/dsh-http-proxy/package.json'))('undici')
    assert.equal(globalThis.fetch, fixed.fetch)
    assert.equal(globalThis.WebSocket, fixed.WebSocket)
    assert.equal(globalThis[Symbol.for('dsh-mbot.host-security')]?.undici, '8.14.1')
    const lookup = object => ({ get: name => object[name] === undefined ? undefined : { value: object[name] } })
    const read = async (url, options = {}) => {
      const response = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) })
      assert.equal(response.status, 200)
      return response.json()
    }
    assert.equal(proxy.proxyRouteFor(new URL(config.http)).proxied, true)
    assert.equal(proxy.proxyRouteFor(new URL(config.https)).proxied, true)
    assert.equal(proxy.proxyRouteFor(new URL(config.direct)).proxied, false)
    assert.equal(proxy.proxyRouteFor(new URL('http://bypass.invalid')).proxied, false)
    const http = await read(config.http)
    const https = await read(config.https)
    const direct = await read(config.direct)
    for (const r of [http, https, direct]) assert.equal(r.proxyAuthorization, null)
    const redirected = await read(config.http + 'redirect', { headers: { authorization: 'fixture-origin-secret', cookie: 'fixture-cookie' } })
    assert.equal(redirected.authorization, null)
    assert.equal(redirected.cookie, null)
    // An independently owned dispatcher uses the same policy and HTTP/1.1 option.
    const dispatcher = await proxy.createRouteDispatcher(lookup({ HTTP_PROXY: config.proxy, HTTPS_PROXY: config.proxy }), { allowH2: false })
    assert.equal((await read(config.http, { dispatcher })).proxyAuthorization, null)
    await dispatcher.close()
    const child = proxy.proxyEnvironmentForChild()
    assert.equal(child.HTTP_PROXY, config.proxy)
    assert.equal(child.NODE_USE_ENV_PROXY, '1')
    assert.ok(child.NO_PROXY.includes('127.0.0.1'))
    assert.ok(Object.values(proxy.clearedProxyEnv()).every(v => v === undefined))
    // A nested direct policy restores the launcher's route on disposal.
    const disposeDirect = await proxy.installProxyFromEnvironment(lookup({}), () => {}, { allowH2: false })
    assert.equal(proxy.proxyRouteFor(new URL(config.http)).proxied, false)
    await read(config.direct)
    await disposeDirect()
    assert.equal(proxy.proxyRouteFor(new URL(config.http)).proxied, true)
    // Invalid certificate names MUST remain rejected after the dependency edit.
    await assert.rejects(fetch(config.badTls, { signal: AbortSignal.timeout(5000) }), error => {
      for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
        if (current.code === 'ERR_TLS_CERT_ALTNAME_INVALID') return true
      }
      return false
    })
    const diagnostics = []
    const disposeUnsupported = await proxy.installProxyFromEnvironment(lookup({ HTTPS_PROXY: 'socks5://fixture.invalid:1' }), m => diagnostics.push(m))
    assert.equal(proxy.proxyRouteFor(new URL(config.https)).proxied, false)
    assert.equal(diagnostics.length, 1)
    await disposeUnsupported()
    await writeFile(config.result, JSON.stringify({ success: true, launcherPolicy: true, httpForward: true, globalsFromFixedUndici: true, builtinUndici: process.versions.undici, httpsConnect: true,
      loopbackBypass: true, noProxyBypass: true, noProxyCredentialsAtOrigin: true, redirectCredentialsStripped: true,
      scopedDispatcher: true, childEnvironment: true, nestedDisposal: true, tlsNameRejected: true, unsupportedSchemeRejected: true }, null, 2) + '\n')
    ctx.appExit(0)
  }).catch(async error => {
    await writeFile(config.result, JSON.stringify({ success: false, error: String(error), stack: error.stack }))
    ctx.appExit(1)
  })
}
