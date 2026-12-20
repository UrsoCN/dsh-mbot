// Pure-Node, SDK-free async peer envelope protocol for independent Bot-to-Bot messaging (P1 3b, Issue #5).
// Never unlocks owner-only `botctl talk` or treats DSH Agent Teams as a cross-Bot bus.
import { scrubText } from '../transaction/render.js'

export const PEER_ENVELOPE_SCHEMA_VERSION = 1
export const DEFAULT_PEER_MAX_HOPS = 4
export const MAX_PEER_HOPS_LIMIT = 8
export const DEFAULT_PEER_TTL_MS = 300_000
export const MAX_PEER_TTL_MS = 86_400_000
export const MAX_PEER_TEXT_BYTES = 16_384
export const PEER_KINDS = Object.freeze(['request', 'reply', 'notice'])

const BOT_ID_RE = /^bot-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u
const ENVELOPE_KEYS = Object.freeze([
  'schemaVersion',
  'fromBotId',
  'toBotId',
  'requestId',
  'correlationId',
  'causationId',
  'hop',
  'maxHops',
  'ttlMs',
  'sentAt',
  'expiresAt',
  'kind',
  'text',
])
const FRAMING_RE = /^<mbot-peer-envelope schemaVersion="1">\n([\s\S]+)\n<\/mbot-peer-envelope>$/u

function codedError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

function toTimestampMs(value, label = 'timestamp') {
  const ms = value instanceof Date ? value.getTime() : typeof value === 'string' ? Date.parse(value) : Number(value)
  if (!Number.isFinite(ms)) throw new Error(`Invalid peer ${label}`)
  return ms
}

function validateId(value, label) {
  if (typeof value !== 'string' || !value || value.trim() !== value || value.length > 256 || CONTROL_CHAR_RE.test(value)) {
    throw new Error(`Invalid peer ${label}`)
  }
  return value
}

function validateBotId(value, label) {
  if (typeof value !== 'string' || !BOT_ID_RE.test(value)) {
    throw new Error(`Invalid peer ${label}`)
  }
  return value
}

function validateIso(value, label) {
  if (typeof value !== 'string') throw new Error(`Invalid peer ${label}`)
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new Error(`Invalid peer ${label}`)
  return ms
}

export function createPeerEnvelope({
  fromBotId,
  toBotId,
  requestId,
  text,
  correlationId,
  causationId = null,
  hop = 0,
  maxHops = DEFAULT_PEER_MAX_HOPS,
  ttlMs = DEFAULT_PEER_TTL_MS,
  kind = 'request',
  now = new Date(),
  secrets = [],
}) {
  validateBotId(fromBotId, 'fromBotId')
  validateBotId(toBotId, 'toBotId')
  if (fromBotId === toBotId) throw codedError('MBOT_PEER_SELF_MESSAGE', 'Peer Bot cannot send an envelope to itself')
  const reqId = validateId(requestId, 'requestId')
  const corrId = correlationId === undefined ? reqId : validateId(correlationId, 'correlationId')
  const causeId = causationId === null ? null : validateId(causationId, 'causationId')
  if (!PEER_KINDS.includes(kind)) throw new Error(`Invalid peer kind: ${String(kind)}`)
  if (!Number.isSafeInteger(maxHops) || maxHops < 1 || maxHops > MAX_PEER_HOPS_LIMIT) {
    throw new Error(`Peer maxHops must be an integer between 1 and ${MAX_PEER_HOPS_LIMIT}`)
  }
  if (!Number.isSafeInteger(hop) || hop < 0 || hop > maxHops) {
    throw codedError('MBOT_PEER_HOP_LIMIT', `Peer hop (${hop}) exceeds maxHops (${maxHops})`)
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 1000 || ttlMs > MAX_PEER_TTL_MS) {
    throw new Error(`Peer ttlMs must be an integer between 1000 and ${MAX_PEER_TTL_MS}`)
  }
  const rawText = String(text ?? '')
  if (rawText.includes('\0')) throw new Error('Peer envelope text cannot contain NUL bytes')
  const redacted = scrubText(rawText, secrets)
  if (!redacted.trim()) throw new Error('Peer envelope text must be non-empty')
  if (Buffer.byteLength(redacted, 'utf8') > MAX_PEER_TEXT_BYTES) {
    throw new Error(`Peer envelope text exceeds ${MAX_PEER_TEXT_BYTES} UTF-8 bytes`)
  }
  const nowMs = toTimestampMs(now, 'now')
  return Object.freeze({
    schemaVersion: PEER_ENVELOPE_SCHEMA_VERSION,
    fromBotId,
    toBotId,
    requestId: reqId,
    correlationId: corrId,
    causationId: causeId,
    hop,
    maxHops,
    ttlMs,
    sentAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlMs).toISOString(),
    kind,
    text: redacted,
  })
}

