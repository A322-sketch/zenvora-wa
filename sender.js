/**
 * Zenvora WhatsApp sender — runs on GitHub Actions every 5 minutes.
 *
 * There is no always-on server. Each run:
 *   1. GET  {NEXT_URL}/api/cron/whatsapp-queue   (Bearer WA_API_TOKEN)
 *      -> claims due PENDING text messages + tells us if WhatsApp is paired.
 *   2. Queue empty + paired  -> exit 0 immediately (no WhatsApp connection).
 *   3. Not paired            -> pairing mode: connect, post each QR to the
 *      store (admin WhatsApp page shows it for scanning), wait up to
 *      4 minutes for the scan, then post connectedPhone and exit.
 *   4. Paired + messages     -> connect, send each message (2-4s gap),
 *      forward any inbound text/button replies to the store webhook,
 *      POST results back, exit.
 *
 * Baileys auth state (creds + keys) is stored in the store database via
 * /api/admin/whatsapp/auth-state, so it survives between runs — same
 * DB-backed pattern as server.js. Nothing secret is in this file: the
 * token comes only from the WA_API_TOKEN environment variable (GitHub
 * Actions secret). Logs carry counts and message ids only, never the
 * token, creds, keys, phone numbers, or message text.
 *
 * Only genuine order/customer messages are queued by the store. No bulk
 * sending — Baileys is unofficial and bulk use risks a number ban.
 */
const TOKEN = process.env.WA_API_TOKEN || ''
if (!TOKEN) {
  console.error('[wa-sender] WA_API_TOKEN env var is not set — add it as a GitHub Actions secret (Settings -> Secrets and variables -> Actions). Exiting.')
  process.exit(1)
}

const QRCode = require('qrcode')
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  isJidBroadcast,
  initAuthCreds,
  BufferJSON,
} = require('@whiskeysockets/baileys')
const NEXT_URL = (process.env.NEXT_URL || 'https://zenvora.alizain.indevs.in').replace(/\/+$/, '')
const QUEUE_ENDPOINT = `${NEXT_URL}/api/cron/whatsapp-queue`
const AUTH_ENDPOINT = `${NEXT_URL}/api/admin/whatsapp/auth-state`
const PAIRING_WAIT_MS = 4 * 60_000 // max wait for QR scan in pairing mode
const CONNECT_WAIT_MS = 60_000 // max wait for connection open in normal mode

function log(...a) { console.log('[wa-sender]', ...a) }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function api(url, opts = {}, timeoutMs = 30_000) {
  const res = await fetch(url, {
    ...opts,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/json',
      ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
      ...(opts.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, ok: res.ok, data }
}

async function postQueue(body) {
  // Retry: if results never reach the store, sent messages stay claimed
  // and would be re-sent after the lease expires (duplicates).
  let lastErr = null
  for (let i = 0; i < 3; i++) {
    try {
      const r = await api(QUEUE_ENDPOINT, { method: 'POST', body: JSON.stringify(body) })
      if (r.ok && r.data.ok === true) return true
      lastErr = new Error(`HTTP ${r.status}`)
    } catch (e) {
      lastErr = e
    }
    await sleep(2000)
  }
  log('postQueue failed:', lastErr && lastErr.message)
  return false
}

// --- DB-backed auth state (same pattern as server.js) ----------------------
let keysStore = {}
let keySyncTimer = null

async function fetchAuthState() {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await api(AUTH_ENDPOINT)
      if (r.ok) return r.data
      if (r.status === 401) {
        log('Auth endpoint rejected token — WA_API_TOKEN secret does not match the store setting')
        return { creds: null, keys: null }
      }
    } catch (e) {
      log('fetchAuthState attempt failed:', e.message)
    }
    await sleep(2000)
  }
  return { creds: null, keys: null }
}

async function persistCreds(creds) {
  try {
    await api(AUTH_ENDPOINT, {
      method: 'POST',
      body: JSON.stringify({ creds: JSON.stringify(creds, BufferJSON.replacer) }),
    })
  } catch (e) {
    log('persistCreds failed:', e.message)
  }
}

