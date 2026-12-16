/**
 * Self-hosted WhatsApp API for the Zenvora storefront.
 *
 * Runs on http://localhost:3001 and exposes the same interface the Next.js app
 * already expects (src/lib/whatsapp.ts):
 *   POST /api/send   { to: "+92...", text: "..." }   with Bearer token auth
 *
 * Plus an admin page for the one-time QR scan:
 *   GET  /qr       -> HTML page rendering the QR to scan from a phone
 *   GET  /status   -> { connected, hasQr, qr }
 *   GET  /health   -> { ok: true }
 *
 * Session credentials persist in ./auth so restarts do not need a re-scan.
 * The store number the app sends messages "from" is whatever phone scans the QR.
 */
const http = require('http')
const QRCode = require('qrcode')
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  initAuthCreds,
  BufferJSON,
} = require('@whiskeysockets/baileys')

const PORT = parseInt(process.env.PORT || process.env.WA_PORT || '3001', 10)
const TOKEN = process.env.WA_API_TOKEN || 'zenvora-wa-local-token'
const NEXT_URL = (process.env.NEXT_URL || 'https://zenvora.alizain.indevs.in').replace(/\/+$/, '')
const AUTH_ENDPOINT = `${NEXT_URL}/api/admin/whatsapp/auth-state`

// Runtime state
let sock = null
let lastQr = null          // raw QR string from Baileys
let lastQrDataUrl = null   // base64 PNG for embedding in HTML
let connected = false
let connecting = false

// In-memory Baileys key store, hydrated from the DB on startup and persisted
// (debounced) on every write. Survives container restarts / redeploys.
let keysStore = {}
let keySyncTimer = null

function log(...a) { console.log(`[wa-service]`, ...a) }

// --- DB-backed auth state (no more ./auth folder that resets on redeploy) ---
async function fetchAuthState(maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await fetch(AUTH_ENDPOINT, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      })
      if (res.ok) return await res.json()
      if (res.status === 401) {
        log('Auth endpoint rejected token — check whatsapp_api_token setting matches WA_API_TOKEN')
        return { creds: null, keys: null }
      }
    } catch (e) {
      // Next.js not up yet (it starts first in start.sh but may need a moment)
    }
    await new Promise((r) => setTimeout(r, 1000))
  }
  log('Could not reach auth endpoint after retries — starting fresh (QR will be needed)')
  return { creds: null, keys: null }
}

async function persistCreds(creds) {
  try {
    await fetch(AUTH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ creds: JSON.stringify(creds, BufferJSON.replacer) }),
    })
  } catch (e) {
    log('persistCreds failed:', e.message)
  }
}

async function persistKeys() {
  try {
    await fetch(AUTH_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ keys: JSON.stringify(keysStore) }),
    })
  } catch (e) {
    log('persistKeys failed:', e.message)
  }
}

function scheduleKeySync() {
  if (keySyncTimer) clearTimeout(keySyncTimer)
  keySyncTimer = setTimeout(() => {
    keySyncTimer = null
    persistKeys().catch(() => {})
  }, 2000)
}