export function validatePeerEnvelope(envelope, { now = new Date(), checkExpiry = false } = {}) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Peer envelope must be an object')
  }
  const keys = Object.keys(envelope)
  if (keys.length !== ENVELOPE_KEYS.length || ENVELOPE_KEYS.some(key => !Object.hasOwn(envelope, key))) {
    throw new Error('Peer envelope has missing or unknown fields')
  }
  if (envelope.schemaVersion !== PEER_ENVELOPE_SCHEMA_VERSION) {
    throw new Error(`Unsupported peer envelope schemaVersion: ${String(envelope.schemaVersion)}`)
  }
  validateBotId(envelope.fromBotId, 'fromBotId')
  validateBotId(envelope.toBotId, 'toBotId')
  if (envelope.fromBotId === envelope.toBotId) {
    throw codedError('MBOT_PEER_SELF_MESSAGE', 'Peer Bot cannot send an envelope to itself')
  }
  validateId(envelope.requestId, 'requestId')
  validateId(envelope.correlationId, 'correlationId')
  if (envelope.causationId !== null) validateId(envelope.causationId, 'causationId')
  if (!PEER_KINDS.includes(envelope.kind)) throw new Error(`Invalid peer kind: ${String(envelope.kind)}`)
  if (!Number.isSafeInteger(envelope.maxHops) || envelope.maxHops < 1 || envelope.maxHops > MAX_PEER_HOPS_LIMIT) {
    throw new Error('Invalid peer maxHops')
  }
  if (!Number.isSafeInteger(envelope.hop) || envelope.hop < 0 || envelope.hop > envelope.maxHops) {
    throw codedError('MBOT_PEER_HOP_LIMIT', `Peer hop (${envelope.hop}) exceeds maxHops (${envelope.maxHops})`)
  }
  if (!Number.isSafeInteger(envelope.ttlMs) || envelope.ttlMs < 1000 || envelope.ttlMs > MAX_PEER_TTL_MS) {
    throw new Error('Invalid peer ttlMs')
  }
  const sentMs = validateIso(envelope.sentAt, 'sentAt')
  const expiresMs = validateIso(envelope.expiresAt, 'expiresAt')
  if (expiresMs <= sentMs) throw new Error('Peer expiresAt must be after sentAt')
  if (typeof envelope.text !== 'string' || !envelope.text.trim() || envelope.text.includes('\0')
    || Buffer.byteLength(envelope.text, 'utf8') > MAX_PEER_TEXT_BYTES) {
    throw new Error('Invalid peer envelope text')
  }
  if (checkExpiry) {
    const nowMs = toTimestampMs(now, 'now')
    if (expiresMs <= nowMs) throw codedError('MBOT_PEER_EXPIRED', 'Peer envelope has expired')
  }
  return envelope
}