async function persistKeys() {
  try {
    await api(AUTH_ENDPOINT, {
      method: 'POST',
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

async function flushAuthState(state) {
  if (keySyncTimer) { clearTimeout(keySyncTimer); keySyncTimer = null }
  await persistCreds(state.creds)
  await persistKeys()
}

async function clearAuthState() {
  keysStore = {}
  if (keySyncTimer) { clearTimeout(keySyncTimer); keySyncTimer = null }
  try {
    await api(AUTH_ENDPOINT, { method: 'DELETE' })
  } catch (e) {
    log('clearAuthState failed:', e.message)
  }
}

async function useDbAuthState() {
  const { creds: storedCreds, keys: storedKeys } = await fetchAuthState()
  if (storedKeys) {
    try { keysStore = JSON.parse(storedKeys) } catch { keysStore = {} }
  }
  let creds = null
  if (storedCreds) {
    try { creds = JSON.parse(storedCreds, BufferJSON.reviver) } catch {}
  }
  log(creds ? 'Existing session found' : 'No session found — pairing needed')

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
    if (keySyncTimer) { clearTimeout(keySyncTimer); keySyncTimer = null }
    await persistKeys()
  }

  return { state, saveCreds, hadCreds: !!creds }
}

// --- Inbound forwarding (text/button only; media download skipped) ---------
const inboundForwards = []

function attachInboundForwarder(sock) {
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify') return
    for (const msg of messages) {
      if (msg.key.fromMe) continue
      const from = msg.key.remoteJid || ''
      if (!from || from === 'status@broadcast' || from.endsWith('@newsletter') || from.endsWith('@broadcast')) continue
      const msgObj = msg.message || {}
      const msgType = Object.keys(msgObj)[0] || 'unknown'
      let text = msgObj.conversation || msgObj.extendedTextMessage?.text || ''
      let buttonId = ''
      let buttonText = ''
      const ctxInfo =
        msgObj.extendedTextMessage?.contextInfo ||
        msgObj.buttonResponseMessage?.contextInfo ||
        msgObj.nativeFlowResponseMessage?.contextInfo ||
        msgObj.templateButtonReplyMessage?.contextInfo || {}
      const quotedStanzaId = ctxInfo.stanzaId || ''
      if (msgObj.nativeFlowResponseMessage) {
        const nfr = msgObj.nativeFlowResponseMessage
        buttonText = nfr.buttonText || ''
        buttonId = nfr.buttonId || ''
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
      // Media messages: forward the caption as text if present; the media
      // file itself is not downloaded in this short-lived sender.
      if (!text) {
        text =
          msgObj.imageMessage?.caption ||
          msgObj.videoMessage?.caption ||
          msgObj.documentMessage?.caption ||
          ''
      }
      if (!text) continue
      const p = api(`${NEXT_URL}/api/whatsapp/webhook`, {
        method: 'POST',
        body: JSON.stringify({
          from,
          fromName: msg.pushName || '',
          text: String(text),
          messageId: msg.key.id,
          msgType,
          buttonId,
          buttonText,
          quotedStanzaId,
          participant: msg.key.participant || '',
          media: null,
          mediaDataUrl: null,
        }),
      }).catch((e) => log('webhook forward failed:', e.message))
      inboundForwards.push(p)
    }
  })
}

// --- Connection handling ----------------------------------------------------
// Opens a socket and waits for 'open'. Baileys closes with 515 (restart
// required) right after a QR scan, so reconnect with the same auth state
// until open, a fatal close (logged out / conflict), or the deadline.
async function connectAndWait(state, saveCreds, { deadlineMs, onQr }) {
  const { version } = await fetchLatestBaileysVersion()
  const deadline = Date.now() + deadlineMs

  while (Date.now() < deadline) {
    const sock = makeWASocket({
      version,
      auth: state,
      printQRInTerminal: false,
      logger: require('pino')({ level: 'warn' }),
      shouldIgnoreJid: (jid) => isJidBroadcast(jid),
      browser: ['Zenvora Store', 'Chrome', '1.0.0'],
    })
    sock.ev.on('creds.update', saveCreds)
    attachInboundForwarder(sock)

    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve({ kind: 'timeout' }), Math.max(0, deadline - Date.now()))
      sock.ev.on('connection.update', async (update) => {
        const { connection, qr, lastDisconnect } = update
        if (qr && onQr) {
          try {
            const dataUrl = await QRCode.toDataURL(qr, { width: 256, margin: 2 })
            await onQr(dataUrl)
          } catch (e) {
            log('QR post failed:', e.message)
          }
        }
        if (connection === 'open') {
          clearTimeout(timer)
          resolve({ kind: 'open' })
        }
        if (connection === 'close') {
          clearTimeout(timer)
          const code = lastDisconnect?.error?.output?.statusCode
          const errMsg = lastDisconnect?.error?.message || ''
          resolve({ kind: 'close', code, errMsg })
        }
      })
    })

    if (outcome.kind === 'open') return { sock, ok: true }
    try { sock.end(undefined) } catch {}

    if (outcome.kind === 'timeout') return { sock: null, ok: false, reason: 'timeout' }

    const isConflict =
      outcome.errMsg.includes('conflict') || outcome.errMsg.includes('replaced') || outcome.code === 440
    if (isConflict || outcome.code === DisconnectReason.loggedOut) {
      log('Session logged out / replaced — clearing stored auth state, re-pairing needed')
      await clearAuthState()
      await postQueue({ qrDataUrl: null })
      return { sock: null, ok: false, reason: 'logged-out' }
    }
    // 515 restart-required (normal right after QR scan), 408/428 etc.:
    // reconnect with the same creds while time remains.
    log('Connection closed (code', outcome.code, ') — reconnecting')
    await sleep(1500)
  }
  return { sock: null, ok: false, reason: 'timeout' }
}

