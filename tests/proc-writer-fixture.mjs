// Real Linux same-UID process with an unreadable /proc/<pid>/environ. No
// mocked /proc reads, credentials, production profile, or external messages.
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { processIdentity } from './recovery-proc.mjs'

const python = `
import ctypes,json,os,signal,sys
def report(stage):
 print(json.dumps({'stage':stage,'pid':os.getpid()}),flush=True)
def make_private():
 if ctypes.CDLL(None,use_errno=True).prctl(4,0,0,0,0)!=0:
  raise OSError(ctypes.get_errno(),'PR_SET_DUMPABLE failed')
if sys.argv[1]=='live':
 make_private()
 report('READY')
 sys.stdin.readline()
else:
 r,w=os.pipe()
 pid=os.fork()
 if pid==0:
  os.close(w)
  make_private()
  report('READY')
  os.read(r,1)
  os._exit(0)
 os.close(r)
 try:
  sys.stdin.readline()
  os.write(w,b'x')
  # waitid WNOWAIT observes termination without reaping the actual zombie.
  os.waitid(os.P_PID,pid,os.WEXITED|os.WNOWAIT)
  report('ZOMBIE')
  sys.stdin.readline()
 finally:
  try: os.kill(pid,signal.SIGKILL)
  except ProcessLookupError: pass
  os.waitpid(pid,0)
`

export async function unreadableWriter(t, mode = 'live') {
  const child = spawn('python3', ['-u', '-c', python, mode], { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  closed.catch(() => {})
  const next = async stage => {
    const line = await lines.next()
    if (line.done) throw new Error(`Writer fixture failed before ${stage}: ${stderr}`)
    const event = JSON.parse(line.value)
    if (event.stage !== stage) throw new Error(`Expected writer ${stage}, got ${event.stage}`)
    return event
  }
  // EOF releases both waits and the Python parent reaps its child. Await
  // stdio close as well as process exit; don't leak into the next /proc test.
  t.after(async () => { child.stdin.end(); await closed })
  const ready = await next('READY'), identity = await processIdentity(ready.pid)
  return { ...identity, closed, async exit() {
    child.stdin.write('EXIT\n')
    if (mode === 'zombie') await next('ZOMBIE')
    else await closed
  }, async reap() { child.stdin.end('REAP\n'); await closed } }
}
