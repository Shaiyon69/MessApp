import { createElement, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react'
import { Capacitor, registerPlugin } from '@capacitor/core'
import { supabase } from '../supabaseClient'
import toast from 'react-hot-toast'
import { keyStore } from '../lib/keyStore'
import { cacheThumbnail } from '../lib/cacheManager'
import { importPrivateKey, deriveSharedAesKey, encryptWithAesGcm, decryptWithAesGcm, encryptBinaryAesGcm, decryptBinaryAesGcm } from '../lib/crypto'
import { audioSys } from '../lib/SoundEngine'
import { safeHttpUrl } from '../lib/security'
import { normalizeReactionEmoji } from '../lib/reactions'
import { triggerInteractionFeedback } from '../lib/interactionFeedback'
import { reconcileAuthoritativeMessages, removeMessageById } from '../lib/messageReconciliation'
import { createSignedUrlCache, withSignedUrlCache } from '../lib/signedUrlCache'
import { isHydratedAttachment } from '../lib/attachmentCache'
import { INITIAL_MESSAGE_LIMIT, safeCacheLoad, safeCacheSave } from '../lib/messageCache'
import { EXPIRY_SWEEP_MS, dropExpired, expiresAtFrom } from '../lib/messageExpiry'
import { resizeComposer } from '../lib/composerFocus'
import { debug } from '../lib/debug'
import { SEARCH_MIN_QUERY_LENGTH, SEARCH_RESULT_LIMIT, SEARCH_ROOM_CONCURRENCY, SEARCH_ROOM_MESSAGE_LIMIT, describeChannelResult, describeDmResult, escapeIlikePattern, mapWithConcurrency, matchesSearchQuery, rankSearchResults } from '../lib/messageSearch'
import { getRealtimeRetryDelay, shouldScheduleRealtimeRetry, shouldVisibilityCatchUp } from '../lib/realtimeLifecycle'
import { emitRealtime, onRealtime } from '../lib/realtimeBus'
import { withMessageEffect } from '../lib/messageEffects'
import { matchesOrigin, readOriginFilter, writeOriginFilter } from '../lib/messageOrigin'
import { attachmentKind } from '../lib/attachmentKind'

const KeyboardImage =
  window.__messappKeyboardImagePlugin ||
  registerPlugin('KeyboardImage')

window.__messappKeyboardImagePlugin = KeyboardImage
const MESSAGE_SELECT_BASE = '*, profiles!fk_messages_profile(username, avatar_url, public_key), message_reactions(*)'
const MESSAGE_SELECT = `${MESSAGE_SELECT_BASE}, message_attachments(*)`
const SESSION_MEDIA_CACHE_MAX_ROOMS = 8
const SESSION_MEDIA_CACHE_MAX_BYTES = 96 * 1024 * 1024
const PRIORITY_MEDIA_MESSAGE_COUNT = 12
const BACKGROUND_MEDIA_BATCH_SIZE = 6
const sessionHydratedRoomCache = new Map()

const getConversationScopeKey = (userId, view, targetId) => `${userId}:${view}:${targetId}`

const getSessionHydratedMessages = (userId, view, targetId) => {
  const scopeKey = getConversationScopeKey(userId, view, targetId)
  const entry = sessionHydratedRoomCache.get(scopeKey)
  if (!entry) return []
  sessionHydratedRoomCache.delete(scopeKey)
  sessionHydratedRoomCache.set(scopeKey, entry)
  return entry.messages
}

const revokeTemporaryMessageMedia = (messages = []) => {
  for (const message of messages) {
    for (const attachment of message?.message_attachments || []) {
      if (String(attachment?.file_url || '').startsWith('blob:')) {
        try { URL.revokeObjectURL(attachment.file_url) } catch (_err) {}
      }
    }
  }
}

const cacheSessionHydratedMessages = (userId, view, targetId, messages) => {
  if (!userId || !targetId) return
  const scopeKey = getConversationScopeKey(userId, view, targetId)
  const incomingHydrated = messages.filter(message =>
    message?.id && (message.message_attachments || []).some(isHydratedAttachment)
  )
  const existing = sessionHydratedRoomCache.get(scopeKey)?.messages || []
  const hydratedById = new Map(existing.map(message => [message.id, message]))
  incomingHydrated.forEach(message => hydratedById.set(message.id, message))
  const hydrated = Array.from(hydratedById.values()).slice(-INITIAL_MESSAGE_LIMIT)
  if (hydrated.length === 0) return
  const bytes = hydrated.reduce((total, message) => total + (message.message_attachments || []).reduce((attachmentTotal, attachment) => {
    const value = attachment.file_url || ''
    const mediaBytes = Number(attachment.__media_bytes)
    return attachmentTotal + (Number.isFinite(mediaBytes) && mediaBytes > 0
      ? mediaBytes
      : value.startsWith('data:') ? Math.ceil(value.length * 0.75) : value.length * 2)
  }, 0), 0)
  if (bytes > SESSION_MEDIA_CACHE_MAX_BYTES) return

  sessionHydratedRoomCache.delete(scopeKey)
  sessionHydratedRoomCache.set(scopeKey, { messages: hydrated, bytes })
  const totalBytes = () => Array.from(sessionHydratedRoomCache.values()).reduce((total, entry) => total + entry.bytes, 0)
  while (sessionHydratedRoomCache.size > SESSION_MEDIA_CACHE_MAX_ROOMS || totalBytes() > SESSION_MEDIA_CACHE_MAX_BYTES) {
    const oldestKey = sessionHydratedRoomCache.keys().next().value
    const oldestEntry = sessionHydratedRoomCache.get(oldestKey)
    revokeTemporaryMessageMedia(oldestEntry?.messages)
    sessionHydratedRoomCache.delete(oldestKey)
  }
}

const waitForMediaIdle = () => new Promise(resolve => {
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => resolve(), { timeout: 120 })
    return
  }
  setTimeout(resolve, 24)
})

const removeSessionHydratedMessage = (userId, view, targetId, messageId) => {
  if (!userId || !targetId || !messageId) return
  const scopeKey = getConversationScopeKey(userId, view, targetId)
  const entry = sessionHydratedRoomCache.get(scopeKey)
  if (!entry) return
  revokeTemporaryMessageMedia(entry.messages.filter(message => message?.id === messageId))
  const messages = removeMessageById(entry.messages, messageId)
  if (messages.length === 0) {
    sessionHydratedRoomCache.delete(scopeKey)
    return
  }
  sessionHydratedRoomCache.set(scopeKey, { ...entry, messages })
}