async function clearAuthState() {
  keysStore = {}
  if (keySyncTimer) { clearTimeout(keySyncTimer); keySyncTimer = null }
  try {
    await fetch(AUTH_ENDPOINT, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
  } catch (e) {
    log('clearAuthState failed:', e.message)
  }
}

/**
 * Custom Baileys auth state backed by the Next.js API (→ Supabase Setting
 * table). Mirrors useMultiFileAuthState but persists off-disk so a redeploy
 * does not force a QR re-scan.
 */
async function useDbAuthState() {
  log('Loading auth state from server…')
  const { creds: storedCreds, keys: storedKeys } = await fetchAuthState()

  if (storedKeys) {
    try { keysStore = JSON.parse(storedKeys) } catch { keysStore = {} }
  }
  let creds = null
  if (storedCreds) {
    try { creds = JSON.parse(storedCreds, BufferJSON.reviver) } catch {}
  }
  log(creds ? 'Existing session found — skipping QR scan' : 'No session found — QR will be shown')

  const state = {
    creds: creds || initAuthCreds(),
    keys: {
      get: async (type, ids) => {
        const data = {}
        for (const id of ids) {
          const v = keysStore[`${type}-${id}`]
          if (v) {
            try { data[id] = JSON.parse(v, BufferJSON.reviver) } catch {}
          }
        }
        return data
      },
      set: async (data) => {
        for (const type of Object.keys(data)) {
          for (const id of Object.keys(data[type])) {
            keysStore[`${type}-${id}`] = JSON.stringify(data[type][id], BufferJSON.replacer)
          }
        }
        scheduleKeySync()
      },
      clearAll: async () => {
        keysStore = {}
        scheduleKeySync()
      },
    },
  }

  const saveCreds = async () => {
    await persistCreds(state.creds)
    // Flush pending keys immediately too (e.g. right after pairing)
    if (keySyncTimer) { clearTimeout(keySyncTimer); keySyncTimer = null }
    await persistKeys()
  }

  return { state, saveCreds }
}

// --- Baileys client --------------------------------------------------------
async function startSock() {
  if (connecting || connected) return
  connecting = true

  const { state, saveCreds } = await useDbAuthState()
  const { version } = await fetchLatestBaileysVersion()

  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: require('pino')({ level: 'warn' }),
    shouldIgnoreJid: (jid) => isJidBroadcast(jid),
    browser: ['Zenvora Store', 'Chrome', '1.0.0'],
  })

  sock.ev.on('creds.update', saveCreds)

  // Forward incoming messages to the Next.js webhook so the app can run an
  // order-status bot and process COD confirmation button replies.
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      if (msg.key.fromMe) continue
      const from = msg.key.remoteJid || ''
      if (!from || from === 'status@broadcast' || from.endsWith('@newsletter') || from.endsWith('@broadcast')) continue
      const msgObj = msg.message || {}
      const msgType = Object.keys(msgObj)[0] || 'unknown'
      let text = msgObj.conversation || msgObj.extendedTextMessage?.text || ''
      // Button / quick-reply responses. Modern WhatsApp returns
      // nativeFlowResponseMessage (from nativeFlowMessage quick_reply buttons);
      // older clients may return buttonResponseMessage / templateButtonReplyMessage.
      let buttonId = ''
      let buttonText = ''
      const ctxInfo =
        msgObj.extendedTextMessage?.contextInfo ||
        msgObj.buttonResponseMessage?.contextInfo ||
        msgObj.nativeFlowResponseMessage?.contextInfo ||
        msgObj.templateButtonReplyMessage?.contextInfo || {}
      // The id of the outbound message this reply is quoting — used by the webhook
      // to match the reply back to the originating order (LID-proof).
      const quotedStanzaId = ctxInfo.stanzaId || ''
      if (msgObj.nativeFlowResponseMessage) {
        const nfr = msgObj.nativeFlowResponseMessage
        buttonText = nfr.buttonText || ''
        buttonId = nfr.buttonId || ''
        // quick_reply stores the id inside buttonParamsJson as JSON
        if (!buttonId && nfr.buttonParamsJson) {
          try {
            const parsed = JSON.parse(nfr.buttonParamsJson)
            buttonId = parsed.id || ''
            buttonText = buttonText || parsed.display_text || ''
          } catch {}
        }
        text = buttonText || buttonId
      } else if (msgObj.buttonResponseMessage) {
        buttonId = msgObj.buttonResponseMessage.selectedButtonId || ''
        buttonText = msgObj.buttonResponseMessage.selectedDisplayText || ''
        text = buttonText || buttonId
      } else if (msgObj.templateButtonReplyMessage) {
        buttonId = msgObj.templateButtonReplyMessage.selectedId || ''
        buttonText = msgObj.templateButtonReplyMessage.selectedDisplayText || ''
        text = buttonText || buttonId
      }
      if (!text && !msgObj.imageMessage && !msgObj.listResponseMessage && !msgObj.videoMessage && !msgObj.documentMessage && !msgObj.audioMessage && !msgObj.stickerMessage) continue

      // Download inbound media (image/video/document/audio) and forward to webhook (#5)
      let mediaInfo = null
      if (msgObj.imageMessage || msgObj.videoMessage || msgObj.documentMessage || msgObj.audioMessage || msgObj.stickerMessage) {
        mediaInfo = await downloadMediaMessage(msg)
      }

      try {
        await fetch(`${NEXT_URL}/api/whatsapp/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({
            from,
            fromName: msg.pushName || '',
            text: String(text || ''),
            messageId: msg.key.id,
            msgType,
            buttonId,
            buttonText,
            quotedStanzaId,
            participant: msg.key.participant || '',
            // Inbound media (#5)
            media: mediaInfo ? { type: mediaInfo.type, mimeType: mediaInfo.mimeType, caption: mediaInfo.caption } : null,
            mediaDataUrl: mediaInfo ? mediaInfo.dataUrl : null, // base64 data URL — Next.js stores it
          }),
        })
      } catch (e) {
        log('webhook forward failed:', e.message)
      }
    }
  })

  sock.ev.on('connection.update', async (update) => {
    const { connection, qr, lastDisconnect } = update
    if (qr) {
      lastQr = qr
      try {
        lastQrDataUrl = await QRCode.toDataURL(qr, { width: 256, margin: 2 })
        log('QR generated — open /qr to scan')
      } catch (e) {
        log('QR render error:', e.message)
      }
    }
    if (connection === 'open') {
      connected = true
      connecting = false
      lastQr = null
      lastQrDataUrl = null
      log('WhatsApp connected ✓')
    }
    if (connection === 'close') {
      connected = false
      connecting = false
      const code = lastDisconnect?.error?.output?.statusCode
      const errMsg = lastDisconnect?.error?.message || ''
      // Detect "conflict: replaced" — another session replaced this one.
      // The stored creds are now stale; retrying with them loops forever.
      const isConflictReplaced = errMsg.includes('conflict') ||
        errMsg.includes('replaced') ||
        code === 440
      log('connection closed — code:', code, 'msg:', errMsg.slice(0, 80))
      // 515 / 428 = restart required; 401 = logged out (need re-scan);
      // 440 / conflict:replaced = session replaced → creds stale, must re-scan.
      if (isConflictReplaced || code === DisconnectReason.loggedOut) {
        log('Session replaced/logged out — clearing stale auth state, please re-scan QR at /qr')
        clearAuthState().catch(() => {})
        setTimeout(startSock, 2000)
      } else {
        setTimeout(startSock, 3000)
      }
    }
  })

  // Forward delivery / read receipts to Next.js so the app can update
  // WhatsAppMessageLog.deliveredAt and readAt (#6).
  sock.ev.on('messages.update', async (events) => {
    for (const evt of events) {
      // We only care about status changes on OUR outbound messages (key.fromMe = true).
      if (!evt.key || !evt.key.fromMe) continue
      const waMessageId = evt.key.id
      if (!waMessageId) continue
      const status = evt.update?.status || evt.status // '+99' delivered, '+103' read
      const statusMap = { 0: 'PENDING', 1: 'SENT', 2: 'DELIVERED', 3: 'READ' }
      const statusStr = typeof status === 'number' ? statusMap[status] : null
      if (!statusStr) continue
      try {
        await fetch(`${NEXT_URL}/api/whatsapp/status-webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
          body: JSON.stringify({ waMessageId, status: statusStr, recipient: evt.key.remoteJid }),
        })
      } catch (e) {
        // Non-fatal — the Next.js app polls logs anyway
      }
    }
  })
}