function normalizePhone(raw) {
  let s = String(raw || '').replace(/[^\d]/g, '')
  if (s.startsWith('00')) s = s.slice(2)
  if (s.startsWith('0')) s = '92' + s.slice(1) // Pakistan default
  return s
}

async function sendQueued(sock, messages) {
  const results = []
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]
    if (i > 0) await sleep(2000 + Math.floor(Math.random() * 2000)) // 2-4s gap
    const digits = normalizePhone(m.to)
    if (!digits || !m.text) {
      results.push({ id: m.id, ok: false, error: 'Missing number or message' })
      continue
    }
    const jid = `${digits}@s.whatsapp.net`
    try {
      // Best-effort existence check; if the check itself fails, send anyway.
      try {
        const check = await sock.onWhatsApp(jid)
        if (Array.isArray(check) && check.length && check[0] && check[0].exists === false) {
          results.push({ id: m.id, ok: false, error: 'Number is not on WhatsApp' })
          log('not on WhatsApp, log', m.id)
          continue
        }
      } catch {}
      const sent = await sock.sendMessage(jid, { text: String(m.text).slice(0, 60000) })
      const waMessageId = sent && sent.key && sent.key.id ? sent.key.id : null
      results.push({ id: m.id, ok: true, waMessageId })
      log('sent, log', m.id, 'wa', waMessageId || '(no id)')
    } catch (e) {
      results.push({ id: m.id, ok: false, error: String(e.message || 'Send failed').slice(0, 200) })
      log('send failed, log', m.id, ':', String(e.message || '').slice(0, 120))
    }
  }
  return results
}

async function main() {
  let queue
  try {
    const r = await api(QUEUE_ENDPOINT)
    if (!r.ok || r.data.ok !== true) throw new Error(`HTTP ${r.status}`)
    queue = r.data
  } catch (e) {
    console.error('[wa-sender] Queue fetch failed:', e.message)
    process.exit(1)
  }

  const messages = Array.isArray(queue.messages) ? queue.messages : []
  const paired = queue.paired === true
  log('Queue:', messages.length, 'message(s), paired:', paired)

  if (messages.length === 0 && paired) {
    log('Nothing to send — exiting without connecting')
    process.exit(0)
  }

  const { state, saveCreds } = await useDbAuthState()

  if (!paired) {
    // Pairing mode: show QR on the admin page until scanned or 4 min pass.
    log('Pairing mode — QR will appear on the Zenvora admin WhatsApp page')
    const { sock, ok, reason } = await connectAndWait(state, saveCreds, {
      deadlineMs: PAIRING_WAIT_MS,
      onQr: async (dataUrl) => {
        await postQueue({ qrDataUrl: dataUrl })
        log('Pairing QR posted to store')
      },
    })
    if (!ok) {
      log('Pairing did not complete (' + reason + ') — clearing QR, next run will retry')
      await postQueue({ qrDataUrl: null })
      process.exit(0)
    }
    const phone = sock.user ? String(sock.user.id).split(':')[0].split('@')[0] : ''
    await flushAuthState(state)
    await postQueue({ qrDataUrl: null, connectedPhone: phone })
    log('Paired successfully')
    // Fall through: send any claimed messages in this same run.
    if (messages.length) {
      const results = await sendQueued(sock, messages)
      await postQueue({ results })
      log('Results posted:', results.filter((r) => r.ok).length, 'sent,', results.filter((r) => !r.ok).length, 'failed')
    }
    await flushAuthState(state)
    try { sock.end(undefined) } catch {}
    process.exit(0)
  }

  // Normal mode.
  const { sock, ok, reason } = await connectAndWait(state, saveCreds, {
    deadlineMs: CONNECT_WAIT_MS,
    onQr: null, // paired already; a QR here means creds went stale
  })
  if (!ok) {
    // Do not post failure results: claimed messages stay leased for
    // 10 minutes and become due again, so the next run retries them.
    log('Could not connect (' + reason + ') — messages stay queued for the next run')
    process.exit(0)
  }

  const results = await sendQueued(sock, messages)
  const posted = await postQueue({ results })
  log(
    'Results', posted ? 'posted' : 'POST FAILED',
    ':', results.filter((r) => r.ok).length, 'sent,',
    results.filter((r) => !r.ok).length, 'failed',
  )

  // Let inbound forwards + creds/keys persistence finish before exiting.
  if (inboundForwards.length) {
    await Promise.race([Promise.allSettled(inboundForwards), sleep(5000)])
  }
  await flushAuthState(state)
  try { sock.end(undefined) } catch {}
  process.exit(posted ? 0 : 1)
}

main().catch((e) => {
  console.error('[wa-sender] Fatal:', e.message)
  process.exit(1)
})