const formatBytes = (bytes, decimals = 2) => {
  if (!+bytes) return '0 Bytes'
  const k = 1024
  const dm = decimals < 0 ? 0 : decimals
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB', 'ZB', 'YB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`
}


const mergeMessageLists = (previous = [], incoming = [], field, targetId) => {
  const map = new Map()

  previous
    .filter(message => message && message.id && message[field] === targetId)
    .forEach(message => map.set(message.id, message))

  incoming
    .filter(message => message && message.id && message[field] === targetId)
    .forEach(message => {
      const existing = map.get(message.id)
      map.set(message.id, {
        ...existing,
        ...message,
        profiles: message.profiles || existing?.profiles,
        message_reactions: message.message_reactions || existing?.message_reactions || [],
        message_attachments: message.message_attachments?.length
          ? message.message_attachments
          : existing?.message_attachments || []
      })
    })

  return Array.from(map.values())
    .sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
}

const getAttachmentKind = (file) => {
  if (file?.type?.startsWith('image/')) return 'image'
  if (file?.type?.startsWith('video/')) return 'video'
  if (file?.type?.startsWith('audio/')) return 'audio'
  return 'file'
}
const isReadableDecryptedContent = (value) => value !== null && value !== undefined && !String(value).includes('[Encrypted Message - Unreadable]')
const MAX_IMAGE_SIZE_BYTES = 10 * 1024 * 1024
const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024
const MAX_PENDING_ATTACHMENTS = 10
/* lastModified is deliberately excluded: camera captures on Android come back
   with a generic name and a lastModified stamped when the File was created, so
   two deliveries of the same photo would otherwise fingerprint differently and
   both survive the dedupe below. */
export const getPendingFileFingerprint = (file) => [file?.name, file?.size, file?.type].join(':')
const ALLOWED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'])
const ALLOWED_VIDEO_TYPES = new Set(['video/3gpp', 'video/mp4', 'video/webm', 'video/ogg', 'video/quicktime'])
const ALLOWED_AUDIO_TYPES = new Set(['audio/aac', 'audio/mp4', 'audio/mpeg', 'audio/ogg', 'audio/wav', 'audio/webm', 'audio/x-m4a'])
const BLOCKED_FILE_TYPES = new Set(['image/svg+xml', 'text/html', 'application/xhtml+xml', 'application/javascript', 'text/javascript'])
const BLOCKED_FILE_EXTENSIONS = /\.(?:svg|html?|xhtml|js|mjs)$/i
const isNativeAndroidKeyboardImageCandidate = () =>
  Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'

const ATTACHMENT_URL_TTL_SECONDS = 3600
/* Module scope, not a ref: the same attachment is re-hydrated across
   conversation switches and remounts, and object paths are already unique. */
const attachmentUrlCache = createSignedUrlCache()

const normalizeFileType = (value) => (value || 'application/octet-stream').split(';', 1)[0].trim().toLowerCase()
const getChatAttachmentObjectPath = (value) => {
  if (!value || /^(?:data:|blob:)/i.test(value)) return ''
  if (!/^https?:\/\//i.test(value)) return value
  try {
    const pathname = new URL(value).pathname
    const match = pathname.match(/\/storage\/v1\/object\/(?:public|sign)\/chat-attachments\/(.+)$/)
    return match ? decodeURIComponent(match[1]) : ''
  } catch (_err) {
    return ''
  }
}
const isDebugEnabled = (key) => {
  try { return localStorage.getItem(key) === 'true' } catch (_err) { return false }
}
const createLocalMessageId = () => `local-${crypto.randomUUID()}`
const getLocalProfile = (session, myUsername) => ({
  username: myUsername,
  avatar_url: session?.user?.user_metadata?.avatar_url || null,
  public_key: keyStore.getItem(`e2ee_public_key_${session?.user?.id}`) || null
})

/* Handlers handed to every message row must keep one identity for the lifetime
   of the hook, or MemoizedMessage re-renders the whole list on every keystroke.
   The ref always holds the latest closure, so behaviour is unchanged and there
   is no dependency array to get stale. Event handlers only — never call the
   returned function during render. */
const useStableHandler = (handler) => {
  const ref = useRef(handler)
  useLayoutEffect(() => { ref.current = handler })
  return useCallback((...args) => ref.current(...args), [])
}

const asMessageId = (value) => {
  if (typeof value === 'string' && value.trim()) return value
  if (value && typeof value === 'object' && typeof value.id === 'string' && value.id.trim()) return value.id
  return null
}

const logMessageSendError = (scope, err, payload = {}) => {
  console.error('[MESSAGE_SEND_ERROR]', scope, {
    error: err ? {
      name: err.name,
      message: err.message,
      code: err.code,
      details: err.details,
      hint: err.hint
    } : null,
    payload
  })
}

const findMatchingLocalMessage = (messageList, nextMessage) => {
  return messageList.find(message => {
    if (!message?.__local || message.profile_id !== nextMessage.profile_id) return false
    if (message.reply_to_message_id !== nextMessage.reply_to_message_id) return false
    if (Boolean(message.is_spoiler) !== Boolean(nextMessage.is_spoiler)) return false
    const sameText = String(message.content || '') === String(nextMessage.content || '')
    const localHasAttachment = (message.message_attachments || []).length > 0
    const nextHasAttachment = (nextMessage.message_attachments || []).length > 0
    return sameText || (localHasAttachment && nextHasAttachment)
  })
}

const validateAttachmentFile = (file, expectedKind = 'file') => {
  if (!file) throw new Error('Select a file before sending.')
  const type = normalizeFileType(file.type)
  const name = file.name || ''
  const kind = getAttachmentKind(file)

  if (expectedKind === 'image' || kind === 'image') {
    if (!ALLOWED_IMAGE_TYPES.has(type)) throw new Error('Only JPG, PNG, GIF, WebP, and AVIF images can be sent.')
    if (file.size > MAX_IMAGE_SIZE_BYTES) throw new Error('Images must be 10 MB or smaller.')
    return
  }

  if (expectedKind === 'audio' || kind === 'audio') {
    if (!ALLOWED_AUDIO_TYPES.has(type)) throw new Error('Only AAC, M4A, MP3, OGG, WAV, and WebM audio can be sent.')
    if (file.size > MAX_FILE_SIZE_BYTES) throw new Error('Voice messages must be 25 MB or smaller.')
    return
  }

  if (file.size > MAX_FILE_SIZE_BYTES) throw new Error('Files must be 25 MB or smaller.')
  if (BLOCKED_FILE_TYPES.has(type) || BLOCKED_FILE_EXTENSIONS.test(name)) {
    throw new Error('This file type is blocked for security.')
  }
}

const bufferToDataUrl = (buffer, type = 'application/octet-stream') => {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return `data:${type};base64,${btoa(binary)}`
}

const decryptAttachmentPayload = async (sharedKeys, encryptedPayload) => {
  const keysToTry = [sharedKeys?.main, ...(sharedKeys?.legacy || [])].filter(Boolean)
  for (const key of keysToTry) {
    try {
      return await decryptBinaryAesGcm(key, encryptedPayload)
    } catch (_err) {}
  }
  throw new Error('Attachment could not be decrypted')
}

const UNSEND_UNDO_MS = 5000

export function useChatManager(session, activeChannel, activeDm, view, dms) {
  const [messages, setMessages] = useState([])
  const [replyingTo, setReplyingTo] = useState(null)
  const [inlineDeleteMessageId, setInlineDeleteMessageId] = useState(null)
  const [inlineDeleteStep, setInlineDeleteStep] = useState('options') 
  const [editingMessageId, setEditingMessageId] = useState(null)
  const [editContent, setEditContent] = useState('')
  const [highlightedMessageId, setHighlightedMessageId] = useState(null)
  const [typingUsers, setTypingUsers] = useState([])
  const [isLoadingMore, setIsLoadingMore] = useState(false)
  const [hasMoreMessages, setHasMoreMessages] = useState(true)
  const [isUploading, setIsUploading] = useState(false)
  const [selectedImage, setSelectedImage] = useState(null)
  const [showGifPicker, setShowGifPicker] = useState(false)
  const [localDeletedMessages, setLocalDeletedMessages] = useState(() => JSON.parse(localStorage.getItem(`deleted_msgs_${session.user.id}`) || '[]'))
  // In-memory on purpose: a pending unsend must not outlive the session as a
  // local hide while the row still exists for everyone else.
  const [pendingUnsendIds, setPendingUnsendIds] = useState([])
  const [realtimeDown, setRealtimeDown] = useState(false)
  const [browserOffline, setBrowserOffline] = useState(() => typeof navigator !== 'undefined' && navigator.onLine === false)
  const activeTargetIdRef = useRef(null)
  activeTargetIdRef.current = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id

  useEffect(() => {
    const sync = () => setBrowserOffline(navigator.onLine === false)
    window.addEventListener('online', sync)
    window.addEventListener('offline', sync)
    return () => {
      window.removeEventListener('online', sync)
      window.removeEventListener('offline', sync)
    }
  }, [])
  const [pendingFiles, setPendingFiles] = useState([])
  const [composerSpoiler, setComposerSpoiler] = useState(false)
  const [composerEffect, setComposerEffect] = useState(null)
  /* Sticky for the conversation rather than per message, the way every other
     messenger does it, but cleared on conversation change so it can never
     follow the user into a chat where they did not ask for it. */
  const [composerExpirySeconds, setComposerExpirySeconds] = useState(null)
  const [keyboardImageFallbackMessage, setKeyboardImageFallbackMessage] = useState('')
  const [showLatestMessagesButton, setShowLatestMessagesButton] = useState(false)
  const [peerReadAt, setPeerReadAt] = useState(null)
  /* Own read pointer as it stood when this conversation opened, for the "New
     messages" divider. Captured before the first pointer write below. */
  const [unreadAnchor, setUnreadAnchor] = useState(null)
  const unreadAnchorFetchRef = useRef({ targetId: null, promise: null })
  /* Each visit snapshots the read pointer anew; keeping the first snapshot
     left "New messages" on chats already read after leaving and reopening. */
  const openConversationId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
  useEffect(() => {
    unreadAnchorFetchRef.current = { targetId: null, promise: null }
    setUnreadAnchor(null)
  }, [openConversationId])
  const [messagesLoading, setMessagesLoading] = useState(false)
  const [initialMessagesLoaded, setInitialMessagesLoaded] = useState(false)

  const fileInputRef = useRef(null)
  const genericFileInputRef = useRef(null)
  const messageInputRef = useRef(null)
  const messagesEndRef = useRef(null)
  const scrollContainerRef = useRef(null)
  const typingChannelRef = useRef(null)
  const typingTimeoutRef = useRef(null)
  const seenReceiptWriteRef = useRef('')
  const ownSendScrollRef = useRef({ targetId: null, active: false })
  const activeConversationScopeRef = useRef('')
  const realtimeGenerationRef = useRef(0)
  const realtimeRetryTimerRef = useRef(null)

  const sharedKeysCacheRef = useRef({})
  // DM messages carry the sender/target public keys, so every message used to
  // pay a key import plus an ECDH derive per private key. Same pair, same key:
  // derive each pair once. Holds promises so a parallel page shares one derive.
  const historicalKeyCacheRef = useRef(new Map())
  /* The attachment/reaction subscriptions below cannot be filtered server-side —
     neither table carries a conversation id. This lets their handlers reject
     events for messages we do not have loaded without paying for a fetch. */
  const loadedMessageIdsRef = useRef(new Set())

  const myUsername = session?.user?.user_metadata?.username || session?.user?.email?.split('@')[0]
  const activeTargetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
  activeConversationScopeRef.current = activeTargetId
    ? getConversationScopeKey(session.user.id, view, activeTargetId)
    : ''

  /* Synced during render rather than from an effect: the handlers below read
     this from a Realtime callback, which can land before an effect scheduled by
     the render that added the message has run. */
  loadedMessageIdsRef.current = useMemo(() => new Set(messages.map(message => message.id)), [messages])

  useEffect(() => { localStorage.setItem(`deleted_msgs_${session.user.id}`, JSON.stringify(localDeletedMessages)) }, [localDeletedMessages, session.user.id])
  useEffect(() => {
    // Pre-user-scoped builds cached rooms as local_chat_<room UUID>. Never read
    // those entries because a different account can reuse the same browser.
    for (let index = localStorage.length - 1; index >= 0; index -= 1) {
      const key = localStorage.key(index)
      if (/^local_chat_[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(key || '')) localStorage.removeItem(key)
    }
    const userScopePrefix = `${session.user.id}:`
    return () => {
      for (const key of sessionHydratedRoomCache.keys()) {
        if (key.startsWith(userScopePrefix)) {
          revokeTemporaryMessageMedia(sessionHydratedRoomCache.get(key)?.messages)
          sessionHydratedRoomCache.delete(key)
        }
      }
    }
  }, [session.user.id])
  useEffect(() => {
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    if (targetId) cacheSessionHydratedMessages(session.user.id, view, targetId, messages.filter(message => message?.[field] === targetId))
  }, [activeChannel?.id, activeDm?.dm_room_id, messages, view])

  const getScrollSnapshot = useCallback(() => {
    const target = scrollContainerRef.current
    if (!target) return null
    const { scrollTop, scrollHeight, clientHeight } = target
    return {
      scrollTop,
      scrollHeight,
      clientHeight,
      distanceFromBottom: scrollHeight - scrollTop - clientHeight
    }
  }, [])

  const isNearBottom = useCallback((threshold = 150) => {
    const snapshot = getScrollSnapshot()
    return !snapshot || snapshot.distanceFromBottom < threshold
  }, [getScrollSnapshot])

  const instantScrollToBottom = useCallback((reason = 'instant') => {
    const before = getScrollSnapshot()
    requestAnimationFrame(() => {
      if (scrollContainerRef.current) {
        scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight
      }
      setShowLatestMessagesButton(false)
      if (isDebugEnabled('messappDebugScroll')) {
        console.debug('[SCROLL_DEBUG]', { handler: 'instantScrollToBottom', reason, before, after: getScrollSnapshot() })
      }
    })
  }, [getScrollSnapshot])

  const smoothScrollToBottom = useCallback((reason = 'smooth') => {
    const before = getScrollSnapshot()
    setTimeout(() => {
      requestAnimationFrame(() => {
        if (scrollContainerRef.current) {
          scrollContainerRef.current.scrollTo({ top: scrollContainerRef.current.scrollHeight, behavior: 'smooth' })
        }
        setShowLatestMessagesButton(false)
        if (isDebugEnabled('messappDebugScroll')) {
          console.debug('[SCROLL_DEBUG]', { handler: 'smoothScrollToBottom', reason, before, after: getScrollSnapshot() })
        }
      })
    }, 10)
  }, [getScrollSnapshot])

  const fetchPeerReadAt = useCallback(async (targetId) => {
    if (!targetId || view !== 'home' || !activeDm?.profiles?.id) {
      setPeerReadAt(null)
      return
    }

      const { data } = await supabase
      .from('dm_reads')
      .select('last_read_at')
      .eq('dm_room_id', targetId)
      .eq('profile_id', activeDm.profiles.id)
      .maybeSingle()
    setPeerReadAt(data?.last_read_at || null)
  }, [activeDm?.profiles?.id, view])

  /* Read pointer for whichever conversation is open: DMs write `dm_reads` (which
     doubles as the peer's seen receipt), channels write `channel_reads` — the same
     table/column split `send-message-push` makes. Channels take the latest message
     from any author, because `channels.last_message_at` moves for your own messages
     too and the unread badge compares against it. */
  const markIncomingSeen = useCallback(async (targetId, messageList) => {
    const isChannel = view === 'server'
    /* A hidden tab must not advance a DM pointer — the peer would see "seen" for
       a message nobody looked at. A channel carries no such receipt, so an open
       channel keeps its pointer current in the background and its unread dot
       does not come back on the next server load. */
    if ((view !== 'home' && !isChannel) || !targetId || (!isChannel && document.visibilityState !== 'visible')) {
      if (isDebugEnabled('messappDebugReceipts')) console.debug('[RECEIPT_DEBUG]', { handler: 'markIncomingSeen', earlyReturn: true, view, targetId, visibilityState: document.visibilityState })
      return
    }
    const idColumn = isChannel ? 'channel_id' : 'dm_room_id'
    const latestIncoming = messageList
      .filter(message => message?.[idColumn] === targetId && (isChannel || message.profile_id !== session.user.id) && message.created_at)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0]
    if (!latestIncoming?.created_at) {
      if (isDebugEnabled('messappDebugReceipts')) console.debug('[RECEIPT_DEBUG]', { handler: 'markIncomingSeen', earlyReturn: true, reason: 'no-incoming-created-at', currentUserId: session.user.id, targetId })
      return
    }

    if (unreadAnchorFetchRef.current.targetId !== targetId) {
      const promise = supabase
        .from(isChannel ? 'channel_reads' : 'dm_reads')
        .select('last_read_at')
        .eq('profile_id', session.user.id)
        .eq(idColumn, targetId)
        .maybeSingle()
        .then(({ data }) => setUnreadAnchor({ targetId, at: data?.last_read_at || null }), () => {})
      unreadAnchorFetchRef.current = { targetId, promise }
    }
    // The snapshot must read the pointer before this call moves it.
    await unreadAnchorFetchRef.current.promise

    const readAt = latestIncoming.created_at
    if (seenReceiptWriteRef.current === `${targetId}:${readAt}`) return
    seenReceiptWriteRef.current = `${targetId}:${readAt}`

    const { error } = await supabase
      .from(isChannel ? 'channel_reads' : 'dm_reads')
      .upsert({ profile_id: session.user.id, [idColumn]: targetId, last_read_at: readAt })
    if (error) {
      seenReceiptWriteRef.current = ''
      console.warn('[RECEIPT_DEBUG] seen receipt write failed.', { targetId, currentUserId: session.user.id, readAt, error })
    } else if (isDebugEnabled('messappDebugReceipts')) {
      console.debug('[RECEIPT_DEBUG]', { handler: 'markIncomingSeen', targetId, currentUserId: session.user.id, readAt, writeSucceeded: true })
    }
  }, [session.user.id, view])

  const getSharedKeysForTarget = useCallback(async (targetId, isDm, rawMsgData = []) => {
    if (!isDm) return null;
    if (sharedKeysCacheRef.current[targetId]) return sharedKeysCacheRef.current[targetId];
    
    let targetPubStr = null;
    
    if (activeDm && activeDm.dm_room_id === targetId && activeDm.profiles?.public_key) {
      targetPubStr = activeDm.profiles.public_key;
    } else {
      const dm = dms.find(d => d.dm_room_id === targetId);
      if (dm?.profiles?.public_key) {
        targetPubStr = dm.profiles.public_key;
      } else {
        const theirMsg = rawMsgData.find(m => m.profile_id !== session.user.id && m.profiles?.public_key);
        if (theirMsg) targetPubStr = theirMsg.profiles.public_key;
      }
    }

    const isSelfDM = activeDm?.profiles?.id === session.user.id;
    if (!targetPubStr && isSelfDM) {
       targetPubStr = keyStore.getItem(`e2ee_public_key_${session.user.id}`);
    }

    try {
      const keys = { main: null, legacy: [] };
      const privKeyStr = keyStore.getItem(`e2ee_private_key_${session.user.id}`);
      let mainImpPriv = null;
      
      if (privKeyStr) {
        const privJwk = JSON.parse(privKeyStr);
        mainImpPriv = await importPrivateKey(privJwk);
        
        if (targetPubStr) {
           const pubJwk = JSON.parse(targetPubStr);
           try { keys.main = await deriveSharedAesKey(mainImpPriv, { ...pubJwk, ext: true }); } catch(_err){}
        }
        
        try {
            const selfPubJwk = { kty: privJwk.kty, crv: privJwk.crv, x: privJwk.x, y: privJwk.y, ext: true };
            keys.legacy.push(await deriveSharedAesKey(mainImpPriv, selfPubJwk));
        } catch(_err){}
      }

      const legacyKeysStr = keyStore.getItem(`e2ee_legacy_keys_${session.user.id}`);
      if (legacyKeysStr) {
        const legacyJwks = JSON.parse(legacyKeysStr);
        for (const ljwk of legacyJwks) {
          try {
            const impL = await importPrivateKey({ ...ljwk, ext: true });
            if (targetPubStr) {
               const pubJwk = JSON.parse(targetPubStr);
               try { keys.legacy.push(await deriveSharedAesKey(impL, { ...pubJwk, ext: true })); } catch(_err){}
            }
            
            try {
                const legacyPubJwk = { kty: ljwk.kty, crv: ljwk.crv, x: ljwk.x, y: ljwk.y, ext: true };
                keys.legacy.push(await deriveSharedAesKey(impL, legacyPubJwk));
                if (mainImpPriv) keys.legacy.push(await deriveSharedAesKey(mainImpPriv, legacyPubJwk));
            } catch(_err){}
          } catch(_err) {}
        }
      }
      
      sharedKeysCacheRef.current[targetId] = keys;
      return keys;
    } catch (_err) {
      return null;
    }
  }, [activeDm, dms, session.user.id]);

  const buildEncryptedPayload = useCallback(async (content, targetId, sharedKeys, rawMsgData = []) => {
    if (!sharedKeys?.main) {
      if (view === 'home') throw new Error('DM encryption key unavailable')
      return content
    }
    try {
      const encrypted = await encryptWithAesGcm(sharedKeys.main, content);
      if (view === 'home') {
        let targetPubStr = null;
        if (activeDm?.dm_room_id === targetId && activeDm?.profiles?.public_key) {
            targetPubStr = activeDm.profiles.public_key;
        } else {
            const dm = dms.find(d => d.dm_room_id === targetId);
            if (dm?.profiles?.public_key) {
                targetPubStr = dm.profiles.public_key;
            } else {
              const theirMsg = rawMsgData.find(m => m.profile_id !== session.user.id && m.profiles?.public_key);
              if (theirMsg) targetPubStr = theirMsg.profiles.public_key;
            }
        }

        const myPubStr = keyStore.getItem(`e2ee_public_key_${session.user.id}`);
        if (targetPubStr && myPubStr) {
          encrypted.spub = { ...JSON.parse(myPubStr), ext: true }; 
          encrypted.tpub = { ...JSON.parse(targetPubStr), ext: true }; 
        }
      }
      return JSON.stringify(encrypted);
    } catch (e) {
      if (view === 'home') throw e
      return content
    }
  }, [activeDm, dms, session.user.id, view]);

  const deriveHistoricalKey = useCallback((privateJwk, peerPublicJwk) => {
    const cacheKey = `${privateJwk.x}.${privateJwk.y}|${peerPublicJwk.x}.${peerPublicJwk.y}`
    let derived = historicalKeyCacheRef.current.get(cacheKey)
    if (!derived) {
      derived = importPrivateKey({ ...privateJwk, ext: true })
        .then(importedPrivate => deriveSharedAesKey(importedPrivate, { ...peerPublicJwk, ext: true }))
      historicalKeyCacheRef.current.set(cacheKey, derived)
    }
    return derived
  }, [])

  const decryptMessageList = useCallback(async (msgList, sharedKeys, { hydrateAttachments = true } = {}) => {
    return await Promise.all(msgList.map(async (msg) => {
      const attachments = msg.message_attachments || []
      const deriveHistoricalKeys = async metadata => {
        if (!metadata?.spub || !metadata?.tpub) return []
        const amISender = msg.profile_id === session.user.id
        const rawHistoricalPub = amISender ? metadata.tpub : metadata.spub
        const theirHistoricalPub = { ...rawHistoricalPub, ext: true }
        const privateKeys = []
        const currentPrivateKey = keyStore.getItem(`e2ee_private_key_${session.user.id}`)
        if (currentPrivateKey) privateKeys.push(JSON.parse(currentPrivateKey))
        const legacyPrivateKeys = keyStore.getItem(`e2ee_legacy_keys_${session.user.id}`)
        if (legacyPrivateKeys) privateKeys.push(...JSON.parse(legacyPrivateKeys))
        const historicalKeys = []
        for (const privateJwk of privateKeys) {
          try {
            historicalKeys.push(await deriveHistoricalKey(privateJwk, theirHistoricalPub))
          } catch (_err) {}
        }
        return historicalKeys
      }
      let messageEncryptionMetadata = null
      try {
        const parsedContent = typeof msg.content === 'string' && msg.content.startsWith('{')
          ? JSON.parse(msg.content)
          : msg.content
        if (parsedContent?.spub && parsedContent?.tpub) messageEncryptionMetadata = parsedContent
      } catch (_err) {}
      const messageHistoricalKeys = await deriveHistoricalKeys(messageEncryptionMetadata)
      let attachmentPatch = {}
      let resolvedAttachments = attachments
      if (hydrateAttachments && attachments.length > 0) {
        resolvedAttachments = await Promise.all(attachments.map(async attachment => {
          const encryptedAttachment = attachment.file_type?.startsWith('encrypted:')
          try {
            const objectPath = getChatAttachmentObjectPath(attachment.file_url)
            let attachmentUrl = attachment.file_url
            if (objectPath) {
              attachmentUrl = await withSignedUrlCache(attachmentUrlCache, objectPath, ATTACHMENT_URL_TTL_SECONDS, async () => {
                const { data: signedData, error: signedError } = await supabase.storage
                  .from('chat-attachments')
                  .createSignedUrl(objectPath, ATTACHMENT_URL_TTL_SECONDS)
                if (signedError) throw signedError
                return signedData.signedUrl
              })
            }
            if (!encryptedAttachment) return { ...attachment, file_url: attachmentUrl, is_unavailable: false }

            const response = await fetch(attachmentUrl)
            if (!response.ok) throw new Error(`Attachment fetch failed: ${response.status}`)
            const encryptedPayload = await response.json()
            const attachmentHistoricalKeys = encryptedPayload?.spub && encryptedPayload?.tpub
              ? await deriveHistoricalKeys(encryptedPayload)
              : messageHistoricalKeys
            const decryptionKeys = [
              ...attachmentHistoricalKeys,
              sharedKeys?.main,
              ...(sharedKeys?.legacy || [])
            ].filter(Boolean)
            const decryptedBuffer = await decryptAttachmentPayload({
              main: decryptionKeys[0] || null,
              legacy: decryptionKeys.slice(1)
            }, encryptedPayload)
            const originalType = normalizeFileType(attachment.file_type.replace('encrypted:', '') || encryptedPayload.type || 'application/octet-stream')
            const safeType = ALLOWED_IMAGE_TYPES.has(originalType) || ALLOWED_VIDEO_TYPES.has(originalType) || ALLOWED_AUDIO_TYPES.has(originalType)
              ? originalType
              : 'application/octet-stream'
            const shouldUseObjectUrl = ALLOWED_VIDEO_TYPES.has(safeType) || ALLOWED_AUDIO_TYPES.has(safeType)
            return {
              ...attachment,
              storage_file_url: attachment.file_url,
              storage_file_type: attachment.file_type,
              file_url: shouldUseObjectUrl
                ? URL.createObjectURL(new Blob([decryptedBuffer], { type: safeType }))
                : bufferToDataUrl(decryptedBuffer, safeType),
              file_type: safeType,
              file_name: encryptedPayload.name || attachment.file_name,
              file_size: encryptedPayload.size || attachment.file_size,
              __media_bytes: decryptedBuffer.byteLength,
              is_unavailable: false
            }
          } catch (error) {
            debug.warn('ATTACHMENT_HYDRATE', { operation: 'resolve-attachment', error })
            return { ...attachment, file_url: '', is_unavailable: true }
          }
        }))
        const firstResolved = resolvedAttachments.find(attachment => attachment.file_url)
        attachmentPatch = {
          message_attachments: resolvedAttachments,
          attachment_error: resolvedAttachments.some(attachment => attachment.is_unavailable)
        }
        if (firstResolved) {
          const legacyUrlKey = firstResolved.file_type?.startsWith('image/') ? 'image_url' : 'file_url'
          attachmentPatch[legacyUrlKey] = firstResolved.file_url
          attachmentPatch.file_name = firstResolved.file_name
          attachmentPatch.file_size = formatBytes(firstResolved.file_size)
        }
      }
      const contentStr = typeof msg.content === 'object' && msg.content !== null ? JSON.stringify(msg.content) : msg.content;
      
      if (contentStr && typeof contentStr === 'string' && contentStr.startsWith('{') && contentStr.includes('ciphertext')) {
        try {
          const encObj = JSON.parse(contentStr);
          if (encObj.iv && encObj.ciphertext) {
            let decryptedContent = null;
            let unlocked = false;

            if (encObj.spub && encObj.tpub) {
              const amISender = msg.profile_id === session.user.id;
              const rawHistoricalPub = amISender ? encObj.tpub : encObj.spub;
              const theirHistoricalPub = { ...rawHistoricalPub, ext: true };
              
              const keysToTry = [];
              const privKeyStr = keyStore.getItem(`e2ee_private_key_${session.user.id}`);
              if (privKeyStr) keysToTry.push(JSON.parse(privKeyStr));
              const legacyKeysStr = keyStore.getItem(`e2ee_legacy_keys_${session.user.id}`);
              if (legacyKeysStr) keysToTry.push(...JSON.parse(legacyKeysStr));

              for (const privJwk of keysToTry) {
                 try {
                    const historicalShared = await deriveHistoricalKey(privJwk, theirHistoricalPub);
                    const attempt = await decryptWithAesGcm(historicalShared, encObj);
                    
                    if (isReadableDecryptedContent(attempt)) {
                        decryptedContent = attempt;
                        unlocked = true;
                        break;
                    }
                 } catch(_err) {}
              }
            }

            if (!unlocked && sharedKeys?.main) {
              try { 
                const attempt = await decryptWithAesGcm(sharedKeys.main, encObj); 
                if (isReadableDecryptedContent(attempt)) {
                    decryptedContent = attempt; 
                    unlocked = true; 
                }
              } catch(_err) {}
            }
            if (!unlocked && sharedKeys?.legacy) {
              for (const lKey of sharedKeys.legacy) {
                try { 
                  const attempt = await decryptWithAesGcm(lKey, encObj); 
                  if (isReadableDecryptedContent(attempt)) {
                      decryptedContent = attempt; 
                      unlocked = true; 
                      break; 
                  }
                } catch(_err) {}
              }
            }

            if (unlocked) {
               const finalMsg = { ...msg, ...attachmentPatch, content: decryptedContent };
               delete finalMsg.is_unreadable;
               return finalMsg;
            } else {
               if (msg.image_url || msg.file_url || attachmentPatch.image_url || attachmentPatch.file_url || attachmentPatch.message_attachments?.length) {
                   const cleanedMsg = { ...msg, ...attachmentPatch, content: '' };
                   delete cleanedMsg.is_unreadable;
                   return cleanedMsg;
               }
               return { ...msg, content: '', is_unreadable: true };
            }
          }
        } catch (_err) {
          if (msg.image_url || msg.file_url || attachmentPatch.image_url || attachmentPatch.file_url || attachmentPatch.message_attachments?.length) {
             const cleanedMsg = { ...msg, ...attachmentPatch, content: '' };
             delete cleanedMsg.is_unreadable;
             return cleanedMsg;
          }
          return { ...msg, content: '', is_unreadable: true };
        }
      }
      return { ...msg, ...attachmentPatch, content: contentStr };
    }));
  }, [deriveHistoricalKey, session.user.id]);

  const queuePendingAttachments = useCallback((candidates) => {
    const valid = []
    for (const candidate of Array.from(candidates || [])) {
      const file = candidate?.file || candidate
      if (!file) continue
      const kind = getAttachmentKind(file)
      try {
        validateAttachmentFile(file, kind)
        valid.push({
          id: crypto.randomUUID(),
          file,
          fingerprint: getPendingFileFingerprint(file),
          type: kind,
          name: file.name || (kind === 'image' ? 'image' : kind === 'video' ? 'video' : 'attachment'),
          size: file.size
        })
      } catch (error) {
        toast.error(`${file.name || 'Attachment'}: ${error.message}`)
      }
    }
    if (!valid.length) return false
    setPendingFiles(previous => {
      const existingFingerprints = new Set(previous.map(item => item.fingerprint).filter(Boolean))
      const unique = valid.filter(item => {
        if (!item.fingerprint || existingFingerprints.has(item.fingerprint)) return false
        existingFingerprints.add(item.fingerprint)
        return true
      })
      const available = Math.max(0, MAX_PENDING_ATTACHMENTS - previous.length)
      if (unique.length > available) toast.error(`You can send up to ${MAX_PENDING_ATTACHMENTS} attachments at once.`)
      return [...previous, ...unique.slice(0, available)]
    })
    return true
  }, [])

  const queuePendingAttachmentFromFile = useCallback((file) => queuePendingAttachments([file]), [queuePendingAttachments])

  const removePendingFile = useCallback((index) => {
    setPendingFiles(previous => previous.filter((_, itemIndex) => itemIndex !== index))
  }, [])

  const togglePendingFileSpoiler = useCallback((index) => {
    setPendingFiles(previous => previous.map((item, itemIndex) => itemIndex === index
      ? { ...item, isSpoiler: !item.isSpoiler }
      : item
    ))
  }, [])

  const fileFromNativeKeyboardImage = useCallback(async ({ uri, path, filename, mimeType }) => {
    const sourceUri = uri || (path ? `file://${path}` : '')
    if (!sourceUri) throw new Error('Keyboard image URI missing')

    const response = await fetch(Capacitor.convertFileSrc(sourceUri))
    if (!response.ok) throw new Error('Keyboard image could not be loaded')

    const blob = await response.blob()
    const type = mimeType || blob.type || 'application/octet-stream'
    return new File([blob], filename || 'keyboard-image', { type })
  }, [])

  useEffect(() => {
    if (!isNativeAndroidKeyboardImageCandidate()) return undefined

    let isMounted = true
    let imageListener
    let errorListener

    const setupKeyboardImageBridge = async () => {
      if (!Capacitor.isPluginAvailable('KeyboardImage')) {
        if (isMounted) setKeyboardImageFallbackMessage('Keyboard GIF insert is not supported on this device. Use the attachment button instead.')
        return
      }

      try {
        const availability = await KeyboardImage.isAvailable()
        if (!availability?.available) {
          if (isMounted) setKeyboardImageFallbackMessage('Keyboard GIF insert is not supported on this device. Use the attachment button instead.')
          return
        }

        if (isMounted) setKeyboardImageFallbackMessage('')
        imageListener = await KeyboardImage.addListener('keyboardImageReceived', async (payload) => {
          try {
            const file = await fileFromNativeKeyboardImage(payload)
            queuePendingAttachmentFromFile(file)
          } catch (_err) {
            toast.error('Keyboard image could not be added.')
          }
        })
        errorListener = await KeyboardImage.addListener('keyboardImageError', () => {
          toast.error('Keyboard image could not be added.')
        })
      } catch (_err) {
        if (isMounted) setKeyboardImageFallbackMessage('Keyboard GIF insert is not supported on this device. Use the attachment button instead.')
      }
    }

    setupKeyboardImageBridge()

    return () => {
      isMounted = false
      imageListener?.remove()
      errorListener?.remove()
    }
  }, [fileFromNativeKeyboardImage, queuePendingAttachmentFromFile])

  const handlePaste = useCallback((e) => {
    const items = e.clipboardData?.items || e.dataTransfer?.items;
    if (!items) return;
    const files = []
    for (const item of items) {
      if (item.kind === 'file' || item.type.indexOf('image') !== -1) {
        const file = item.getAsFile();
        if (file) files.push(file)
      }
    }
    if (files.length && queuePendingAttachments(files)) e.preventDefault()
  }, [queuePendingAttachments]);

  const handleBeforeInput = useCallback((e) => {
    const items = e.dataTransfer?.items;
    if (!items) return;
    const files = []
    for (const item of items) {
      if (item.kind === 'file' || item.type?.startsWith('image/')) {
        const file = item.getAsFile();
        if (file) files.push(file)
      }
    }
    if (files.length && queuePendingAttachments(files)) e.preventDefault()
  }, [queuePendingAttachments]);

  const fetchSurroundingMessages = async (targetMessage) => {
    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id

    const { data: olderMessages } = await supabase.from('messages').select(MESSAGE_SELECT).eq(field, targetId).lt('created_at', targetMessage.created_at).order('created_at', { ascending: false }).limit(20)
    const { data: newerMessages } = await supabase.from('messages').select(MESSAGE_SELECT).eq(field, targetId).gte('created_at', targetMessage.created_at).order('created_at', { ascending: true }).limit(20)

    if (olderMessages || newerMessages) {
      const combinedMessages = [...(olderMessages || []).reverse(), ...(newerMessages || [])]
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', combinedMessages);
      const decryptedData = await decryptMessageList(combinedMessages, sharedKeys);

      setMessages(prev => {
        const safePrev = prev.filter(m => m[field] === targetId);
        const merged = [...safePrev, ...decryptedData];
        const uniqueData = Array.from(new Map(merged.filter(m => m && m.id).map(item => [item.id, item])).values());
        uniqueData.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        safeCacheSave(session.user.id, targetId, uniqueData);
        return uniqueData;
      })
      
      setTimeout(() => {
        const messageElement = document.getElementById(`message-${targetMessage.id}`)
        if (messageElement && scrollContainerRef.current) {
          messageElement.scrollIntoView({ behavior: 'auto', block: 'center' })
          setHighlightedMessageId(targetMessage.id)
          setTimeout(() => setHighlightedMessageId(null), 2500)
        }
      }, 100)
    } else toast.error("Failed to load message context.")
  }

  const scrollToMessage = useStableHandler(async (message) => {
    const messageElement = document.getElementById(`message-${message.id}`)
    if (messageElement && scrollContainerRef.current) {
      messageElement.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightedMessageId(message.id)
      setTimeout(() => setHighlightedMessageId(null), 2500)
    } else {
      await fetchSurroundingMessages(message)
    }
  })

  /* Hydrating one attachment costs a signed-URL round trip and, in a DM, a
     download plus an AES-GCM decrypt. Firing a whole page of those at once
     starves the connection, and every failure blanks its attachment for good
     (see the catch in decryptMessageList). So every page — the first one and
     each scrollback page — feeds through here: newest media first, the rest a
     few at a time between idle frames. */
  const hydrateMediaInBackground = useCallback((pageMessages, { sharedKeys, targetId, field, isCurrentScope, priority = 'newest' }) => {
    const mediaMessages = pageMessages.filter(message => message.message_attachments?.length)
    if (mediaMessages.length === 0) return
    /* Whichever end of the page the user is actually looking at goes first: the
       bottom on the opening page, the top on a page paged in by scrolling up. */
    const priorityMedia = priority === 'oldest'
      ? mediaMessages.slice(0, PRIORITY_MEDIA_MESSAGE_COUNT)
      : mediaMessages.slice(-PRIORITY_MEDIA_MESSAGE_COUNT)
    const backgroundMedia = priority === 'oldest'
      ? mediaMessages.slice(PRIORITY_MEDIA_MESSAGE_COUNT).reverse()
      : mediaMessages.slice(0, -PRIORITY_MEDIA_MESSAGE_COUNT)
    const hydrateBatch = async batch => {
      if (!batch.length || !isCurrentScope()) return
      const hydratedData = await decryptMessageList(batch, sharedKeys)
      if (!isCurrentScope()) return
      cacheSessionHydratedMessages(session.user.id, view, targetId, hydratedData)
      setMessages(prev => {
        const updated = mergeMessageLists(prev, hydratedData, field, targetId)
        safeCacheSave(session.user.id, targetId, updated)
        return isCurrentScope() ? updated : prev
      })
    }
    void (async () => {
      try {
        await hydrateBatch(priorityMedia)
        for (let index = backgroundMedia.length; index > 0; index -= BACKGROUND_MEDIA_BATCH_SIZE) {
          await waitForMediaIdle()
          const start = Math.max(0, index - BACKGROUND_MEDIA_BATCH_SIZE)
          await hydrateBatch(backgroundMedia.slice(start, index))
        }
      } catch (error) {
        debug.warn('ATTACHMENT_HYDRATE', { operation: 'background-batch', error })
      }
    })()
  }, [decryptMessageList, session.user.id, view])

  const fetchOlderMessages = useCallback(async () => {
    if (isLoadingMore || !hasMoreMessages || messages.length === 0) return;
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id;
    if (!targetId) return;

    setIsLoadingMore(true);
    const oldestMessage = messages[0];
    const field = view === 'server' ? 'channel_id' : 'dm_room_id';
    const expectedScope = getConversationScopeKey(session.user.id, view, targetId)
    const isCurrentScope = () => activeConversationScopeRef.current === expectedScope

    const { data, error } = await supabase.from('messages')
      .select(MESSAGE_SELECT)
      .eq(field, targetId)
      .lt('created_at', oldestMessage.created_at)
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) { setIsLoadingMore(false); return; }
    if (data.length < 50) setHasMoreMessages(false);

    if (data.length > 0) {
      const chronoData = data.reverse();
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', chronoData);
      // Text first: waiting on a page of attachments before painting made
      // scrollback feel stuck, and hydrating them in one burst is what blanked
      // them. hydrateMediaInBackground fills the media in behind this.
      const decryptedData = await decryptMessageList(chronoData, sharedKeys, { hydrateAttachments: false });
      if (!isCurrentScope()) { setIsLoadingMore(false); return; }

      let anchorOffsetTop = 0;
      let previousScrollTop = 0;
      if (scrollContainerRef.current) {
        const anchorElement = document.getElementById(`message-${oldestMessage.id}`);
        if (anchorElement) {
           anchorOffsetTop = anchorElement.offsetTop;
           previousScrollTop = scrollContainerRef.current.scrollTop;
        }
      }

      /* prev is the incoming side so anything already hydrated wins over the
         raw rows we just read back. */
      setMessages(prev => {
        const merged = mergeMessageLists(decryptedData, prev, field, targetId);
        safeCacheSave(session.user.id, targetId, merged);
        return merged;
      });

      hydrateMediaInBackground(decryptedData, { sharedKeys, targetId, field, isCurrentScope, priority: 'oldest' });

      setIsLoadingMore(false);

      if (anchorOffsetTop > 0) {
        setTimeout(() => {
           requestAnimationFrame(() => {
             const newAnchorElement = document.getElementById(`message-${oldestMessage.id}`);
             if (newAnchorElement && scrollContainerRef.current) {
               scrollContainerRef.current.scrollTop = previousScrollTop + (newAnchorElement.offsetTop - anchorOffsetTop);
             }
           });
        }, 0);
      }
    } else {
      setIsLoadingMore(false);
    }
  }, [activeChannel?.id, activeDm?.dm_room_id, view, isLoadingMore, hasMoreMessages, messages, session.user.id, getSharedKeysForTarget, decryptMessageList, hydrateMediaInBackground]);

  const handleScroll = (e) => {
    const target = e.target
    const distanceFromBottom = target.scrollHeight - target.scrollTop - target.clientHeight
    setShowLatestMessagesButton(distanceFromBottom > 180)
    if (target.scrollTop <= 5) fetchOlderMessages();
  };

  const scrollToLatestMessages = useCallback(() => {
    smoothScrollToBottom()
  }, [smoothScrollToBottom])

  const fetchCurrentMessages = useCallback(async () => {
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    if (!targetId) return;

    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const expectedScope = getConversationScopeKey(session.user.id, view, targetId)
    const isCurrentScope = () => activeConversationScopeRef.current === expectedScope
    setMessagesLoading(true)

    const persistedData = safeCacheLoad(session.user.id, targetId)
    const cachedData = mergeMessageLists(persistedData, getSessionHydratedMessages(session.user.id, view, targetId), field, targetId)
    if (cachedData.length > 0) {
      const validCache = Array.from(new Map(cachedData.filter(m => m && m.id).map(item => [item.id, item])).values())
      setMessages(prev => mergeMessageLists(prev, validCache, field, targetId))
    }

    try {
    const { data } = await supabase.from('messages').select(MESSAGE_SELECT).eq(field, targetId).order('created_at', { ascending: false }).limit(INITIAL_MESSAGE_LIMIT)
    if (!isCurrentScope()) return
      
    if (data) {
      if (data.length < INITIAL_MESSAGE_LIMIT) setHasMoreMessages(false);
      const chronoData = data.reverse()
      const hydratedById = new Map(getSessionHydratedMessages(session.user.id, view, targetId).map(message => [message.id, message]))
      const chronoWithHydratedMedia = chronoData.map(message => {
        const hydrated = hydratedById.get(message.id)
        return hydrated?.message_attachments?.length
          ? { ...message, message_attachments: hydrated.message_attachments }
          : message
      })
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', chronoData);
      const decryptedData = await decryptMessageList(chronoWithHydratedMedia, sharedKeys, { hydrateAttachments: false });
      if (!isCurrentScope()) return

      setMessages(prev => {
        const updated = reconcileAuthoritativeMessages(prev, decryptedData, field, targetId)
        safeCacheSave(session.user.id, targetId, updated)
        return isCurrentScope() ? updated : prev
      })

      requestAnimationFrame(() => {
        setTimeout(() => {
          instantScrollToBottom('initial_fetch_loaded')
        }, 80)
      })

      // Media access can involve signed-URL requests plus downloads and DM
      // decryption. Keep it outside the first-render critical path.
      hydrateMediaInBackground(chronoWithHydratedMedia, { sharedKeys, targetId, field, isCurrentScope })
      }
    } finally {
      if (isCurrentScope()) {
        setInitialMessagesLoaded(true)
        setMessagesLoading(false)
      }
    }
  }, [activeChannel?.id, activeDm?.dm_room_id, view, getSharedKeysForTarget, decryptMessageList, instantScrollToBottom, hydrateMediaInBackground])

  // Backfills messages missed while the Realtime channel was down (reconnect,
  // tab/app foregrounded after being backgrounded). Merges without forcing a
  // scroll jump, since the user may be reading scrollback when this fires.
  const catchUpMissedMessages = useCallback(async () => {
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    if (!targetId) return
    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const expectedScope = getConversationScopeKey(session.user.id, view, targetId)
    const isCurrentScope = () => activeConversationScopeRef.current === expectedScope

    const { data } = await supabase.from('messages').select(MESSAGE_SELECT).eq(field, targetId).order('created_at', { ascending: false }).limit(INITIAL_MESSAGE_LIMIT)
    if (!isCurrentScope() || !data) return

    const chronoData = data.reverse()
    const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', chronoData)
    const decryptedData = await decryptMessageList(chronoData, sharedKeys)
    if (!isCurrentScope()) return

    const wasNearBottom = isNearBottom()
    setMessages(prev => {
      const updated = mergeMessageLists(prev, decryptedData, field, targetId)
      safeCacheSave(session.user.id, targetId, updated)
      return updated
    })
    if (wasNearBottom) smoothScrollToBottom('realtime-catch-up')
  }, [activeChannel?.id, activeDm?.dm_room_id, view, session.user.id, getSharedKeysForTarget, decryptMessageList, isNearBottom, smoothScrollToBottom])

  useEffect(() => {
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    if (!targetId) { setMessages([]); setTypingUsers([]); setMessagesLoading(false); setInitialMessagesLoaded(false); return; }
    
    setHasMoreMessages(true);
    const persistedMessages = safeCacheLoad(session.user.id, targetId)
    const sessionHydratedMessages = getSessionHydratedMessages(session.user.id, view, targetId)
    const cachedMessages = mergeMessageLists(persistedMessages, sessionHydratedMessages, view === 'server' ? 'channel_id' : 'dm_room_id', targetId)
    setInitialMessagesLoaded(false)
    setMessagesLoading(true)
    setComposerExpirySeconds(null)
    // The cache can outlive the messages in it; the server read policy hides
    // expired rows, so the local copy has to be filtered on the way in too.
    setMessages(dropExpired(cachedMessages))
    instantScrollToBottom('chat_switch_cache')

    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const expectedScope = getConversationScopeKey(session.user.id, view, targetId)
    const isCurrentScope = () => activeConversationScopeRef.current === expectedScope
    fetchCurrentMessages() 
    fetchPeerReadAt(targetId)

    // Private: only members of this DM room or channel may join (realtime.messages RLS).
    const roomChannel = supabase.channel(`room:${targetId}`, { config: { private: true, broadcast: { self: false } } })
    const handledMessageIds = new Set()

    // Fetches/decrypts/merges one message by id. Called from the sender's
    // 'new-message' broadcast (fast path) and from the database trigger's
    // 'messages' INSERT event (authoritative, also reaches the sender).
    // handledMessageIds prevents double sound/fetch when both fire.
    const hydrateAndAppendMessage = async (messageId, { senderId } = {}) => {
      if (!isCurrentScope() || !messageId || handledMessageIds.has(messageId)) return
      handledMessageIds.add(messageId)
      if (senderId !== undefined && senderId !== session.user.id) {
        audioSys.playMessageReceived()
        triggerInteractionFeedback('message-received')
      }
      const [
        { data: fullMsg, error: fullMsgError },
        { data: attachments, error: attachmentsError }
      ] = await Promise.all([
        supabase.from('messages').select(MESSAGE_SELECT_BASE).eq('id', messageId).single(),
        supabase.from('message_attachments').select('*').eq('message_id', messageId)
      ])
      if (!isCurrentScope()) return
      if (!fullMsg) {
        console.error('[REALTIME_MESSAGE_FETCH_FAILED]', { messageId, targetId, code: fullMsgError?.code, message: fullMsgError?.message })
        handledMessageIds.delete(messageId)
        return
      }
      if (attachmentsError) {
        console.error('[REALTIME_ATTACHMENTS_FETCH_FAILED]', { messageId, targetId, code: attachmentsError?.code, message: attachmentsError?.message })
      }

      const messageWithAttachments = { ...fullMsg, message_attachments: attachments || [] }
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', [messageWithAttachments]);
      const [decryptedMsg] = await decryptMessageList([messageWithAttachments], sharedKeys);
      if (!isCurrentScope()) return

      const isAtBottom = isNearBottom()
      const renderedMessage = decryptedMsg

      let didAppendMessage = false
      let replacedLocalEcho = false
      setMessages(prev => {
        if (prev.some(msg => msg.id === renderedMessage.id)) return prev;
        const safePrev = prev.filter(m => m[field] === targetId);
        if (renderedMessage[field] !== targetId) return safePrev;
        const matchingLocal = renderedMessage.profile_id === session.user.id ? findMatchingLocalMessage(safePrev, renderedMessage) : null
        const updated = matchingLocal
          ? safePrev.map(msg => msg.id === matchingLocal.id ? { ...renderedMessage, __delivery_status: 'sent' } : msg)
          : [...safePrev, renderedMessage]
        didAppendMessage = !matchingLocal
        replacedLocalEcho = Boolean(matchingLocal)
        updated.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        safeCacheSave(session.user.id, targetId, updated);
        return updated;
      })

      if (replacedLocalEcho) {
        ownSendScrollRef.current = { targetId: null, active: false }
        if (isDebugEnabled('messappDebugScroll')) {
          console.debug('[SCROLL_DEBUG]', { handler: 'realtime-insert', reason: 'replaced-local-echo', messageId: decryptedMsg.id, targetId })
        }
      } else if (didAppendMessage && (isAtBottom || decryptedMsg.profile_id === session.user.id)) {
        const reason = decryptedMsg.profile_id === session.user.id ? 'own-realtime-insert' : 'incoming-at-bottom'
        if (decryptedMsg.profile_id === session.user.id && ownSendScrollRef.current.active) {
          instantScrollToBottom(reason)
          ownSendScrollRef.current = { targetId: null, active: false }
        } else {
          smoothScrollToBottom(reason)
        }
      } else if (didAppendMessage) {
        setShowLatestMessagesButton(true);
      }
    }
    
    roomChannel.on('presence', { event: 'sync' }, () => {
      if (!isCurrentScope()) return
      const state = roomChannel.presenceState()
      const rawTypers = Object.values(state).flatMap(p => p).filter(p => p.user_id !== session.user.id)
      const uniqueTypers = Array.from(new Map(rawTypers.map(p => [p.user_id, p])).values())
      setTypingUsers(uniqueTypers)
    })

    roomChannel.on('broadcast', { event: 'new-message' }, ({ payload }) => {
      hydrateAndAppendMessage(payload?.messageId, { senderId: payload?.senderId })
    })

    /* Database changes arrive as Broadcast from triggers
       (20261103155000_broadcast_realtime.sql): ids only, never content. Each
       event also goes on the bus for Poll and ThreadPanel, which live inside
       this conversation and so need no channel of their own. */
    for (const event of ['messages', 'message_attachments', 'message_reactions', 'poll_votes', 'dm_reads']) {
      roomChannel.on('broadcast', { event }, ({ payload }) => emitRealtime(event, payload))
    }
    const offRoomListeners = []

    offRoomListeners.push(onRealtime('messages', (change) => {
      if (change.type === 'INSERT') {
        hydrateAndAppendMessage(change.id, { senderId: change.profile_id })
      }

      if (change.type === 'UPDATE') {
        (async () => {
          const { data: fullMsg } = await supabase.from('messages').select(MESSAGE_SELECT).eq('id', change.id).single()
          if (!fullMsg) return
          const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', [fullMsg]);
          const [decryptedMsg] = await decryptMessageList([fullMsg], sharedKeys);
          if (!isCurrentScope()) return

          setMessages(current => {
            const updated = current.map(msg => {
              if (msg.id !== decryptedMsg.id) return msg
              return {
                ...msg,
                ...decryptedMsg,
                profiles: decryptedMsg.profiles || msg.profiles,
                message_reactions: decryptedMsg.message_reactions || msg.message_reactions,
                message_attachments: decryptedMsg.message_attachments?.length ? decryptedMsg.message_attachments : msg.message_attachments
              }
            })
            safeCacheSave(session.user.id, targetId, updated)
            return updated
          })
        })();
      }
      
      if (change.type === 'DELETE') {
        if (!isCurrentScope()) return
        setMessages(current => {
          const updated = current.filter(msg => msg.id !== change.id)
          safeCacheSave(session.user.id, targetId, updated)
          return updated
        })
      }
    }))

    offRoomListeners.push(onRealtime('message_attachments', ({ message_id: messageId }) => {
      (async () => {
        if (!messageId) return
        // A message we have not loaded has nothing on screen to update, and the
        // messages INSERT handler hydrates its own attachments.
        if (!loadedMessageIdsRef.current.has(messageId)) return
        const { data: fullMsg } = await supabase.from('messages').select(MESSAGE_SELECT).eq('id', messageId).single()
        if (!fullMsg || fullMsg[field] !== targetId) return
        const attachments = fullMsg.message_attachments || []
        const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', [fullMsg])
        const [decryptedMsg] = await decryptMessageList([{ ...fullMsg, message_attachments: attachments }], sharedKeys)
        if (!isCurrentScope()) return

        setMessages(current => {
          const safePrev = current.filter(m => m[field] === targetId)
          const updated = safePrev.some(msg => msg.id === decryptedMsg.id)
            ? safePrev.map(msg => msg.id === decryptedMsg.id ? { ...msg, ...decryptedMsg } : msg)
            : [...safePrev, decryptedMsg]
          updated.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
          safeCacheSave(session.user.id, targetId, updated)
          return updated
        })
      })()
    }))

    offRoomListeners.push(onRealtime('message_reactions', ({ message_id: messageId }) => {
      (async () => {
        if (!messageId) return
        // The setMessages below already no-ops for a message we do not hold,
        // so reject it before paying for the fetch.
        if (!loadedMessageIdsRef.current.has(messageId)) return
        const { data: fullMsg } = await supabase.from('messages').select(MESSAGE_SELECT).eq('id', messageId).single()
        if (!fullMsg || fullMsg[field] !== targetId) return
        const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', [fullMsg])
        const [decryptedMsg] = await decryptMessageList([fullMsg], sharedKeys)
        if (!isCurrentScope()) return

        setMessages(current => {
          if (!current.some(msg => msg.id === decryptedMsg.id)) return current
          const updated = current.map(msg => msg.id === decryptedMsg.id ? {
            ...msg,
            ...decryptedMsg,
            profiles: decryptedMsg.profiles || msg.profiles,
            message_attachments: decryptedMsg.message_attachments?.length ? decryptedMsg.message_attachments : msg.message_attachments
          } : msg)
          safeCacheSave(session.user.id, targetId, updated)
          return updated
        })
      })()
    }))

    offRoomListeners.push(onRealtime('dm_reads', (row) => {
      if (!isCurrentScope()) return
      const peerId = activeDm?.profiles?.id

      if (view !== 'home' || !peerId || row?.profile_id !== peerId) return

      setPeerReadAt(row.type === 'DELETE' ? null : row.last_read_at || null)

      if (isDebugEnabled('messappDebugReceipts')) {
        console.debug('[RECEIPT_DEBUG]', {
          handler: 'dm_reads_realtime',
          eventType: row.type,
          peerId,
          lastReadAt: row.last_read_at
        })
      }
    }))

    let cleanedUp = false
    let retryAttempt = 0
    const generation = ++realtimeGenerationRef.current

    const clearRealtimeRetryTimer = () => {
      if (realtimeRetryTimerRef.current) {
        clearTimeout(realtimeRetryTimerRef.current)
        realtimeRetryTimerRef.current = null
      }
    }

    const handleChannelStatus = (status) => {
      if (cleanedUp || generation !== realtimeGenerationRef.current) return
      if (status === 'SUBSCRIBED') {
        clearRealtimeRetryTimer()
        if (retryAttempt > 0) catchUpMissedMessages()
        retryAttempt = 0
        setRealtimeDown(false)
        return
      }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        setRealtimeDown(true)
        if (!shouldScheduleRealtimeRetry({ generation, currentGeneration: realtimeGenerationRef.current, hasTimer: Boolean(realtimeRetryTimerRef.current) })) return
        retryAttempt += 1
        const delay = getRealtimeRetryDelay(retryAttempt)
        realtimeRetryTimerRef.current = setTimeout(() => {
          realtimeRetryTimerRef.current = null
          if (cleanedUp || generation !== realtimeGenerationRef.current) return
          roomChannel.subscribe(handleChannelStatus)
        }, delay)
      }
    }

    roomChannel.subscribe(handleChannelStatus)
    typingChannelRef.current = roomChannel

    return () => {
      cleanedUp = true
      clearRealtimeRetryTimer()
      supabase.removeChannel(roomChannel)
      offRoomListeners.forEach(off => off())
      setRealtimeDown(false)
      if (typingTimeoutRef.current) clearTimeout(typingTimeoutRef.current)
    }
  }, [
    activeChannel?.id,
    activeDm?.dm_room_id,
    activeDm?.profiles?.id,
    view,
    session.user.id
  ])

  useEffect(() => {
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    if (!targetId || messages.length === 0) return

    const targetMessages = messages.filter(message => message?.[view === 'server' ? 'channel_id' : 'dm_room_id'] === targetId)
    markIncomingSeen(targetId, targetMessages)

    const handleVisibilityChange = () => {
      if (!shouldVisibilityCatchUp(document.visibilityState)) return
      markIncomingSeen(targetId, targetMessages)
      catchUpMissedMessages()
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange)
  }, [activeChannel?.id, activeDm?.dm_room_id, catchUpMissedMessages, markIncomingSeen, messages, view])

  const toggleReaction = useStableHandler(async (messageId, emoji, hasReacted) => {
    const reactionEmoji = normalizeReactionEmoji(emoji)
    if (!messageId || !reactionEmoji || !session?.user?.id) return
    try {
      if (hasReacted) {
        const { error } = await supabase.from('message_reactions').delete().match({ message_id: messageId, profile_id: session.user.id })
        if (error) throw error
      } else {
        const { error: deleteError } = await supabase.from('message_reactions').delete().match({ message_id: messageId, profile_id: session.user.id })
        if (deleteError) throw deleteError
        const { error: insertError } = await supabase.from('message_reactions').insert([{ message_id: messageId, profile_id: session.user.id, emoji: reactionEmoji }])
        if (insertError) throw insertError
      }
      
      setMessages(current => {
        const updated = current.map(msg => {
          if (msg.id === messageId) {
            const currentReactions = msg.message_reactions || []
            const newReactions = hasReacted 
              ? currentReactions.filter(r => r.profile_id !== session.user.id)
              : [
                  ...currentReactions.filter(r => r.profile_id !== session.user.id),
                  { profile_id: session.user.id, emoji: reactionEmoji }
                ]
            return { ...msg, message_reactions: newReactions }
          }
          return msg
        })
        const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
        if (targetId) safeCacheSave(session.user.id, targetId, updated)
        return updated
      })
      if (hasReacted) {
        audioSys.playReactionRemoved()
        triggerInteractionFeedback('reaction-removed')
      } else {
        audioSys.playReactionAdded()
        triggerInteractionFeedback('reaction-added')
      }
      return true
    } catch (_err) {
      audioSys.playActionError()
      triggerInteractionFeedback('error')
      toast.error('Failed to update reaction')
      return false
    }
  })

  const handleTyping = async () => {
    if (!typingChannelRef.current) return
    if (!typingTimeoutRef.current) typingChannelRef.current.track({ user_id: session.user.id, username: myUsername }).catch(()=>{})
    else clearTimeout(typingTimeoutRef.current)
    
    typingTimeoutRef.current = setTimeout(() => {
      typingChannelRef.current?.untrack().catch(()=>{})
      typingTimeoutRef.current = null
    }, 3000)
  }

  const prepareMessageAttachment = async ({ file, sharedKeys, targetId, gifUrl, isSpoiler = false, encryptionMetadata = null }) => {
    if (gifUrl) {
      const safeGifUrl = safeHttpUrl(gifUrl)
      if (!safeGifUrl) throw new Error('Invalid GIF URL')
      return {
        file_url: safeGifUrl,
        file_type: 'image/gif',
        file_name: 'animation.gif',
        file_size: 0,
        is_spoiler: isSpoiler
      }
    }

    validateAttachmentFile(file)
    const kind = getAttachmentKind(file)
    const shouldCompressImage = kind === 'image' && normalizeFileType(file.type) !== 'image/gif'
    const uploadFile = shouldCompressImage
      // Dynamic: the compressor is ~50 kB and only runs on an actual upload.
      ? await (await import('browser-image-compression')).default(file, { maxSizeMB: 1, maxWidthOrHeight: 1920, useWebWorker: true, initialQuality: 0.82 })
      : file
    const fileExt = file.name?.split('.').pop() || (kind === 'image' ? 'png' : 'bin')
    const encrypted = view === 'home'
    const fileName = `${crypto.randomUUID()}.${encrypted ? 'json' : fileExt}`
    const filePath = `${session.user.id}/${targetId}/${fileName}`
    let payload = uploadFile
    let fileType = file.type || 'application/octet-stream'

    if (encrypted) {
      if (!sharedKeys?.main) throw new Error('Attachment encryption key unavailable')
      const encryptedPayload = await encryptBinaryAesGcm(sharedKeys.main, await uploadFile.arrayBuffer())
      payload = new Blob([JSON.stringify({
        ...encryptedPayload,
        type: file.type || uploadFile.type,
        name: file.name,
        size: file.size,
        ...(encryptionMetadata?.spub && encryptionMetadata?.tpub
          ? { spub: encryptionMetadata.spub, tpub: encryptionMetadata.tpub }
          : {})
      })], { type: 'application/json' })
      fileType = `encrypted:${file.type || uploadFile.type || 'application/octet-stream'}`
    }

    const { error: uploadError } = await supabase.storage.from('chat-attachments').upload(filePath, payload, { contentType: payload.type || 'application/octet-stream', upsert: false })
    if (uploadError) throw uploadError

    const { data: { publicUrl } } = await supabase.storage.from('chat-attachments').getPublicUrl(filePath)
    if (kind === 'image' && !encrypted) cacheThumbnail(targetId || 'global', publicUrl)
    return {
      file_url: publicUrl,
      file_type: fileType,
      // The server can read this column. In a DM the real name travels inside the encrypted blob.
      file_name: encrypted ? kind : (file.name || `attachment.${fileExt}`).slice(0, 160),
      file_size: file.size,
      is_spoiler: isSpoiler
    }
  }

  const insertMessageAttachments = async (messageId, attachments) => {
    if (!messageId) throw new Error('Message ID missing for attachment')
    const payload = attachments.map(attachment => ({
      message_id: messageId,
      file_url: attachment.file_url,
      file_type: attachment.file_type,
      file_name: attachment.file_name,
      file_size: attachment.file_size,
      is_spoiler: Boolean(attachment.is_spoiler)
    }))
    const { data: createdAttachments, error: attachmentError } = await supabase.from('message_attachments').insert(payload).select()
    if (attachmentError) throw attachmentError
    return createdAttachments || []
  }

  const replaceLocalMessage = useCallback((targetId, localId, nextMessage) => {
    setMessages(prev => {
      const withoutLocal = prev.filter(msg => msg.id !== localId)
      const updated = withoutLocal.some(msg => msg.id === nextMessage.id)
        ? withoutLocal.map(msg => msg.id === nextMessage.id ? { ...msg, ...nextMessage } : msg)
        : [...withoutLocal, nextMessage]
      updated.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
      safeCacheSave(session.user.id, targetId, updated)
      return updated
    })
  }, [])

  // Fast-path delivery signal: broadcast is plain pub/sub over the same
  // realtime socket typing indicators already use reliably, so peers append
  // this message immediately instead of waiting on the database trigger's
  // 'messages' event, which goes through a table write first.
  const broadcastNewMessage = useCallback((messageId) => {
    if (!messageId) return
    typingChannelRef.current?.send({
      type: 'broadcast',
      event: 'new-message',
      payload: { messageId, senderId: session.user.id }
    }).catch(() => {})
  }, [session.user.id])

  const failLocalMessage = useCallback((targetId, localId, retryPayload) => {
    setMessages(prev => {
      const updated = prev.map(msg => msg.id === localId ? {
        ...msg,
        __delivery_status: 'failed',
        __retry_payload: retryPayload
      } : msg)
      safeCacheSave(session.user.id, targetId, updated)
      return updated
    })
  }, [])

  const uploadPendingFiles = async (items, caption, captionIsSpoiler = false, expiresAt = null) => {
    /* Last line of defence before insertMessageAttachments: whatever queued
       these, the same attachment must never be written to one message twice. */
    const seenFingerprints = new Set()
    const deduped = (items || []).filter(item => {
      const fingerprint = item?.fingerprint || (item?.file ? getPendingFileFingerprint(item.file) : item?.gifUrl)
      if (!fingerprint) return true
      if (seenFingerprints.has(fingerprint)) {
        debug.warn('ATTACHMENT_UPLOAD', { operation: 'duplicate-dropped', fingerprint })
        return false
      }
      seenFingerprints.add(fingerprint)
      return true
    })
    const attachmentsToSend = deduped.slice(0, MAX_PENDING_ATTACHMENTS)
    if (!attachmentsToSend.length) return false
    setIsUploading(true);
    const toastId = toast.loading(`Uploading ${attachmentsToSend.length} ${attachmentsToSend.length === 1 ? 'attachment' : 'attachments'}...`);
    let targetId = null
    let localId = null
    const localAttachmentUrls = []
    try {
      const field = view === 'server' ? 'channel_id' : 'dm_room_id';
      const origin = view === 'home' && originFilter === 'chimaera' ? 'chimaera' : 'messapp'
      targetId = asMessageId(view === 'server' ? activeChannel?.id : activeDm?.dm_room_id);
      if (!targetId) {
        toast.error('Select a channel or DM before sending attachments.', { id: toastId })
        return false
      }
      const replyToMessageId = asMessageId(replyingTo)

      localId = createLocalMessageId()
      const localAttachments = attachmentsToSend.map((item, index) => {
        const file = item.file
        const kind = item.type || getAttachmentKind(file)
        const localUrl = item.gifUrl || (kind === 'image' || kind === 'video' || kind === 'audio' ? URL.createObjectURL(file) : '')
        if (localUrl.startsWith('blob:')) localAttachmentUrls.push(localUrl)
        return {
          id: `${localId}-attachment-${index}`,
          file_url: localUrl,
          file_type: item.gifUrl ? 'image/gif' : file?.type || 'application/octet-stream',
          file_name: item.name || file?.name || 'attachment',
          file_size: item.size || file?.size || 0,
          is_spoiler: Boolean(item.isSpoiler)
        }
      })
      const localCreatedAt = new Date().toISOString()
      setMessages(prev => {
        const updated = [...prev, {
          id: localId,
          __local: true,
          __delivery_status: 'sending',
          __retry_payload: { type: 'attachments', items: attachmentsToSend, caption, captionIsSpoiler, expiresAt, origin },
          profile_id: session.user.id,
          profiles: getLocalProfile(session, myUsername),
          content: caption || '',
          is_spoiler: captionIsSpoiler,
          expires_at: expiresAt,
          created_at: localCreatedAt,
          updated_at: localCreatedAt,
          is_encrypted: view === 'home',
          origin,
          [field]: targetId,
          reply_to_message_id: replyToMessageId,
          message_reactions: [],
          message_attachments: localAttachments
        }]
        updated.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
        safeCacheSave(session.user.id, targetId, updated)
        return updated
      })
      ownSendScrollRef.current = { targetId, active: true }
      instantScrollToBottom('own-attachment-optimistic')
      triggerInteractionFeedback('message-sending')

      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', messages);
      const contentToSave = await buildEncryptedPayload(caption || '', targetId, sharedKeys, messages);
      let encryptionMetadata = null
      try {
        const parsedContent = typeof contentToSave === 'string' ? JSON.parse(contentToSave) : contentToSave
        if (parsedContent?.spub && parsedContent?.tpub) encryptionMetadata = parsedContent
      } catch (_err) {}
      const preparedAttachments = await Promise.all(attachmentsToSend.map(item => prepareMessageAttachment({
        file: item.file,
        gifUrl: item.gifUrl,
        sharedKeys,
        targetId,
        isSpoiler: Boolean(item.isSpoiler),
        encryptionMetadata
      })))

      const messagePayload = {
        profile_id: session.user.id,
        content: contentToSave,
        is_encrypted: view === 'home',
        origin,
        is_spoiler: captionIsSpoiler,
        expires_at: expiresAt,
        [field]: targetId,
        reply_to_message_id: replyToMessageId,
        attachment_kind: attachmentKind(attachmentsToSend)
      }
      const { data: createdMsg, error: insertError } = await supabase.from('messages').insert(messagePayload).select(MESSAGE_SELECT).single();
      if (insertError) {
        logMessageSendError('attachment-message-insert', insertError, messagePayload)
        throw insertError
      }
      if (!createdMsg?.id) throw new Error('Message creation did not return an ID')

      const createdAttachments = await insertMessageAttachments(createdMsg.id, preparedAttachments)
      const newMsg = {
        ...createdMsg,
        message_attachments: createdAttachments
      }

      const [decryptedMsg] = await decryptMessageList([newMsg], sharedKeys);
      replaceLocalMessage(targetId, localId, { ...decryptedMsg, __delivery_status: 'sent' })
      broadcastNewMessage(decryptedMsg.id)
      ownSendScrollRef.current = { targetId: null, active: false }
      audioSys.playMessageSent()
      triggerInteractionFeedback('message-sent')

      setReplyingTo(null);
      toast.success('Sent!', { id: toastId });
      return true
    } catch (err) {
      logMessageSendError('attachment-send', err, { targetId, attachmentCount: attachmentsToSend.length, captionLength: caption?.length || 0 })
      toast.error('Upload failed', { id: toastId });
      audioSys.playActionError()
      triggerInteractionFeedback('error')
      ownSendScrollRef.current = { targetId: null, active: false }
      if (targetId && localId) failLocalMessage(targetId, localId, { type: 'attachments', items: attachmentsToSend, caption, captionIsSpoiler, expiresAt })
      return false
    } finally {
      setIsUploading(false);
      if (localAttachmentUrls.length) setTimeout(() => localAttachmentUrls.forEach(url => URL.revokeObjectURL(url)), 30000)
    }
  };

  /* `forceSpoiler`/`forceExpirySeconds` are the composer's hold-and-drag radial:
     they apply to this send alone, without waiting for a composer state render to
     land, and without changing what the composer is set to for the next one. */
  const handleSendMessage = async (e, { forceSpoiler = false, forceExpirySeconds } = {}) => {
    if (e) e.preventDefault()
    const text = messageInputRef.current?.value.trim()
    const sendAsSpoiler = forceSpoiler || composerSpoiler
    const sendEffect = composerEffect
    const sentText = withMessageEffect(text, sendEffect)
    const expiresAt = expiresAtFrom(forceExpirySeconds === undefined ? composerExpirySeconds : forceExpirySeconds)

    if (pendingFiles.length) {
      const itemsToSend = pendingFiles
      setPendingFiles([])
      setComposerSpoiler(false)
      setComposerEffect(null)
      if (messageInputRef.current) messageInputRef.current.value = ''
      await uploadPendingFiles(itemsToSend, sentText, sendAsSpoiler, expiresAt)
      return;
    }

    if (!text) return
    setComposerSpoiler(false)
    setComposerEffect(null)
    if (messageInputRef.current) messageInputRef.current.value = ''
    
    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const origin = view === 'home' && originFilter === 'chimaera' ? 'chimaera' : 'messapp'
    const targetId = asMessageId(view === 'server' ? activeChannel?.id : activeDm?.dm_room_id)

    if (!targetId) return toast.error('Select a channel or DM before sending a message.')
    const replyToMessageId = asMessageId(replyingTo)

    if (typingTimeoutRef.current) {
      clearTimeout(typingTimeoutRef.current)
      typingTimeoutRef.current = null
      typingChannelRef.current?.untrack().catch(()=>{})
    }

    const localId = createLocalMessageId()
    const localCreatedAt = new Date().toISOString()
    setMessages(prev => {
      const updated = [...prev, {
        id: localId,
        __local: true,
        __delivery_status: 'sending',
        __retry_payload: { type: 'text', text: sentText, isSpoiler: sendAsSpoiler, expiresAt, origin },
        profile_id: session.user.id,
        profiles: getLocalProfile(session, myUsername),
        content: sentText,
        is_spoiler: sendAsSpoiler,
        expires_at: expiresAt,
        created_at: localCreatedAt,
        updated_at: localCreatedAt,
        is_encrypted: view === 'home',
        origin,
        [field]: targetId,
        reply_to_message_id: replyToMessageId,
        message_reactions: [],
        message_attachments: []
      }]
      updated.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
      safeCacheSave(session.user.id, targetId, updated)
      return updated
    })
    ownSendScrollRef.current = { targetId, active: true }
    instantScrollToBottom('own-text-optimistic')
    triggerInteractionFeedback('message-sending')

    try {
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', messages);
      const contentToSave = await buildEncryptedPayload(sentText, targetId, sharedKeys, messages);

      const { data: newMsg, error: insertError } = await supabase.from('messages')
        .insert([{ profile_id: session.user.id, content: contentToSave, is_encrypted: view === 'home', origin, is_spoiler: sendAsSpoiler, expires_at: expiresAt, [field]: targetId, reply_to_message_id: replyToMessageId }])
        .select(MESSAGE_SELECT)
        .single()

      if (insertError) {
        logMessageSendError('text-message-insert', insertError, { profile_id: session.user.id, content: contentToSave, is_encrypted: view === 'home', [field]: targetId, reply_to_message_id: replyToMessageId })
        throw insertError
      }

      const [decryptedMsg] = await decryptMessageList([newMsg], sharedKeys);
      replaceLocalMessage(targetId, localId, { ...decryptedMsg, __delivery_status: 'sent' })
      broadcastNewMessage(decryptedMsg.id)
      ownSendScrollRef.current = { targetId: null, active: false }
      audioSys.playMessageSent()
      triggerInteractionFeedback('message-sent')

      setReplyingTo(null)
    } catch (err) {
      logMessageSendError('text-send', err, { targetId, textLength: text.length, reply_to_message_id: replyToMessageId })
      toast.error('Failed to send message.')
      audioSys.playActionError()
      triggerInteractionFeedback('error')
      ownSendScrollRef.current = { targetId: null, active: false }
      failLocalMessage(targetId, localId, { type: 'text', text: sentText, isSpoiler: sendAsSpoiler, expiresAt })
      setComposerSpoiler(sendAsSpoiler)
      setComposerEffect(sendEffect)
      if (messageInputRef.current) {
        messageInputRef.current.value = text
        // Restored text is put back behind React: size the field to it too.
        resizeComposer(messageInputRef.current)
      }
    }
  }

  const handleSendGif = async (gifUrl) => {
    setShowGifPicker(false)
    const safeGifUrl = safeHttpUrl(gifUrl)
    if (!safeGifUrl) return toast.error('That GIF URL is invalid.')
    try {
      const response = await fetch(safeGifUrl)
      if (!response.ok) throw new Error('GIF download failed')
      const blob = await response.blob()
      const type = normalizeFileType(blob.type || 'image/gif')
      if (!type.startsWith('image/')) throw new Error('The selected URL is not an image')
      const file = new File([blob], `gif-${Date.now()}.gif`, { type, lastModified: Date.now() })
      if (queuePendingAttachments([file])) return true
    } catch (_error) {
      // Some GIF hosts disallow cross-origin downloads. The validated remote URL
      // remains sendable, but DMs use encrypted uploads whenever fetching works.
    }
    setPendingFiles(previous => {
      if (previous.length >= MAX_PENDING_ATTACHMENTS) {
        toast.error(`You can send up to ${MAX_PENDING_ATTACHMENTS} attachments at once.`)
        return previous
      }
      // Carry a fingerprint like every other queued item so the same GIF picked
      // twice collides instead of stacking up.
      const fingerprint = `gif:${safeGifUrl}`
      if (previous.some(item => item.fingerprint === fingerprint)) return previous
      return [...previous, {
        id: crypto.randomUUID(),
        gifUrl: safeGifUrl,
        fingerprint,
        type: 'image',
        name: 'animation.gif',
        size: 0
      }]
    })
    return true
  }

  const retryFailedMessage = useStableHandler(async (message) => {
    const retryPayload = message?.__retry_payload
    if (!retryPayload) return

    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const origin = retryPayload.origin || (view === 'home' && originFilter === 'chimaera' ? 'chimaera' : 'messapp')
    const targetId = asMessageId(view === 'server' ? activeChannel?.id : activeDm?.dm_room_id)
    if (!targetId) return
    const replyToMessageId = asMessageId(message?.reply_to_message_id)

    setMessages(prev => {
      const updated = prev.filter(msg => msg.id !== message.id)
      safeCacheSave(session.user.id, targetId, updated)
      return updated
    })

    if (retryPayload.type === 'attachments' && retryPayload.items?.length) {
      await uploadPendingFiles(retryPayload.items, retryPayload.caption || '', Boolean(retryPayload.captionIsSpoiler), retryPayload.expiresAt || null)
      return
    }

    if (retryPayload.type !== 'text' || !retryPayload.text) return

    const text = retryPayload.text
    const sendAsSpoiler = Boolean(retryPayload.isSpoiler)
    // Keep the original stamp: the lifetime runs from when it was composed.
    const expiresAt = retryPayload.expiresAt || null
    const localId = createLocalMessageId()
    const localCreatedAt = new Date().toISOString()
    setMessages(prev => {
      const updated = [...prev, {
        id: localId,
        __local: true,
        __delivery_status: 'sending',
        __retry_payload: { type: 'text', text, isSpoiler: sendAsSpoiler, expiresAt, origin },
        profile_id: session.user.id,
        profiles: getLocalProfile(session, myUsername),
        content: text,
        is_spoiler: sendAsSpoiler,
        expires_at: expiresAt,
        created_at: localCreatedAt,
        updated_at: localCreatedAt,
        is_encrypted: view === 'home',
        origin,
        [field]: targetId,
        reply_to_message_id: replyToMessageId,
        message_reactions: [],
        message_attachments: []
      }]
      updated.sort((a, b) => new Date(a.created_at) - new Date(b.created_at))
      safeCacheSave(session.user.id, targetId, updated)
      return updated
    })
    ownSendScrollRef.current = { targetId, active: true }
    instantScrollToBottom('own-retry-optimistic')
    triggerInteractionFeedback('message-sending')

    try {
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', messages)
      const contentToSave = await buildEncryptedPayload(text, targetId, sharedKeys, messages)
      const { data: newMsg, error: insertError } = await supabase.from('messages')
        .insert([{ profile_id: session.user.id, content: contentToSave, is_encrypted: view === 'home', origin, is_spoiler: sendAsSpoiler, expires_at: expiresAt, [field]: targetId, reply_to_message_id: replyToMessageId }])
        .select(MESSAGE_SELECT)
        .single()

      if (insertError) {
        logMessageSendError('retry-message-insert', insertError, { profile_id: session.user.id, content: contentToSave, is_encrypted: view === 'home', [field]: targetId, reply_to_message_id: replyToMessageId })
        throw insertError
      }
      const [decryptedMsg] = await decryptMessageList([newMsg], sharedKeys)
      replaceLocalMessage(targetId, localId, { ...decryptedMsg, __delivery_status: 'sent' })
      broadcastNewMessage(decryptedMsg.id)
      ownSendScrollRef.current = { targetId: null, active: false }
      audioSys.playMessageSent()
      triggerInteractionFeedback('message-sent')
    } catch (err) {
      logMessageSendError('retry-send', err, { targetId, textLength: text.length, reply_to_message_id: replyToMessageId })
      toast.error('Failed to resend message.')
      audioSys.playActionError()
      triggerInteractionFeedback('error')
      ownSendScrollRef.current = { targetId: null, active: false }
      failLocalMessage(targetId, localId, { type: 'text', text, isSpoiler: sendAsSpoiler, expiresAt })
    }
  })

  // Messages typed without a working connection are persisted as failed and
  // resent automatically: once when the room's cached history first arrives, and
  // again on every browser online transition. Both triggers are one-shot rather
  // than reactive because retryFailedMessage re-keys the message on each attempt,
  // so a retry loop could never dedupe itself by id.
  const flushOutboxRef = useRef(() => {})
  const flushedTargetRef = useRef(null)
  const outboxTargetId = asMessageId(view === 'server' ? activeChannel?.id : activeDm?.dm_room_id)
  flushOutboxRef.current = () => {
    if (!navigator.onLine) return
    messages
      .filter(message => message.__delivery_status === 'failed' && message.__retry_payload?.type === 'text')
      .forEach(message => { retryFailedMessage(message) })
  }

  useEffect(() => {
    if (!outboxTargetId || !messages.length || flushedTargetRef.current === outboxTargetId) return
    flushedTargetRef.current = outboxTargetId
    flushOutboxRef.current()
  }, [messages, outboxTargetId])

  useEffect(() => {
    const onOnline = () => flushOutboxRef.current()
    window.addEventListener('online', onOnline)
    return () => window.removeEventListener('online', onOnline)
  }, [])

  /* Disappearing messages have to leave an open conversation without a refetch.
     A plain interval is enough: the sweep walks only the loaded page and hands
     back the same array when nothing expired, so a quiet chat never re-renders. */
  useEffect(() => {
    if (!outboxTargetId) return undefined
    const timer = setInterval(() => {
      setMessages(current => {
        const kept = dropExpired(current)
        if (kept === current) return current
        safeCacheSave(session.user.id, outboxTargetId, kept)
        return kept
      })
    }, EXPIRY_SWEEP_MS)
    return () => clearInterval(timer)
  }, [outboxTargetId, session.user.id])

  /* Reset the input that actually fired: handleFileUpload is shared by the
     gallery picker and both capture="environment" camera inputs, so clearing a
     single ref left the camera inputs holding their last capture. */
  const handleGenericFileUpload = async (e) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (!files.length) return
    queuePendingAttachments(files)
  }

  const handleFileUpload = async (e) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (!files.length) return
    queuePendingAttachments(files)
  }

  const handleUpdateMessage = useCallback(async (e, id, options = {}) => {
    e?.preventDefault()
    const nextContent = editContent.trim()
    if (!options.allowEmpty && !nextContent) return
    try {
      const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id;
      const sharedKeys = await getSharedKeysForTarget(targetId, view === 'home', messages);
      const contentToSave = await buildEncryptedPayload(nextContent, targetId, sharedKeys, messages);
      
      const { error } = await supabase.from('messages').update({ content: contentToSave, is_encrypted: view === 'home', is_edited: true, updated_at: new Date().toISOString() }).eq('id', id)
      if (error) throw error
      const updatedAt = new Date().toISOString()
      setMessages(current => {
        const updated = current.map(msg => msg.id === id ? {
          ...msg,
          content: nextContent,
          is_encrypted: view === 'home',
          is_edited: true,
          updated_at: updatedAt
        } : msg)
        if (targetId) safeCacheSave(session.user.id, targetId, updated)
        return updated
      })
      setEditingMessageId(null)
      toast.success("Message updated")
      setEditingMessageId(null)
      setEditContent('')
      if (messageInputRef.current) {
        messageInputRef.current.value = ''
      }
    } catch (_err) { toast.error("Failed to update message") }
  }, [editContent, activeChannel, activeDm, view, getSharedKeysForTarget, messages, buildEncryptedPayload])

  const handleToggleMessageSpoiler = useCallback(async (message) => {
    const nextSpoiler = !message?.is_spoiler
    try {
      const { error } = await supabase.from('messages').update({ is_spoiler: nextSpoiler }).eq('id', message.id)
      if (error) throw error
      setMessages(current => current.map(item => item.id === message.id ? { ...item, is_spoiler: nextSpoiler } : item))
      toast.success(nextSpoiler ? 'Message marked as spoiler' : 'Message spoiler removed')
    } catch (_err) {
      toast.error('Failed to update spoiler')
    }
  }, [])

  const handleToggleAttachmentSpoiler = useCallback(async (messageId, attachment) => {
    const nextSpoiler = !attachment?.is_spoiler
    try {
      const { error } = await supabase.from('message_attachments').update({ is_spoiler: nextSpoiler }).eq('id', attachment.id)
      if (error) throw error
      setMessages(current => current.map(message => message.id === messageId ? {
        ...message,
        message_attachments: (message.message_attachments || []).map(item => item.id === attachment.id
          ? { ...item, is_spoiler: nextSpoiler }
          : item
        )
      } : message))
      toast.success(nextSpoiler ? 'Image marked as spoiler' : 'Image spoiler removed')
    } catch (_err) {
      toast.error('Failed to update image spoiler')
    }
  }, [])

  const executeInlineDelete = useCallback(async (message, mode) => {
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    const failDelete = () => {
      audioSys.playActionError()
      triggerInteractionFeedback('error')
      toast.error(mode === 'moderate' ? 'Message not removed. Try again.' : 'Message not unsent. Check your connection and try again.')
    }
    const hardDelete = async () => {
      const deletion = mode === 'moderate'
        ? await supabase.rpc('moderate_server_message', { target_message_id: message.id, moderation_reason: null })
        : await supabase.from('messages').delete().eq('id', message.id).select('id')
      const { data: deletedRows, error: deleteError } = deletion
      if (deleteError) throw deleteError
      if (mode === 'everyone' && !deletedRows?.some(row => row.id === message.id)) {
        throw new Error('Message delete was not authorized')
      }
      if (!targetId) throw new Error('Conversation is no longer active')
      removeSessionHydratedMessage(session.user.id, view, targetId, message.id)
      // The reader may have moved on during the undo window; only touch the
      // live list (and its cache) if it is still this conversation.
      if (activeTargetIdRef.current === targetId) {
        setMessages(current => {
          const updated = removeMessageById(current, message.id)
          safeCacheSave(session.user.id, targetId, updated)
          return updated
        })
      }
    }
    const unhide = () => setPendingUnsendIds(prev => prev.filter(id => id !== message.id))
    try {
      if (mode === 'everyone') {
        // shortcut: closing the app inside the undo window cancels the unsend;
        // flush on pagehide if that turns out to matter.
        setPendingUnsendIds(prev => [...prev, message.id])
        audioSys.playMessageDeleted()
        triggerInteractionFeedback('message-deleted')
        const timer = setTimeout(() => {
          hardDelete().catch(failDelete).finally(unhide)
        }, UNSEND_UNDO_MS)
        toast(t => createElement('span', { className: 'flex items-center gap-3' },
          'Message unsent',
          createElement('button', {
            type: 'button',
            className: 'font-bold text-[var(--accent-bright)]',
            onClick: () => { clearTimeout(timer); unhide(); toast.dismiss(t.id) }
          }, 'Undo')
        ), { duration: UNSEND_UNDO_MS })
      } else if (mode === 'moderate') {
        await hardDelete()
        audioSys.playMessageDeleted()
        triggerInteractionFeedback('message-deleted')
        toast.success('Message removed')
      } else {
        setLocalDeletedMessages(prev => [...prev, message.id])
        audioSys.playMessageDeleted()
        triggerInteractionFeedback('message-deleted')
        toast.success("Message hidden for you")
      }
    } catch (_err) {
      failDelete()
    }
    finally { setInlineDeleteMessageId(null); setInlineDeleteStep('options') }
  }, [activeChannel?.id, activeDm?.dm_room_id, session.user.id, view])

  const validMessages = useMemo(() => {
    const field = view === 'server' ? 'channel_id' : 'dm_room_id'
    const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
    if (!targetId) return []
    return Array.from(new Map(messages
      .filter(message => message && message.id != null && message[field] === targetId)
      .map(message => [message.id, message]))
      .values())
  }, [activeChannel?.id, activeDm?.dm_room_id, messages, view])
  const pinnedMessages = useMemo(() => validMessages.filter(m => m.is_pinned && !m.is_deleted), [validMessages])

  const togglePinnedMessage = useCallback(async (message) => {
    if (!message?.id) return
    const nextPinned = !message.is_pinned
    try {
      const { error } = await supabase.from('messages').update({ is_pinned: nextPinned }).eq('id', message.id)
      if (error) throw error
      setMessages(current => {
        const updated = current.map(msg => msg.id === message.id ? { ...msg, is_pinned: nextPinned } : msg)
        const targetId = view === 'server' ? activeChannel?.id : activeDm?.dm_room_id
        if (targetId) safeCacheSave(session.user.id, targetId, updated)
        return updated
      })
      toast.success(nextPinned ? 'Message pinned' : 'Message unpinned')
    } catch (_err) {
      toast.error('Failed to update pinned message')
    }
  }, [activeChannel?.id, activeDm?.dm_room_id, view])
  
  /* ponytail: the origin filter hides rows after they load rather than in the
     query, so Chimaera-only shows just the Chimaera messages inside the loaded
     window; "Load older" still pages through everything. Move it into the
     queries if Chimaera traffic grows enough to hide behind MESSAPP history. */
  const [originFilter, setOriginFilterState] = useState(readOriginFilter)
  const setOriginFilter = useCallback((next) => {
    setOriginFilterState(next)
    writeOriginFilter(next)
  }, [])

  const visibleMessages = useMemo(() => validMessages.filter(m => {
    if (localDeletedMessages.includes(m.id)) return false;
    if (pendingUnsendIds.includes(m.id)) return false;
    if (view === 'home' && !matchesOrigin(m, originFilter)) return false;
    // ponytail: thread replies are fetched with the channel and hidden here, so
    // a page heavy with thread traffic shows fewer channel messages. Filter in
    // the query once every deployment has the thread_root_id column.
    if (m.thread_root_id) return false;
    const contentString = typeof m.content === 'object' && m.content !== null ? JSON.stringify(m.content) : String(m.content);
    if (contentString.includes('Encrypted Message')) return false;
    if (contentString.includes('"ciphertext"')) return false;
    if (contentString.includes('{"iv":')) return false;
    return true;
  }), [localDeletedMessages, pendingUnsendIds, validMessages, originFilter, view]);

  /* Search spans every conversation, so it splits by what the database can
     actually read. Server-channel bodies are plaintext and are matched in
     Postgres. DM bodies are AES-GCM ciphertext in the same column, so no index
     can reach them — each room's recent history is fetched and decrypted here
     instead. Coverage is therefore asymmetric: full history for channels,
     SEARCH_ROOM_MESSAGE_LIMIT of it per DM. */
  const searchAllConversations = useCallback(async (rawQuery, { signal } = {}) => {
    const query = String(rawQuery || '').trim()
    if (query.length < SEARCH_MIN_QUERY_LENGTH) return []
    const lowered = query.toLowerCase()
    const isAborted = () => Boolean(signal?.aborted)

    const channelResults = await (async () => {
      /* RLS is the real boundary, but this is the first query that sweeps the
         whole messages table, so it names the caller's servers explicitly
         rather than trusting the remote policy set to match the migrations. */
      const { data: memberships, error: membershipError } = await supabase
        .from('server_members')
        .select('server_id')
        .eq('profile_id', session.user.id)
      if (membershipError) {
        debug.warn('MESSAGE_SEARCH', { operation: 'server-memberships', error: membershipError })
        return []
      }
      const serverIds = (memberships || []).map(row => row.server_id).filter(Boolean)
      if (serverIds.length === 0) return []
      const { data, error } = await supabase
        .from('messages')
        .select(`${MESSAGE_SELECT_BASE}, channels!inner(id, name, categories!inner(id, server_id, servers(id, name)))`)
        .in('channels.categories.server_id', serverIds)
        .eq('is_encrypted', false)
        .eq('is_deleted', false)
        .ilike('content', `%${escapeIlikePattern(query)}%`)
        .order('created_at', { ascending: false })
        .limit(SEARCH_RESULT_LIMIT)
      if (error) {
        debug.warn('MESSAGE_SEARCH', { operation: 'channel-search', error })
        return []
      }
      return (data || []).map(message => ({ ...message, __search: describeChannelResult(message) }))
    })()

    if (isAborted()) return []

    const searchableDms = (dms || []).filter(dm => dm?.dm_room_id)
    const dmResults = await mapWithConcurrency(searchableDms, SEARCH_ROOM_CONCURRENCY, async dm => {
      if (isAborted()) return []
      const { data, error } = await supabase
        .from('messages')
        .select(MESSAGE_SELECT_BASE)
        .eq('dm_room_id', dm.dm_room_id)
        .eq('is_deleted', false)
        .order('created_at', { ascending: false })
        .limit(SEARCH_ROOM_MESSAGE_LIMIT)
      if (error) {
        debug.warn('MESSAGE_SEARCH', { operation: 'dm-search', error })
        return []
      }
      if (!data?.length || isAborted()) return []
      const sharedKeys = await getSharedKeysForTarget(dm.dm_room_id, true, data)
      if (isAborted()) return []
      // hydrateAttachments: false — a search must not pay a signed-URL round
      // trip and a media download per hit.
      const decrypted = await decryptMessageList(data, sharedKeys, { hydrateAttachments: false })
      return decrypted
        .filter(message => matchesSearchQuery(message, lowered))
        .map(message => ({ ...message, __search: describeDmResult(message, dm) }))
    })

    if (isAborted()) return []
    return rankSearchResults([...channelResults, ...dmResults.flat()])
  }, [decryptMessageList, dms, getSharedKeysForTarget, session.user.id])

  return {
    visibleMessages, validMessages, pinnedMessages,
    originFilter, setOriginFilter,
    isLoadingMore, hasMoreMessages, messagesLoading, initialMessagesLoaded,
    replyingTo, setReplyingTo,
    inlineDeleteMessageId, setInlineDeleteMessageId,
    inlineDeleteStep, setInlineDeleteStep,
    editingMessageId, setEditingMessageId,
    editContent, setEditContent,
    highlightedMessageId, setHighlightedMessageId,
    typingUsers,
    connectionLost: browserOffline || realtimeDown,
    isUploading, selectedImage, setSelectedImage,
    showGifPicker, setShowGifPicker,
    pendingFiles, setPendingFiles, removePendingFile, togglePendingFileSpoiler, queuePendingAttachmentFromFile, maxPendingAttachments: MAX_PENDING_ATTACHMENTS, handlePaste, handleBeforeInput,
    composerSpoiler, setComposerSpoiler,
    composerEffect, setComposerEffect,
    composerExpirySeconds, setComposerExpirySeconds,
    keyboardImageFallbackMessage,
    showLatestMessagesButton, scrollToLatestMessages,
    fileInputRef, genericFileInputRef, messageInputRef, messagesEndRef, scrollContainerRef,
    handleSendMessage, handleSendGif, handleFileUpload, handleGenericFileUpload, handleUpdateMessage,
    handleToggleMessageSpoiler, handleToggleAttachmentSpoiler,
    executeInlineDelete, toggleReaction, togglePinnedMessage, handleTyping, handleScroll, scrollToMessage, retryFailedMessage, peerReadAt, unreadAnchor, clearUnreadAnchor: () => setUnreadAnchor(null),
    searchAllConversations
  }
}
