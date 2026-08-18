const http = require('node:http')
const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const crypto = require('node:crypto')

const ROOT = __dirname
const configPath = path.join(ROOT, 'config.json')
const config = fs.existsSync(configPath) ? JSON.parse(fs.readFileSync(configPath, 'utf-8')) : {}

const PORT = config.port || 3789
const HOST = config.host || '0.0.0.0'
const DATA_DIR = path.resolve(config.dir || path.join(ROOT, 'data'))
const TOKEN = config.token || ''
const PUBLIC_DIR = path.join(ROOT, 'public')
const META_PATH = path.join(ROOT, 'meta.json')
const RATE_LIMIT = config.rpm > 0 ? config.rpm : 3
const RATE_WINDOW_MS = 60000

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.yml': 'text/yaml; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.blockmap': 'application/json; charset=utf-8',
  '.exe': 'application/octet-stream',
  '.msi': 'application/octet-stream',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
}

function shanghaiTime(iso) {
  const d = iso ? new Date(iso) : new Date()
  if (isNaN(d.getTime())) return ''
  return d.toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
}

let meta = { files: {} }
function loadMeta() {
  try {
    meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'))
    meta.files = meta.files || {}
  } catch {
    meta = { files: {} }
  }
}
let metaTimer = null
function saveMeta() {
  clearTimeout(metaTimer)
  metaTimer = setTimeout(() => {
    try {
      const tmp = META_PATH + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(meta, null, 2))
      fs.renameSync(tmp, META_PATH)
    } catch {}
  }, 200)
}
function getStat(rel) {
  if (!meta.files[rel]) meta.files[rel] = { downloads: 0, uploadedAt: null }
  return meta.files[rel]
}
function recordDownload(rel) {
  getStat(rel).downloads += 1
  saveMeta()
}
function recordUpload(rel) {
  getStat(rel).uploadedAt = new Date().toISOString()
  saveMeta()
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

function tokenOk(req) {
  if (!TOKEN) return true
  const auth = req.headers['authorization'] || ''
  let provided = auth.startsWith('Bearer ') ? auth.slice(7) : ''
  if (!provided) {
    const u = new URL(req.url, 'http://x')
    provided = u.searchParams.get('token') || ''
  }
  const a = crypto.createHash('sha256').update(String(provided)).digest()
  const b = crypto.createHash('sha256').update(String(TOKEN)).digest()
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

const rateBuckets = new Map()

const sessions = new Map()
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

function getCookie(req, name) {
  const raw = req.headers.cookie || ''
  const m = new RegExp('(?:^|;\\s*)' + name + '=([^;]*)').exec(raw)
  return m ? decodeURIComponent(m[1]) : ''
}

function sessionOk(req) {
  const sid = getCookie(req, 'session')
  if (!sid || !sessions.has(sid)) return false
  if (Date.now() - sessions.get(sid) > SESSION_TTL_MS) {
    sessions.delete(sid)
    return false
  }
  return true
}

function authed(req) {
  return sessionOk(req) || tokenOk(req)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function rateLimitOk(req) {
  const ip = req.socket.remoteAddress || 'unknown'
  const now = Date.now()
  const bucket = rateBuckets.get(ip) || []
  const recent = bucket.filter((t) => now - t < RATE_WINDOW_MS)
  if (recent.length >= RATE_LIMIT) {
    rateBuckets.set(ip, recent)
    return false
  }
  recent.push(now)
  rateBuckets.set(ip, recent)
  return true
}

function sanitizeRel(rel) {
  const segs = String(rel || '')
    .split('/')
    .filter((s) => s && s !== '.')
  for (const s of segs) {
    if (s === '..' || s.includes('\\') || s.includes(':')) return null
  }
  return segs.join('/')
}

function relToAbs(rel) {
  const segs = rel ? rel.split('/') : []
  const abs = path.join(DATA_DIR, ...segs)
  if (abs !== DATA_DIR && !abs.startsWith(DATA_DIR + path.sep)) return null
  return abs
}

async function serveFile(req, res, filePath) {
  let stat
  try {
    stat = await fsp.stat(filePath)
  } catch {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  if (!stat.isFile()) {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  const mime = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream'
  const isDownload = filePath.startsWith(DATA_DIR)

  if (req.method === 'GET' && isDownload && !rateLimitOk(req)) {
    res.writeHead(429, { 'Retry-After': Math.ceil(RATE_WINDOW_MS / 1000) })
    res.end('Too Many Requests')
    return
  }

  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': mime,
      'Content-Length': stat.size,
      'Accept-Ranges': 'bytes',
    })
    res.end()
    return
  }

  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range)
    if (m) {
      let start = m[1] === '' ? null : parseInt(m[1], 10)
      let end = m[2] === '' ? null : parseInt(m[2], 10)
      if (start === null) {
        const n = end === null ? 0 : end
        if (n <= 0) {
          res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
          res.end()
          return
        }
        start = Math.max(stat.size - n, 0)
        end = stat.size - 1
      } else {
        if (end === null) end = stat.size - 1
        end = Math.min(end, stat.size - 1)
      }
      if (start > end || start >= stat.size) {
        res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` })
        res.end()
        return
      }
      res.writeHead(206, {
        'Content-Type': mime,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      })
      if (filePath.startsWith(DATA_DIR)) recordDownload(path.relative(DATA_DIR, filePath).split(path.sep).join('/'))
      fs.createReadStream(filePath, { start, end }).pipe(res)
      return
    }
  }

  res.writeHead(200, {
    'Content-Type': mime,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
  })
  if (filePath.startsWith(DATA_DIR)) recordDownload(path.relative(DATA_DIR, filePath).split(path.sep).join('/'))
  fs.createReadStream(filePath).pipe(res)
}

async function countFiles(dirAbs) {
  let count = 0
  let entries
  try {
    entries = await fsp.readdir(dirAbs, { withFileTypes: true })
  } catch {
    return 0
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    if (e.isDirectory()) count += await countFiles(path.join(dirAbs, e.name))
    else if (e.isFile()) count++
  }
  return count
}

async function handleList(req, res) {
  const u = new URL(req.url, 'http://x')
  const rel = sanitizeRel(u.searchParams.get('path'))
  if (rel === null) {
    sendJson(res, 400, { error: 'bad path' })
    return
  }
  const base = relToAbs(rel)
  try {
    const entries = await fsp.readdir(base, { withFileTypes: true })
    const dirs = []
    const files = []
    for (const e of entries) {
      if (e.name.startsWith('.')) continue
      if (e.isDirectory()) {
        const fileCount = await countFiles(path.join(base, e.name))
        dirs.push({ name: e.name, fileCount })
      } else if (e.isFile()) {
        const st = await fsp.stat(path.join(base, e.name))
        const frel = (rel ? rel + '/' : '') + e.name
        const stat = getStat(frel)
        files.push({
          name: e.name,
          size: st.size,
          mtime: shanghaiTime(st.mtime.toISOString()),
          downloads: stat.downloads,
          uploadedAt: stat.uploadedAt ? shanghaiTime(stat.uploadedAt) : shanghaiTime(st.mtime.toISOString()),
        })
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name))
    files.sort((a, b) => b.mtime.localeCompare(a.mtime))
    sendJson(res, 200, { current: rel, dirs, files })
  } catch (e) {
    sendJson(res, 404, { error: e.message })
  }
}

async function handleLogin(req, res) {
  try {
    const body = await readBody(req)
    let pass = ''
    try {
      pass = (JSON.parse(body).password || '') + ''
    } catch {
      const q = new URLSearchParams(body)
      pass = (q.get('password') || '') + ''
    }
    const a = crypto.createHash('sha256').update(String(pass)).digest()
    const b = crypto.createHash('sha256').update(String(TOKEN)).digest()
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      sendJson(res, 401, { error: '密码错误' })
      return
    }
    const sid = crypto.randomBytes(24).toString('hex')
    sessions.set(sid, Date.now())
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Set-Cookie': 'session=' + sid + '; HttpOnly; Path=/; Max-Age=' + Math.floor(SESSION_TTL_MS / 1000),
    })
    res.end(JSON.stringify({ ok: true }))
  } catch (e) {
    sendJson(res, 500, { error: e.message })
  }
}

function handleLogout(req, res) {
  const sid = getCookie(req, 'session')
  if (sid) sessions.delete(sid)
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Set-Cookie': 'session=; HttpOnly; Path=/; Max-Age=0',
  })
  res.end(JSON.stringify({ ok: true }))
}

function handleUpload(req, res) {
  const u = new URL(req.url, 'http://x')
  const rel = sanitizeRel(u.searchParams.get('filename'))
  if (rel === null || !rel) {
    sendJson(res, 400, { error: 'bad filename' })
    return
  }
  const dest = relToAbs(rel)
  const tmp = path.join(
    DATA_DIR,
    '.upload-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex')
  )
  let size = 0
  const fail = (code, message) => {
    if (!res.headersSent) sendJson(res, code, { error: message })
  }
  const ws = fs.createWriteStream(tmp)
  ws.on('error', (e) => {
    ws.destroy()
    fs.unlink(tmp, () => {})
    fail(500, e.message)
  })
  ws.on('finish', async () => {
    try {
      await fsp.mkdir(path.dirname(dest), { recursive: true })
      await fsp.rename(tmp, dest)
      recordUpload(rel)
      sendJson(res, 200, { ok: true, name: rel, size })
    } catch (e) {
      fs.unlink(tmp, () => {})
      fail(500, e.message)
    }
  })
  req.on('data', (chunk) => {
    size += chunk.length
  })
  req.on('error', () => fail(500, 'request aborted'))
  req.pipe(ws)
}

async function handleMkdir(req, res) {
  const u = new URL(req.url, 'http://x')
  const rel = sanitizeRel(u.searchParams.get('path'))
  if (rel === null || !rel) {
    sendJson(res, 400, { error: 'bad path' })
    return
  }
  try {
    await fsp.mkdir(relToAbs(rel), { recursive: true })
    sendJson(res, 200, { ok: true, path: rel })
  } catch (e) {
    sendJson(res, 500, { error: e.message })
  }
}

async function handleDelete(req, res) {
  const u = new URL(req.url, 'http://x')
  const rel = sanitizeRel(u.searchParams.get('filename'))
  if (rel === null || !rel) {
    sendJson(res, 400, { error: 'bad filename' })
    return
  }
  try {
    await fsp.rm(relToAbs(rel), { recursive: true, force: true })
    for (const key of Object.keys(meta.files)) {
      if (key === rel || key.startsWith(rel + '/')) delete meta.files[key]
    }
    saveMeta()
    sendJson(res, 200, { ok: true })
  } catch (e) {
    sendJson(res, 404, { error: e.message })
  }
}

const server = http.createServer((req, res) => {
  let pathname
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  } catch {
    res.writeHead(400)
    res.end('Bad Request')
    return
  }

  if (pathname === '/' || pathname === '/index.html') {
    if (req.method !== 'GET') {
      res.writeHead(405)
      res.end()
      return
    }
    const page = sessionOk(req) ? 'index.html' : 'login.html'
    serveFile(req, res, path.join(PUBLIC_DIR, page))
    return
  }
  if (pathname === '/api/login') {
    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end()
      return
    }
    handleLogin(req, res)
    return
  }
  if (pathname === '/api/logout') {
    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end()
      return
    }
    handleLogout(req, res)
    return
  }
  if (pathname === '/api/list') {
    if (req.method !== 'GET') {
      res.writeHead(405)
      res.end()
      return
    }
    if (!authed(req)) {
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    handleList(req, res)
    return
  }
  if (pathname === '/api/upload') {
    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end()
      return
    }
    if (!authed(req)) {
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    handleUpload(req, res)
    return
  }
  if (pathname === '/api/mkdir') {
    if (req.method !== 'POST') {
      res.writeHead(405)
      res.end()
      return
    }
    if (!authed(req)) {
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    handleMkdir(req, res)
    return
  }
  if (pathname === '/api/delete') {
    if (req.method !== 'DELETE') {
      res.writeHead(405)
      res.end()
      return
    }
    if (!authed(req)) {
      sendJson(res, 401, { error: 'unauthorized' })
      return
    }
    handleDelete(req, res)
    return
  }

  const rel = sanitizeRel(pathname)
  if (rel === null) {
    res.writeHead(403)
    res.end('Forbidden')
    return
  }
  const abs = relToAbs(rel)
  fsp.stat(abs)
    .then((st) => {
      if (st.isDirectory()) {
        const page = sessionOk(req) ? 'index.html' : 'login.html'
        serveFile(req, res, path.join(PUBLIC_DIR, page))
        return
      }
      serveFile(req, res, abs)
    })
    .catch(() => serveFile(req, res, abs))
})

loadMeta()
fsp.mkdir(DATA_DIR, { recursive: true }).then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`file-server listening on http://${HOST}:${PORT}`)
    console.log(`serving ${DATA_DIR}`)
    if (!TOKEN) console.log('WARNING: token not set, uploads are unauthenticated')
  })
})