// End-to-end fixture check (Node 24, isolated Docker + real journalctl).
// usage: node protected-host.mjs <release-dir> <web-dir> <fixture-image>
// Fixture image needs Python 3, curl, systemd utilities and systemd-journal-remote.
// PID 1 is not systemd: emulate service lifecycle only; native readers unchanged.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'

const [release, web, image] = process.argv.slice(2)
if (!release || !web || !image) throw new Error('usage: protected-host.mjs <release-dir> <web-dir> <fixture-image>')
const { BASIC, call, enrollAgent, startServer, sleep } = await import(`${resolve(web)}/test/helpers/server.mjs`)
const sh = (exe, args, options = {}) => execFileSync(exe, args, { encoding: 'utf8', stdio: 'pipe', timeout: 30_000, ...options }).trim()
const docker = (...args) => sh('docker', args)
const id = randomUUID().replaceAll('-', '').slice(0, 12)
const host = `sm-protected-host-${id}`
const selected = `sm-protected-selected-${id}`
const other = `sm-protected-sibling-${id}`
const system = `protected-${id}`
const port = 20000 + Number.parseInt(id.slice(0, 4), 16) % 30000
const machine = '3434f011697142e0bd60bc843d335000'
const unit = 'sm-selected-fixture.service'
const otherUnit = 'sm-sibling-fixture.service'
const helper = '/usr/local/libexec/servomon-log-host'
const collector = 'servomon-agent'
const state = '/var/lib/servomon-agent'
const root = '/etc/servomon-logs'
const journal = `journal:${machine}/${unit}`
const siblingJournal = `journal:${machine}/${otherUnit}`
const ids = []
const run = (...args) => docker('exec', host, ...args)
const asAgent = (...args) => run('runuser', '-u', collector, '--', ...args)
const agent = (...args) => asAgent('servomon-agent', 'logs', ...args)
const pty = (cmd, answer) => sh('docker', ['exec', '-i', host, 'script', '-qefc', cmd, '/dev/null'], { input: answer })
const refuse = (f, match) => {
  assert.throws(f, (e) => new RegExp(match, 'i').test(`${e.stdout}\n${e.stderr}`))
}
const until = async (fn, reason, timeout = 36_000) => {
  const deadline = Date.now() + timeout
  do {
    const found = await fn()
    if (found) return found
    await sleep(400)
  } while (Date.now() < deadline)
  throw new Error(reason)
}
function startReview(code, next, approveHost = true, beforeFinish) {
  const child = spawn('docker', ['exec', '-i', host, 'script', '-qefc', `runuser -u ${collector} -- servomon-agent logs review ${code}`, '/dev/null'])
  let log = ''
  let stage = 0
  const completion = new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error(`review timed out: ${log}`)) }, 25_000)
    child.stdout.on('data', (data) => {
      log += data
      try {
        if (!stage && log.includes('Decision [')) {
          stage = 1
          child.stdin.write(`${next}\n`)
        }
        if (stage === 1 && log.includes('type yes to finish')) {
          stage = 2
          const command = log.split('\n').find((line) => line.includes(`sudo ${helper} grant`)).trim().slice('sudo '.length)
          assert.ok(!command.includes(code))
          if (approveHost) {
            assert.match(pty(command, 'yes\n'), /authorized locally/)
            beforeFinish?.()
            child.stdin.write('yes\n')
          } else {
            refuse(() => pty(command, 'no\n'), 'grant cancelled')
            child.stdin.write('\n')
          }
        }
      } catch (error) {
        clearTimeout(timer)
        child.kill()
        reject(error)
      }
    })
    child.stderr.on('data', (data) => log += data)
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, log }) })
    child.on('error', reject)
  })
  return completion
}

