// Actual Host launcher + published HTTP proxy API; all peers are local fixtures.
import assert from 'node:assert/strict'
import { createServer as httpServer, request as httpRequest } from 'node:http'
import { createServer as httpsServer } from 'node:https'
import { connect } from 'node:net'
import { execFileSync, spawn } from 'node:child_process'
import { readFile, writeFile, mkdir, mkdtemp, copyFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { verifyPreparedHost, isolatedEnv } from '../ops/host-security/common.mjs'

process.umask(0o077)
const [flag, prefix] = process.argv.slice(2)
assert.equal(flag, '--prefix', 'Supply --prefix /tmp/<prepared>/maintained')
const host = await verifyPreparedHost(prefix)
const root = await mkdtemp(join(tmpdir(), 'mbot-host-security-http.'))
const env = isolatedEnv(root)
const key = join(root, 'tls.key'), cert = join(root, 'tls.crt')
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
  '-days', '1', '-subj', '/CN=fixture.dsh.invalid', '-addext', 'subjectAltName=DNS:fixture.dsh.invalid'], { env, stdio: 'ignore' })
const originRequests = [], tunnels = [], sockets = new Set()
let redirectTo
const handler = (req, res) => {
  originRequests.push({ path: req.url, proxyAuthorization: req.headers['proxy-authorization'] ?? null })
  if (req.url === '/redirect') { res.writeHead(302, { location: redirectTo }); res.end(); return }
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify({ proxyAuthorization: req.headers['proxy-authorization'] ?? null,
    authorization: req.headers.authorization ?? null, cookie: req.headers.cookie ?? null }))
}
const plain = httpServer(handler), secure = httpsServer({ key: await readFile(key), cert: await readFile(cert) }, handler)
const forwarded = []
const proxy = httpServer((req, res) => {
  const url = new URL(req.url)
  assert.ok(['fixture.dsh.invalid', 'other.dsh.invalid'].includes(url.hostname))
  assert.equal(req.headers['proxy-authorization'], 'Basic ' + Buffer.from('fixture-user:fixture-password').toString('base64'))
  forwarded.push(url.hostname)
  const headers = { ...req.headers }; delete headers['proxy-authorization']
  const upstream = httpRequest({ hostname: '127.0.0.1', port: Number(url.port), method: req.method, path: url.pathname, headers, agent: false }, response => {
    res.writeHead(response.statusCode, response.headers); response.pipe(res)
  })
  upstream.on('error', () => { res.writeHead(502); res.end() }); req.pipe(upstream)
})
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
for (const server of [plain, secure, proxy]) {
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  await listen(server)
}
proxy.on('connect', (req, client, head) => {
  const url = new URL('http://' + req.url)
  assert.ok(['fixture.dsh.invalid', 'other.dsh.invalid', 'bad.dsh.invalid'].includes(url.hostname))
  assert.ok([plain.address().port, secure.address().port].includes(Number(url.port)))
  assert.equal(req.headers['proxy-authorization'], 'Basic ' + Buffer.from('fixture-user:fixture-password').toString('base64'))
  tunnels.push({ hostname: url.hostname, port: Number(url.port) })
  const upstream = connect(Number(url.port), '127.0.0.1', () => {
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length) upstream.write(head)
    client.pipe(upstream); upstream.pipe(client)
  })
  sockets.add(upstream); upstream.on('close', () => sockets.delete(upstream))
  upstream.on('error', () => client.destroy()); client.on('error', () => upstream.destroy())
  client.on('close', () => upstream.destroy())
})
const repo = dirname(dirname(fileURLToPath(import.meta.url)))
await mkdir(join(root, 'dsh-home/profiles'), { recursive: true })
await copyFile(join(repo, 'ops/host-security/http-probe.mjs'), join(root, 'probe.mjs'))
await writeFile(join(root, 'package.json'), JSON.stringify({ private: true, type: 'module' }))
const result = join(root, 'result.json')
redirectTo = `http://other.dsh.invalid:${plain.address().port}/`
const config = { hostPackage: host.hostPackage, result, http: `http://fixture.dsh.invalid:${plain.address().port}/`,
  https: `https://fixture.dsh.invalid:${secure.address().port}/`, badTls: `https://bad.dsh.invalid:${secure.address().port}/`,
  direct: `http://127.0.0.1:${plain.address().port}/`, proxy: `http://fixture-user:fixture-password@127.0.0.1:${proxy.address().port}` }
const command = join(prefix, 'bin/dsh')
const run = (argv, name, launchEnv = env) => new Promise((accept, reject) => {
  const chunks = []
  const child = spawn(command, argv, { cwd: root, env: launchEnv, stdio: ['ignore', 'pipe', 'pipe'] })
  const timer = setTimeout(() => child.kill('SIGKILL'), 60_000)
  child.stdout.on('data', b => chunks.push(b)); child.stderr.on('data', b => chunks.push(b))
  child.on('error', reject)
  child.on('close', async code => {
    clearTimeout(timer)
    await writeFile(join(root, name), Buffer.concat(chunks))
    code === 0 ? accept() : reject(new Error(`Host HTTP probe failed (${code}); inspect ${root}`))
  })
})
try {
  await run(['--profile', 'security-http', '--from-default-profile', 'web', '--dump-config'], 'default.log')
  await writeFile(join(root, 'dsh-home/profiles/security-http/cordis.patch.yml'),
    `- insert:\n    - id: security-http-probe\n      name: ${JSON.stringify(join(root, 'probe.mjs'))}\n      config: ${JSON.stringify(config)}\n`)
  await run(['--profile', 'security-http', '--no-open', '--host', '127.0.0.1', '--port', '0'], 'host.log',
    { ...env, HTTP_PROXY: config.proxy, HTTPS_PROXY: config.proxy, NO_PROXY: 'bypass.invalid', NODE_EXTRA_CA_CERTS: cert })
  const report = JSON.parse(await readFile(result, 'utf8'))
  assert.equal(report.success, true)
  assert.ok(tunnels.some(t => t.port === secure.address().port))
  assert.ok(forwarded.length > 0)
  assert.ok(originRequests.every(r => r.proxyAuthorization === null))
  await writeFile(join(root, 'report.json'), JSON.stringify({ ...report, node: process.version, host: host.host,
    undici: host.undici, tunnels: tunnels.length, httpForwarded: forwarded.length, originRequests: originRequests.length }, null, 2) + '\n')
  console.log(JSON.stringify({ passed: true, host: host.host, node: process.version, undici: host.undici, report: join(root, 'report.json') }))
} finally {
  for (const socket of sockets) socket.destroy()
  for (const server of [plain, secure, proxy]) server.close()
}
