const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { Client } = require('ssh2')

const PROJECT_DIR = path.resolve(__dirname, '..')
const deployConfigPath = path.resolve(__dirname, 'deploy-config.json')

const remote = JSON.parse(fs.readFileSync(deployConfigPath, 'utf-8'))
const tarPath = path.join(os.tmpdir(), 'file-server-' + Date.now() + '.tar.gz')

execFileSync('tar', ['czf', tarPath, '-C', PROJECT_DIR, 'server.js', 'config.json', 'package.json', 'public', 'deploy/file-server.service'])

function exec(conn, cmd) {
  return new Promise((resolve, reject) => {
    conn.exec(cmd, (err, stream) => {
      if (err) return reject(err)
      let out = ''
      stream
        .on('close', (code) => (code === 0 ? resolve(out) : reject(new Error('exit ' + code + ': ' + out))))
        .on('data', (d) => (out += d.toString()))
        .stderr.on('data', (d) => (out += d.toString()))
    })
  })
}

function put(conn, local, remotePath) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(err)
      sftp.fastPut(local, remotePath, (e) => (e ? reject(e) : resolve()))
    })
  })
}

const conn = new Client()
conn.on('ready', async () => {
  try {
    const REMOTE = '/opt/file-server'
    const svc = [
      '[Unit]',
      'Description=Update File Server (static + upload UI)',
      'After=network.target',
      '',
      '[Service]',
      'Type=simple',
      'WorkingDirectory=/opt/file-server',
      'Environment=TZ=Asia/Shanghai',
      'ExecStart=/usr/bin/node server.js',
      'Restart=always',
      'RestartSec=3',
      '',
      '[Install]',
      'WantedBy=multi-user.target',
      '',
    ].join('\n')
    fs.writeFileSync(path.join(os.tmpdir(), 'file-server.service'), svc)

    await exec(conn, `mkdir -p ${REMOTE} /www/updates`)
    await put(conn, tarPath, '/tmp/file-server.tar.gz')
    await exec(conn, `tar xzf /tmp/file-server.tar.gz -C ${REMOTE} && rm -f /tmp/file-server.tar.gz`)
    await exec(conn, `[[ -d ${REMOTE}/data ]] || mkdir -p ${REMOTE}/data`)
    await put(conn, path.join(os.tmpdir(), 'file-server.service'), '/etc/systemd/system/file-server.service')
    await exec(conn, "systemctl stop file-server 2>/dev/null || true")
    await exec(conn, "OLD=$(ss -tlnp | grep ':8080' | grep -oP 'pid=\\K[0-9]+' | head -1); [ -n \"$OLD\" ] && kill -9 $OLD 2>/dev/null || true")
    await exec(conn, 'sleep 1 && systemctl daemon-reload && systemctl enable file-server && systemctl restart file-server')
    await exec(conn, 'sleep 2 && systemctl is-active file-server')
    await exec(conn, 'ss -tlnp | grep 8080 || echo PORT_NOT_LISTENING')
    console.log('DEPLOY OK')
  } catch (e) {
    console.error('DEPLOY FAILED:', e.message)
    process.exitCode = 1
  } finally {
    fs.unlinkSync(tarPath)
    conn.end()
  }
})
conn.on('error', (e) => {
  console.error('SSH ERROR:', e.message)
  process.exit(1)
})
conn.connect({
  host: remote.host,
  port: remote.port,
  username: remote.username,
  password: remote.password,
  tryKeyboard: true,
  hostVerifier: () => true,
  readyTimeout: 15000,
})