const server = await startServer()
let stoppedServer = false
try {
  const { token } = await enrollAgent(server.base, system)
  const fingerprint = createHash('sha256').update(token).digest('hex')
  const engine = docker('info', '--format', '{{.ID}}')
  const container = (name, marker) => {
    const cid = docker('run', '-d', '--network', 'none', '--name', name, '--log-driver', 'json-file', 'busybox', 'sh', '-c',
      `while :; do echo ${marker}; echo '${marker} password=fixture-secret' >&2; sleep 1; done`)
    ids.push(cid)
    return cid
  }
  const selectedId = container(selected, 'protected-selected-docker')
  const siblingId = container(other, 'protected-sibling-docker')
  const source = `docker:${engine}/${selectedId}`
  const sibling = `docker:${engine}/${siblingId}`
  ids.push(docker('run', '-d', '--name', host, '--network', 'host',
    '--mount', 'type=bind,src=/var/run/docker.sock,dst=/run/docker.sock,readonly',
    '--mount', `type=bind,src=${resolve(release)},dst=/release,readonly`,
    image, 'sleep', '300'))
  run('sh', '-ceu', `
    printf '%s\n' ${machine} >/etc/machine-id
    install -d -m 700 /var/log/journal/${machine}
    for unit in ${unit} ${otherUnit}; do
      printf '[Service]\nExecStart=/bin/true\n' >"/etc/systemd/system/$unit"
    done
    mv /usr/bin/systemctl /usr/bin/systemctl.real
    cat >/usr/bin/systemctl <<'SH'
#!/bin/sh
set -eu
case "$1" in
  list-*) exec /usr/bin/systemctl.real "$@" ;;
  daemon-reload) exit 0 ;;
  show) exit 0 ;;
  stop|disable)
    for unit in "$@"; do
      file=/run/"$unit".fixture-pid
      if [ -f "$file" ]; then kill "$(cat "$file")" || :; rm -f "$file"; fi
    done ;;
  is-active) test -f /run/"$3".fixture-pid ;;
  restart|enable)
    unit=$(printf '%s\n' "$@" | tail -n 1)
    systemctl stop "$unit"
    case "$unit" in
      servomon-agent.service)
        if grep -q 'User=servomon-agent' /etc/systemd/system/servomon-agent.service; then
          cd /var/lib/servomon-agent
          nohup runuser -u servomon-agent -- /opt/servomon-agent/servomon-agent </dev/null >>/tmp/fixture-agent.log 2>&1 &
        else
          exit 0
        fi ;;
      servomon-log-exporter@*.service)
        kind=\${unit#*@}; kind=\${kind%.service}
        nohup /usr/local/libexec/servomon-log-host serve "$kind" </dev/null >>/tmp/fixture-exporter.log 2>&1 & ;;
      *) exit 1 ;;
    esac
    echo "$!" >/run/"$unit".fixture-pid ;;
  *) exit 1 ;;
esac
SH
    chmod 755 /usr/bin/systemctl
    printf '%s\n' ${token} >/run/test-token
    chmod 600 /run/test-token
    # Installer writes initial config as the real collector; a pre-enrolled
    # fixture credential avoids a human-only pairing step during this check.
    (
      while ! test -f ${state}/.env; do sleep .01; done
      runuser -u ${collector} -- sh -c 'printf "AGENT_TOKEN=%s\\nPORT=%s\\n" "$1" "$2" >>${state}/.env' sh "$(cat /run/test-token)" ${port}
    ) >/tmp/fixture-enroll.log 2>&1 &
    SERVOMON_RELEASE_BASE_URL=/release sh /release/install.sh --restricted --server ${server.base} --name ${system}
  `)
  run('systemd-analyze', 'verify', '/etc/systemd/system/servomon-agent.service',
    '/etc/systemd/system/servomon-log-exporter@docker.service', '/etc/systemd/system/servomon-log-exporter@journal.service')
  const identity = asAgent('id')
  assert.match(identity, /uid=[1-9][0-9]*\(servomon-agent\)/)
  assert.equal(asAgent('id', '-G'), asAgent('id', '-g'))
  const probe = `import socket; s=socket.socket(socket.AF_UNIX); s.connect('/run/docker.sock')`
  refuse(() => asAgent('python3', '-c', probe), 'Permission denied')
  assert.equal(asAgent('sh', '-c', 'test ! -w /opt/servomon-agent/servomon-agent && test ! -w /etc/servomon-logs/install.json && test ! -w /usr/local/libexec/servomon-log-host; echo $?'), '0')
  assert.match(agent('scan'), /Docker inventory unavailable/)
  refuse(() => agent('scan', '--protected', 'docker'), 'host administrator')
  refuse(() => run('servomon-agent', 'logs', 'scan', '--protected', 'docker'), 'cancelled')
  refuse(() => pty('servomon-agent logs scan --protected docker', 'no\n'), 'cancelled')
  const scan = pty('servomon-agent logs scan --protected docker', 'yes\n')
  assert.ok(scan.includes(source) && scan.includes(sibling) && !scan.includes('fixture-secret'))
  assert.equal(run('sh', '-c', `find ${root}/docker -name '*.json' | wc -l`), '0')

  const catalog = async () => (await call(server.base, '/api/logs/sources', { auth: BASIC })).body.systems.find((row) => row.system === system)?.sources
  assert.deepEqual(await until(async () => await catalog(), 'inventory did not sync'), [])
  refuse(() => agent('share', source, '--allow-capture'), 'requires a local dashboard request')
  agent('share', source, '--list-only')
  await until(async () => (await catalog())?.some((row) => row.id === source), 'protected Docker source did not list')
  const request = async (sourceId) => {
    const enrollment = (await catalog())?.find((row) => row.id === sourceId)?.requestEnrollment
    assert.ok(enrollment, `missing request enrollment for ${sourceId}`)
    const result = await call(server.base, '/api/logs/access-requests', {
      method: 'POST', auth: BASIC, json: { system, enrollment, source: sourceId, destination: server.base },
    })
    assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result))
    return result.body.code
  }
  const control = (sourceId, mode) => call(server.base, '/api/logs/capture', { method: 'POST', auth: BASIC, json: { system, source: sourceId, mode, ...(mode === 'debug' ? { minutes: 15 } : {}) } })
  const entries = async (sourceId) => (await call(server.base, '/api/logs/query', { method: 'POST', auth: BASIC, json: { system, source: sourceId } })).body.entries
  assert.equal((await control(source, 'always')).status, 403)
  assert.match((await startReview(await request(source), '3')).log, /Request denied/)
  assert.equal(run('sh', '-c', `find ${root}/docker -name '*.json' | wc -l`), '0')
  const pendingCode = await request(source)
  const cancelled = await startReview(pendingCode, '1', false)
  assert.notEqual(cancelled.status, 0)
  assert.match(cancelled.log, /Review cancelled/)
  assert.equal(run('sh', '-c', `find ${root}/docker -name '*.json' | wc -l`), '0')
  agent('share', sibling, '--list-only')
  const stale = await startReview(pendingCode, '1', true, () => {
    assert.match(sh('docker', ['exec', host, 'runuser', '-u', collector, '--',
      'servomon-agent', 'logs', 'remove', sibling], { timeout: 5_000 }), /Applied locally/)
  })
  assert.notEqual(stale.status, 0, stale.log)
  assert.match(stale.log, /local policy changed since this preview/)
  assert.equal(run('sh', '-c', `find ${root}/docker -name '*.json' | wc -l`), '0', 'stale approval left an orphan grant')
  const review = await startReview(pendingCode, '1')
  assert.equal(review.status, 0, review.log)
  assert.match(review.log, /Approved locally/)
  const uploaded = await until(async () => (await entries(source))?.find((e) => e.message.includes('[REDACTED]')), 'approved Docker did not upload')
  assert.match(uploaded.message, /protected-selected-docker/)
  assert.deepEqual(await entries(sibling), [])
  assert.equal((await control(source, 'always')).status, 403)

  const dockerGrant = JSON.parse(run('sh', '-c', `cat ${root}/docker/*.json`))
  const open = (handle, scope = fingerprint, lease = Date.now() + 10_000, cursor = '-') => `OPEN ${handle} ${scope} 0 ${cursor} ${lease}`
  const socketScript = `import socket,sys\ns=socket.socket(socket.AF_UNIX);s.settimeout(4);s.connect(sys.argv[1]);s.sendall((sys.argv[2]+'\\n').encode());print(s.makefile().readline().strip())`
  const readerSocket = '/run/servomon-logs-docker/reader.sock'
  for (const denied of [open(sibling), open(randomUUID()), open(dockerGrant.handle, '0'.repeat(64)), open(dockerGrant.handle, fingerprint, 1)]) {
    assert.equal(asAgent('python3', '-c', socketScript, readerSocket, denied), 'DENIED')
  }
  run('useradd', '--system', '--user-group', '--groups', collector, 'fixture-foreign')
  refuse(() => run('runuser', '-u', 'fixture-foreign', '--', 'python3', '-c', socketScript, readerSocket, open(dockerGrant.handle)), 'Connection reset|Broken pipe')
  const openReader = spawn('docker', ['exec', host, 'runuser', '-u', collector, '--', 'python3', '-u', '-c',
    `${socketScript.replace('print(s.makefile().readline().strip())', "r=s.makefile(); print(r.readline().strip()); r.read(); print('CLOSED')")}`, readerSocket, open(dockerGrant.handle, fingerprint, Date.now() + 20_000)])
  let stream = ''
  const closed = new Promise((resolve) => openReader.on('close', resolve))
  openReader.stdout.on('data', (data) => stream += data)
  await until(() => stream.includes('OK'), 'approved reader did not open', 4_000)
  agent('share', source, '--list-only')
  await until(() => stream.includes('CLOSED'), 'active reader did not close on local revoke', 3_000)
  assert.equal(await closed, 0)
  assert.equal(asAgent('python3', '-c', socketScript, readerSocket, open(dockerGrant.handle)), 'DENIED')
  await until(async () => (await catalog())?.find((row) => row.id === source)?.capture === null, 'dashboard did not apply local revoke')

  run('sh', '-ceu', `
    base=/var/log/journal/${machine}
    boot=$(tr -d '-' </proc/sys/kernel/random/boot_id)
    ts=$(($(date +%s)+120))000000
    /usr/lib/systemd/systemd-journal-remote --output="$base/system.journal" - <<EOF
__REALTIME_TIMESTAMP=$ts
__MONOTONIC_TIMESTAMP=1000
_BOOT_ID=$boot
_MACHINE_ID=${machine}
_SYSTEMD_UNIT=${unit}
PRIORITY=2
MESSAGE=protected-selected-journal

__REALTIME_TIMESTAMP=$ts
__MONOTONIC_TIMESTAMP=1001
_BOOT_ID=$boot
_MACHINE_ID=${machine}
_SYSTEMD_UNIT=${otherUnit}
UNIT=${unit}
SYSLOG_IDENTIFIER=${unit}
PRIORITY=2
MESSAGE=protected-sibling-journal-forged-hints

__REALTIME_TIMESTAMP=$((ts+1))
__MONOTONIC_TIMESTAMP=1002
_BOOT_ID=$boot
_MACHINE_ID=${machine}
_SYSTEMD_UNIT=${unit}
PRIORITY=2
MESSAGE=protected-selected-journal-resumed

EOF
    chmod 600 "$base/system.journal"
    journalctl --system --verify
  `)
  const native = run('journalctl', '--system', '--no-pager', '--quiet', '-o', 'cat')
  assert.match(native, /protected-selected-journal/)
  assert.match(native, /protected-sibling-journal-forged-hints/)
  const direct = asAgent('sh', '-c', 'journalctl --system --no-pager --quiet -o cat 2>/dev/null || :')
  assert.equal(direct, '')
  const journalScan = pty('servomon-agent logs scan --protected journal', 'yes\n')
  assert.ok(journalScan.includes(journal) && journalScan.includes(siblingJournal) && !journalScan.includes('forged-hints'), journalScan)
  agent('share', journal, '--list-only')
  await until(async () => (await catalog())?.some((row) => row.id === journal), 'protected journal source did not list')
  const journalReview = await startReview(await request(journal), '2')
  assert.equal(journalReview.status, 0, journalReview.log)
  assert.match(journalReview.log, /Approved locally/)
  await until(async () => (await catalog())?.find((row) => row.id === journal)?.access === 'capture', 'reusable journal grant did not sync')
  assert.deepEqual(await entries(journal), [])
  assert.equal((await control(journal, 'always')).status, 200)
  const journalMessages = ['protected-selected-journal', 'protected-selected-journal-resumed']
  const lines = await until(async () => {
    const records = await entries(journal)
    return records?.length >= journalMessages.length ? records : null
  }, 'approved journal source did not upload both records')
  assert.deepEqual(lines.map(({ message, stream }) => [message, stream]).sort(),
    journalMessages.map((message) => [message, 'journal']))
  assert.deepEqual(await entries(siblingJournal), [])
  const journalGrant = JSON.parse(run('sh', '-c', `cat ${root}/journal/*.json`))
  const journalSocket = '/run/servomon-logs-journal/reader.sock'
  assert.equal(asAgent('python3', '-c', socketScript, journalSocket, open(siblingJournal)), 'DENIED')
  const readJournal = (cursor, count) => asAgent('python3', '-c',
    socketScript.replace('print(s.makefile().readline().strip())',
      'r=s.makefile(); print("\\n".join(r.readline().strip() for _ in range(int(sys.argv[3]))))'),
    journalSocket, open(journalGrant.handle, fingerprint, Date.now() + 10_000, cursor), String(count)).split('\n')
  const [initialStatus, anchor, next] = readJournal('-', 3)
  assert.equal(initialStatus, 'OK')
  const first = JSON.parse(anchor)
  const second = JSON.parse(next)
  assert.equal(first.MESSAGE, journalMessages[0])
  assert.equal(second.MESSAGE, journalMessages[1])
  assert.ok(first.__CURSOR)
  const [resumeStatus, resumed] = readJournal(first.__CURSOR, 2)
  assert.equal(resumeStatus, 'OK')
  assert.deepEqual(JSON.parse(resumed), second)
  const siblingCursor = JSON.parse(run('journalctl', '--system', '--no-pager', '--quiet',
    '--output=json', '--lines=1', `_SYSTEMD_UNIT=${otherUnit}`)).__CURSOR
  assert.ok(siblingCursor)
  const [gap, fallbackStatus, fallback] = readJournal(siblingCursor, 3)
  assert.equal(gap, 'GAP')
  assert.equal(fallbackStatus, 'OK')
  assert.deepEqual(JSON.parse(fallback), first)
  const before = run('stat', '-c', '%u:%g:%a', '/etc/servomon-logs/install.json')
  const executableBefore = run('stat', '-c', '%i', '/opt/servomon-agent/servomon-agent')
  const upgrade = run('env', 'SERVOMON_RELEASE_BASE_URL=/release', 'sh', '/release/install.sh')
  assert.match(upgrade, /Restricted Servomon agent installed/)
  assert.notEqual(run('stat', '-c', '%i', '/opt/servomon-agent/servomon-agent'), executableBefore)
  assert.equal(asAgent('id'), identity)
  assert.equal(run('stat', '-c', '%u:%g:%a', '/etc/servomon-logs/install.json'), before)
  assert.equal(JSON.parse(run('sh', '-c', `cat ${root}/journal/*.json`)).handle, journalGrant.handle)
  assert.match(run('cat', '/etc/systemd/system/servomon-agent.service'), /InaccessiblePaths=.*docker\.sock.*journal/)
  refuse(() => asAgent('python3', '-c', probe), 'Permission denied')
  assert.equal(asAgent('sh', '-c', 'journalctl --system --no-pager --quiet -o cat 2>/dev/null || :'), '')
  await server.stop()
  stoppedServer = true
  pty(`${helper} revoke ${journal}`, 'yes\n')
  assert.equal(asAgent('python3', '-c', socketScript, journalSocket, open(journalGrant.handle)), 'DENIED')
  pty('env SERVOMON_RELEASE_BASE_URL=/release sh /release/install.sh --uninstall', 'yes\n')
  run('sh', '-ceu', `
    useradd --system --user-group fixture-legacy
    gid=$(stat -c %g /run/docker.sock)
    test "$gid" -gt 0
    group=$(getent group "$gid" | cut -d: -f1)
    if [ -z "$group" ]; then
      group=fixture-docker
      groupadd --gid "$gid" "$group"
    fi
    install -d -m 700 -o fixture-legacy /opt/servomon-agent
    printf 'SERVER_URL=%s\\nAGENT_TOKEN=%s\\nNAME=%s\\n' ${server.base} ${token} ${system} >/opt/servomon-agent/.env
    chown fixture-legacy /opt/servomon-agent/.env
    chmod 600 /opt/servomon-agent/.env
    export SUDO_USER=fixture-legacy SERVOMON_RELEASE_BASE_URL=/release
    unit=/etc/systemd/system/servomon-agent.service
    sh /release/install.sh
    grep -qx "SupplementaryGroups=$group" "$unit"
    sh /release/install.sh --no-docker-access
    sh /release/install.sh
    if grep -q '^SupplementaryGroups=' "$unit"; then
      echo "Docker opt-out unexpectedly left SupplementaryGroups in $unit" >&2
      exit 1
    else
      test "$?" -eq 1
    fi
    grep -qx 'User=fixture-legacy' "$unit"
  `)
  console.log('PASS: restricted install and upgrade deny broad access; legacy modes preserved')
  console.log('PASS: cancel/metadata/list/deny, exact Docker and journal uploads, journal cursor resume and gap, peer/sibling/scope/expiry denial, live and offline revocation')
} catch (error) {
  if (ids.length === 3) for (const file of ['fixture-agent.log', 'fixture-exporter.log', 'fixture-enroll.log']) {
    try { console.error(docker('exec', host, 'tail', '-15', `/tmp/${file}`)) } catch { /* no test log */ }
  }
  throw error
} finally {
  if (ids.length) docker('rm', '-f', ...ids)
  if (!stoppedServer) await server.stop()
}