// --- HTTP helpers ----------------------------------------------------------
function sendJson(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(obj))
}

function checkAuth(req) {
  const h = req.headers['authorization'] || ''
  let token = h.startsWith('Bearer ') ? h.slice(7) : ''
  // Browser fallback for the /qr page only: /qr?token=... (admin panel is the
  // preferred route — it proxies /status server-side with the Bearer token).
  if (!token) {
    try { token = new URL(req.url, 'http://localhost').searchParams.get('token') || '' } catch {}
  }
  return !!TOKEN && token === TOKEN
}

function normalizePhone(raw) {
  // Accept "92...", "+92...", "0321..." -> full international without "+"
  let s = String(raw || '').replace(/[^\d]/g, '')
  if (s.startsWith('00')) s = s.slice(2)
  if (s.startsWith('0')) s = '92' + s.slice(1) // Pakistan default
  return s
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => { data += c; if (data.length > 1e7) req.destroy() }) // 10MB for base64 images
    req.on('end', () => {
      try { resolve(JSON.parse(data || '{}')) }
      catch { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

// --- Media helpers (#5: send/receive images, video, documents) ---
// Downloads an inbound media message from Baileys and returns a base64 data URL.
async function downloadMediaMessage(msg) {
  const msgObj = msg.message || {}
  const msgType = Object.keys(msgObj)[0]
  const mediaMap = {
    imageMessage: { field: 'imageMessage', type: 'image', mime: msgObj.imageMessage?.mimetype || 'image/jpeg' },
    videoMessage: { field: 'videoMessage', type: 'video', mime: msgObj.videoMessage?.mimetype || 'video/mp4' },
    audioMessage: { field: 'audioMessage', type: 'audio', mime: msgObj.audioMessage?.mimetype || 'audio/ogg' },
    documentMessage: { field: 'documentMessage', type: 'document', mime: msgObj.documentMessage?.mimetype || 'application/octet-stream' },
    stickerMessage: { field: 'stickerMessage', type: 'sticker', mime: msgObj.stickerMessage?.mimetype || 'image/webp' },
  }
  const info = mediaMap[msgType]
  if (!info) return null
  try {
    const buffer = await msg.download()
    if (!buffer) return null
    const b64 = buffer.toString('base64')
    return { type: info.type, mimeType: info.mime, dataUrl: `data:${info.mime};base64,${b64}`, caption: msgObj[info.field]?.caption || '' }
  } catch (e) {
    log('media download failed:', e.message)
    return null
  }
}

// --- HTTP server -----------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`)

  // Health (no auth)
  if (url.pathname === '/health') return sendJson(res, 200, { ok: true })

  // Status — token-protected: it carries the live QR image and linked number.
  // On a public host (Oracle/Cloudflare Tunnel) an open /status would let
  // anyone who finds the URL link their own WhatsApp to this service.
  if (url.pathname === '/status') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    return sendJson(res, 200, {
      connected,
      hasQr: !!lastQrDataUrl,
      qr: lastQrDataUrl,
      phone: sock?.user ? `${sock.user.id.split(':')[0]}@s.whatsapp.net` : null,
    })
  }

  // QR page — token-protected (open as /qr?token=<WA_API_TOKEN>), or better:
  // scan from the Zenvora admin WhatsApp page, which proxies /status.
  if (url.pathname === '/qr') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized — open /qr?token=<WA_API_TOKEN> or use the Zenvora admin WhatsApp page.' })
    const html = qrPageHtml()
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    return res.end(html)
  }

  // Send message — token-protected, matches the Next.js app contract
  if (url.pathname === '/api/send' && req.method === 'POST') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    if (!connected) return sendJson(res, 503, { ok: false, error: 'WhatsApp not connected. Scan QR at /qr first.' })

    const body = await readBody(req)
    const jid = normalizePhone(body.to)
    const text = String(body.text || '').slice(0, 60000)
    if (!jid) return sendJson(res, 400, { ok: false, error: 'Missing recipient "to"' })
    if (!text) return sendJson(res, 400, { ok: false, error: 'Missing message "text"' })

    // Optional interactive buttons (max 3). Uses the modern nativeFlowMessage /
    // quick_reply format which WhatsApp renders as native reply buttons. The old
    // buttonsMessage format is deprecated and no longer renders on most clients.
    const buttons = Array.isArray(body.buttons) ? body.buttons.slice(0, 3) : null
    const footer = String(body.footer || 'ZENVORA Store')
    let payload = { text }
    if (buttons && buttons.length) {
      payload = {
        interactiveMessage: {
          body: { text },
          footer: { text: footer },
          nativeFlowMessage: {
            buttons: buttons.map((b) => ({
              name: 'quick_reply',
              buttonParamsJson: JSON.stringify({
                display_text: String(b.text || b.id || ''),
                id: String(b.id || ''),
              }),
            })),
            messageParamsJson: '',
          },
        },
      }
    }

    try {
      let sent
      try {
        sent = await sock.sendMessage(`${jid}@s.whatsapp.net`, payload)
      } catch (e1) {
        // If the interactive payload failed (proto mismatch / unsupported),
        // retry once as plain text so the message at least delivers.
        if (buttons && buttons.length) {
          log('interactive send failed, retrying plain text:', e1.message)
          sent = await sock.sendMessage(`${jid}@s.whatsapp.net`, { text })
        } else {
          throw e1
        }
      }
      const messageId = sent && sent.key && sent.key.id ? sent.key.id : null
      log('sent ->', jid, '(' + text.length + ' chars)', messageId || '(no id)', buttons ? '[buttons]' : '')
      return sendJson(res, 200, { ok: true, messageId })
    } catch (e) {
      log('send error:', e.message)
      return sendJson(res, 500, { ok: false, error: e.message.slice(0, 200) })
    }
  }

  // Send image (#5) — { to, image: "data:image/jpeg;base64,...", caption }
  if (url.pathname === '/api/send-image' && req.method === 'POST') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    if (!connected) return sendJson(res, 503, { ok: false, error: 'WhatsApp not connected' })
    const body = await readBody(req)
    const jid = normalizePhone(body.to)
    const caption = String(body.caption || '').slice(0, 1000)
    if (!jid) return sendJson(res, 400, { ok: false, error: 'Missing "to"' })
    if (!body.image) return sendJson(res, 400, { ok: false, error: 'Missing "image" (base64 data URL)' })
    try {
      const sent = await sock.sendMessage(`${jid}@s.whatsapp.net`, {
        image: { url: body.image },
        caption: caption || undefined,
      })
      const messageId = sent?.key?.id || null
      log('sent image ->', jid, messageId || '(no id)')
      return sendJson(res, 200, { ok: true, messageId })
    } catch (e) {
      log('send-image error:', e.message)
      return sendJson(res, 500, { ok: false, error: e.message.slice(0, 200) })
    }
  }

  // Send video (#5) — { to, video: "data:video/mp4;base64,...", caption }
  if (url.pathname === '/api/send-video' && req.method === 'POST') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    if (!connected) return sendJson(res, 503, { ok: false, error: 'WhatsApp not connected' })
    const body = await readBody(req)
    const jid = normalizePhone(body.to)
    const caption = String(body.caption || '').slice(0, 1000)
    if (!jid || !body.video) return sendJson(res, 400, { ok: false, error: 'Missing "to" or "video"' })
    try {
      const sent = await sock.sendMessage(`${jid}@s.whatsapp.net`, {
        video: { url: body.video },
        caption: caption || undefined,
      })
      return sendJson(res, 200, { ok: true, messageId: sent?.key?.id || null })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message.slice(0, 200) })
    }
  }

  // Send document (#5) — { to, document: "data:application/pdf;base64,...", fileName, caption }
  if (url.pathname === '/api/send-document' && req.method === 'POST') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    if (!connected) return sendJson(res, 503, { ok: false, error: 'WhatsApp not connected' })
    const body = await readBody(req)
    const jid = normalizePhone(body.to)
    const fileName = String(body.fileName || 'document.pdf').slice(0, 200)
    const caption = String(body.caption || '').slice(0, 1000)
    if (!jid || !body.document) return sendJson(res, 400, { ok: false, error: 'Missing "to" or "document"' })
    try {
      const sent = await sock.sendMessage(`${jid}@s.whatsapp.net`, {
        document: { url: body.document },
        fileName,
        caption: caption || undefined,
      })
      return sendJson(res, 200, { ok: true, messageId: sent?.key?.id || null })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message.slice(0, 200) })
    }
  }

  // Logout / disconnect (#12) — clears auth state, forces QR re-scan
  if (url.pathname === '/api/logout' && req.method === 'POST') {
    if (!checkAuth(req)) return sendJson(res, 401, { ok: false, error: 'Unauthorized' })
    try {
      if (sock) {
        try { await sock.logout() } catch {}
      }
      await clearAuthState()
      connected = false
      connecting = false
      log('Logged out — auth state cleared')
      setTimeout(startSock, 2000) // restart fresh, will show new QR
      return sendJson(res, 200, { ok: true, message: 'Logged out. New QR will be available shortly.' })
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message.slice(0, 200) })
    }
  }

  sendJson(res, 404, { error: 'Not found', endpoints: ['/health', '/status', '/qr', 'POST /api/send', 'POST /api/send-image', 'POST /api/send-video', 'POST /api/send-document', 'POST /api/logout'] })
})