export function advancePeerHop(parentEnvelope, {
  fromBotId,
  toBotId,
  requestId,
  text,
  kind = 'reply',
  ttlMs,
  now = new Date(),
  secrets = [],
}) {
  validatePeerEnvelope(parentEnvelope, { now, checkExpiry: true })
  if (fromBotId !== parentEnvelope.toBotId) {
    throw codedError('MBOT_PEER_UNAUTHORIZED', 'Only the recipient Bot may advance a peer hop chain')
  }
  const nextHop = parentEnvelope.hop + 1
  if (nextHop > parentEnvelope.maxHops) {
    throw codedError('MBOT_PEER_HOP_LIMIT', `Peer hop (${nextHop}) exceeds maxHops (${parentEnvelope.maxHops})`)
  }
  const nowMs = toTimestampMs(now, 'now')
  const remainingMs = Math.max(0, Date.parse(parentEnvelope.expiresAt) - nowMs)
  if (remainingMs < 1000) throw codedError('MBOT_PEER_EXPIRED', 'Peer envelope TTL remaining is under 1000ms')
  const effectiveTtlMs = ttlMs === undefined ? remainingMs : Math.min(ttlMs, remainingMs)
  return createPeerEnvelope({
    fromBotId,
    toBotId,
    requestId,
    text,
    correlationId: parentEnvelope.correlationId,
    causationId: parentEnvelope.requestId,
    hop: nextHop,
    maxHops: parentEnvelope.maxHops,
    ttlMs: effectiveTtlMs,
    kind,
    now: new Date(nowMs),
    secrets,
  })
}

export class PeerRateLimiter {
  constructor({ maxRequests = 30, windowMs = 60_000 } = {}) {
    if (!Number.isSafeInteger(maxRequests) || maxRequests < 1) throw new Error('Invalid PeerRateLimiter maxRequests')
    if (!Number.isSafeInteger(windowMs) || windowMs < 1000) throw new Error('Invalid PeerRateLimiter windowMs')
    this.maxRequests = maxRequests
    this.windowMs = windowMs
    this.buckets = new Map()
  }

  checkAndConsume(fromBotId, toBotId, nowMs = Date.now()) {
    const key = `${fromBotId}->${toBotId}`
    const cutoff = nowMs - this.windowMs
    const existing = (this.buckets.get(key) ?? []).filter(ts => ts > cutoff)
    if (existing.length >= this.maxRequests) {
      this.buckets.set(key, existing)
      throw codedError('MBOT_PEER_RATE_LIMITED', `Peer rate limit exceeded for ${key}`)
    }
    existing.push(nowMs)
    this.buckets.set(key, existing)
    return { allowed: true, remaining: this.maxRequests - existing.length }
  }
}

export function authorizePeerRoute(policy, envelope, { now = new Date(), rateLimiter = null } = {}) {
  validatePeerEnvelope(envelope, { now, checkExpiry: true })
  if (!policy || typeof policy !== 'object' || policy.toBotId !== envelope.toBotId
    || !Array.isArray(policy.allowedPeers) || !policy.allowedPeers.includes(envelope.fromBotId)) {
    throw codedError('MBOT_PEER_UNAUTHORIZED', `Peer ${envelope.fromBotId} is not allowed to message ${envelope.toBotId}`)
  }
  if (policy.maxHops !== undefined && envelope.hop > policy.maxHops) {
    throw codedError('MBOT_PEER_HOP_LIMIT', `Peer hop (${envelope.hop}) exceeds route maxHops (${policy.maxHops})`)
  }
  if (Array.isArray(policy.allowedKinds) && !policy.allowedKinds.includes(envelope.kind)) {
    throw codedError('MBOT_PEER_KIND_DENIED', `Peer message kind ${envelope.kind} is not allowed on this route`)
  }
  if (rateLimiter) {
    const nowMs = toTimestampMs(now, 'now')
    rateLimiter.checkAndConsume(envelope.fromBotId, envelope.toBotId, nowMs)
  }
  return Object.freeze({
    authorized: true,
    fromBotId: envelope.fromBotId,
    toBotId: envelope.toBotId,
    correlationId: envelope.correlationId,
    hop: envelope.hop,
  })
}

/** Frame peer content explicitly as untrusted reference data before Inbox delivery. */
export function formatPeerEnvelopeText(envelope) {
  validatePeerEnvelope(envelope)
  return `<mbot-peer-envelope schemaVersion="1">\n${JSON.stringify(envelope)}\n</mbot-peer-envelope>`
}

export function parsePeerEnvelopeText(text, options = {}) {
  const match = FRAMING_RE.exec(String(text ?? ''))
  if (!match) throw new Error('Text is not a valid framed peer envelope')
  return validatePeerEnvelope(JSON.parse(match[1]), options)
}