function qrPageHtml() {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Zenvora WhatsApp — Link Device</title>
<style>
  body{font-family:system-ui,sans-serif;background:#0d3d2e;color:#fff;display:flex;
       flex-direction:column;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:1rem}
  .card{background:#fff;color:#1a1a1a;border-radius:16px;padding:2rem;max-width:380px;width:100%;
        text-align:center;box-shadow:0 20px 60px rgba(0,0,0,.3)}
  h1{font-size:1.25rem;margin:0 0 .5rem}
  p{font-size:.85rem;color:#666;margin:.25rem 0}
  .qr{margin:1rem 0}
  .status{font-weight:600;font-size:.9rem;padding:.5rem 1rem;border-radius:999px;display:inline-block;margin:.5rem 0}
  .ok{background:#dcfce7;color:#166534}
  .wait{background:#fef9c3;color:#854d0e}
  .err{background:#fee2e2;color:#991b1b}
  code{font-family:monospace;font-size:.75rem;background:#f4f4f5;padding:.15rem .4rem;border-radius:4px}
  .hint{text-align:left;font-size:.8rem;color:#555;margin-top:1rem;line-height:1.5}
  .refresh{margin-top:1rem;background:#0d3d2e;color:#fff;border:none;padding:.6rem 1.2rem;border-radius:8px;cursor:pointer;font-size:.85rem}
</style></head>
<body>
<div class="card">
  <h1>Link WhatsApp Device</h1>
  <div id="status" class="status wait">Starting…</div>
  <div id="qr" class="qr"></div>
  <p id="phone"></p>
  <div class="hint">
    <strong>How to link:</strong><br>
    1. Open WhatsApp on your phone<br>
    2. Settings → Linked Devices → Link a Device<br>
    3. Scan the QR code above<br>
    4. Keep this server running for messages to send
  </div>
  <button class="refresh" onclick="load()">Refresh status</button>
</div>
<script>
async function load(){
  try{
    const t = new URLSearchParams(location.search).get('token') || '';
    const r = await fetch('/status?token=' + encodeURIComponent(t));
    const d = await r.json();
    const st = document.getElementById('status');
    const qr = document.getElementById('qr');
    const ph = document.getElementById('phone');
    if(d.connected){
      st.className='status ok'; st.textContent='✓ Connected';
      qr.innerHTML=''; ph.textContent='Linked number: ' + (d.phone||'unknown');
    } else if(d.hasQr){
      st.className='status wait'; st.textContent='Scan QR to link';
      qr.innerHTML='<img src="data:image/png;base64,' + d.qr + '" alt="QR" style="width:256px;height:256px"/>';
      // fetch the data url via a second call to /qr would be heavy; instead poll /status then load qr image
    } else {
      st.className='status err'; st.textContent='Waiting for QR… (server connecting)';
      qr.innerHTML='';
    }
  }catch(e){ document.getElementById('status').textContent='Error: '+e.message; }
}
load();
setInterval(load, 3000);
</script>
</body></html>`
}

// --- Boot ------------------------------------------------------------------
if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    log(`WhatsApp API on port ${PORT} (endpoints: /health /status /qr POST /api/send /api/send-image /api/send-video /api/send-document /api/logout)`)
    log(`Auth token: ${TOKEN ? 'set' : 'NONE (open access!)'}`)
    startSock().catch((e) => log('startSock error:', e.message))
  })
  // Keep the process alive across socket errors
  process.on('unhandledRejection', (e) => log('unhandledRejection:', e?.message))
  process.on('uncaughtException', (e) => log('uncaughtException:', e?.message))
}

module.exports = { startSock, server }
