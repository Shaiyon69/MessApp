const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SAFE_ERROR_CODE = /^[A-Z0-9_]{1,80}$/
const textEncoder = new TextEncoder()

const PUSH_WEBHOOK_TABLES = new Set(['messages', 'friendships', 'call_rings'])

export const parsePushWebhook = payload => {
  if (!payload || payload.type !== 'INSERT' || payload.schema !== 'public' || !PUSH_WEBHOOK_TABLES.has(payload.table)) {
    throw new Error('Unsupported webhook event')
  }
  const recordId = payload.record?.id
  if (!UUID_PATTERN.test(recordId || '')) throw new Error('Invalid record identifier')
  // Only the table and identifier cross the webhook trust boundary. Routing and
  // sender identity are reloaded from Postgres by the service-role function.
  return { table: payload.table, recordId }
}

export const verifyWebhookSecret = (headers, expectedSecret) => {
  if (!expectedSecret) return false
  const authorization = headers.get('authorization') || ''
  const bearerSecret = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
  const suppliedSecret = headers.get('x-messapp-webhook-secret') || bearerSecret
  const actual = textEncoder.encode(suppliedSecret)
  const expected = textEncoder.encode(expectedSecret)
  const length = Math.max(actual.length, expected.length)
  let difference = actual.length ^ expected.length
  for (let index = 0; index < length; index += 1) {
    difference |= (actual[index] || 0) ^ (expected[index] || 0)
  }
  return difference === 0
}

export const excludeSenderAndDedupe = (profileIds, senderId) => (
  [...new Set((profileIds || []).filter(profileId => UUID_PATTERN.test(profileId || '') && profileId !== senderId))]
)

// Same squashed form as src/lib/mentions.js: `@JaneDoe` mentions "Jane Doe".
const MENTION_IN_TEXT = /(^|\s)@([\p{L}\p{N}_.-]{1,32})/gu
export const normalizeMention = name => String(name ?? '').trim().toLowerCase().replace(/\s+/g, '')

export const extractMentions = content => new Set(
  // "@Jane." ends a sentence, unless the name itself has the dot.
  [...String(content ?? '').matchAll(MENTION_IN_TEXT)]
    .flatMap(match => [match[2], match[2].replace(/[._-]+$/, '')])
    .map(normalizeMention)
    .filter(Boolean)
)

// Server notification levels: 'all' (default, no row), 'mentions', 'none'.
// Returns who to push and which of them were mentioned. A thread's messages are only
// for the people who wrote in it (`threadProfileIds`, null outside a thread) and the mentioned.
export const applyNotificationLevels = ({ recipientIds, levelRows, members, content, threadProfileIds = null }) => {
  const levels = new Map((levelRows || []).map(row => [row.profile_id, row.level]))
  const names = extractMentions(content)
  const mentioned = new Set(
    names.size === 0 ? [] : (members || [])
      .filter(member => names.has(normalizeMention(member?.profiles?.username)))
      .map(member => member.profile_id)
  )
  const pushed = (recipientIds || []).filter(profileId => {
    const level = levels.get(profileId) || 'all'
    if (level === 'none') return false
    if (mentioned.has(profileId)) return true
    return level === 'all' && (!threadProfileIds || threadProfileIds.includes(profileId))
  })
  return { recipientIds: pushed, mentionedIds: pushed.filter(profileId => mentioned.has(profileId)) }
}

// A device that reported this conversation on screen is already showing the
// message. The report is only trusted while it is fresh, so an app that died
// with a chat open falls back to notifying instead of going silent forever.
export const ACTIVE_CONVERSATION_TTL_MS = 90_000

export const excludeDevicesViewingConversation = (devices, conversationId, nowMs = Date.now()) => {
  if (!conversationId) return devices || []
  return (devices || []).filter(device => {
    if (device?.active_conversation_id !== conversationId) return true
    const reportedAt = Date.parse(device?.active_conversation_at || '')
    return !Number.isFinite(reportedAt) || nowMs - reportedAt >= ACTIVE_CONVERSATION_TTL_MS
  })
}

export const dedupeDevicesByToken = devices => {
  const seen = new Set()
  return (devices || []).filter(device => {
    if (!device?.push_token || seen.has(device.push_token)) return false
    seen.add(device.push_token)
    return true
  })
}

// Chimaera's Android app prefixes its installation ID (Chimaera, messapp/push.ts).
export const isChimaeraDevice = device => String(device?.installation_id || '').startsWith('chimaera-')

// With encrypted chat set up, the rest of that ID is the phone's chat device.
export const chatDeviceId = device => {
  const id = isChimaeraDevice(device) ? device.installation_id.slice('chimaera-'.length) : ''
  return device?.platform === 'android' && UUID_PATTERN.test(id) ? id : null
}

// Messapp cannot read Chimaera's new-format messages.
export const keepDevicesThatCanOpen = (devices, { chimaeraOnly }) => (devices || []).filter(device => (
  isChimaeraDevice(device) || !chimaeraOnly
))

// Unread counts are computed from one bounded scan of the conversation's recent
// messages rather than a count query per recipient, so a busy channel costs the
// same single query whether it has two members or two hundred. Anything past the
// scan is reported as "N+".
export const UNREAD_SCAN_LIMIT = 50

export const countUnreadByRecipient = ({ recipientIds, messages, reads }) => {
  const readAt = new Map((reads || []).map(read => [read.profile_id, Date.parse(read.last_read_at || '')]))
  const counts = {}
  for (const recipientId of recipientIds || []) {
    const cutoff = readAt.get(recipientId)
    counts[recipientId] = (messages || []).filter(message => {
      if (message?.profile_id === recipientId) return false
      if (!Number.isFinite(cutoff)) return true
      return Date.parse(message?.created_at || '') > cutoff
    }).length
  }
  return counts
}

export const describeUnread = (count, singular) => {
  if (!count || count <= 1) return singular
  return count >= UNREAD_SCAN_LIMIT ? `${UNREAD_SCAN_LIMIT}+ new messages` : `${count} new messages`
}

export const normalizePrivateKey = value => (value || '').replace(/\\n/g, '\n').trim()

const safeLabel = (value, fallback) => {
  const normalized = Array.from(String(value || ''))
    .filter(character => character.codePointAt(0) >= 32 && character.codePointAt(0) !== 127)
    .join('')
    .trim()
    .slice(0, 80)
  return normalized || fallback
}

const stableHash = value => {
  let hash = 2166136261
  for (const character of value) {
    hash ^= character.charCodeAt(0)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

export const buildEventKey = ({ messageId, profileId, installationId }) => (
  `${messageId}:${profileId}:${installationId}`
)

// Single source of the user-visible strings and routing data for every push type.
// Both the FCM and APNs builders render this same description.
const describeNotification = ({
  type,
  messageId,
  requestId,
  senderId,
  senderUsername,
  dmRoomId,
  isGroup,
  channelId,
  channelName,
  serverId,
  serverName,
  unreadCount,
  mentioned
}) => {
  if (type === 'friend_request') {
    return {
      title: 'Friend request',
      body: `${safeLabel(senderUsername, 'Someone')} sent you a friend request`,
      data: {
        type: 'friend_request',
        request_id: String(requestId),
        sender_id: String(senderId)
      },
      collapseKey: `fr-${stableHash(String(senderId))}`
    }
  }
  if (type === 'dm_message') {
    return {
      title: safeLabel(senderUsername, 'New message'),
      body: describeUnread(unreadCount, isGroup ? 'Sent a message in a group' : 'Sent you a message'),
      data: {
        type: 'dm_message',
        message_id: String(messageId),
        dm_room_id: String(dmRoomId),
        sender_id: String(senderId),
        ...(isGroup ? { is_group: 'true' } : {})
      },
      collapseKey: `dm-${stableHash(String(dmRoomId))}`
    }
  }
  return {
    title: `${safeLabel(serverName, 'Server')} #${safeLabel(channelName, 'channel')}`.slice(0, 120),
    body: mentioned
      ? `${safeLabel(senderUsername, 'Someone')} mentioned you`
      : describeUnread(unreadCount, `${safeLabel(senderUsername, 'Someone')} sent a message`),
    data: {
      type: 'channel_message',
      message_id: String(messageId),
      channel_id: String(channelId),
      server_id: String(serverId),
      sender_id: String(senderId)
    },
    collapseKey: `ch-${stableHash(String(channelId))}`
  }
}

export const buildNotificationPayload = ({ platform, pushToken, ...context }) => {
  const { title, body, data, collapseKey } = describeNotification(context)

  const message = {
    token: pushToken,
    notification: { title, body },
    data
  }
  if (platform === 'android') {
    // collapse_key only merges messages still queued at FCM. The tag is what
    // makes a second message from the same room replace the notification
    // already on screen instead of stacking another one behind it — the same
    // job `apns-collapse-id` does on iOS and the notification tag does on web.
    message.android = {
      priority: 'high',
      collapse_key: collapseKey,
      notification: {
        channel_id: 'messages',
        sound: 'default',
        tag: collapseKey,
        ...(context.unreadCount > 1 ? { notification_count: context.unreadCount } : {})
      }
    }
  } else if (platform === 'web') {
    message.webpush = { headers: { Urgency: 'high', Topic: collapseKey } }
  }
  return { message }
}

// FCM allows 4096 bytes of data, keys included.
const MAX_DATA_BYTES = 4000
const dataBytes = data => Object.entries(data)
  .reduce((total, [key, value]) => total + textEncoder.encode(key).length + textEncoder.encode(value).length, 0)

const withoutEmpty = data => Object.fromEntries(Object.entries(data).filter(([, value]) => value))

// What a chat is called and looks like to one recipient, as Chimaera's app shows it
// (messapp/profile-merge.ts, groups-core.ts). A Messapp picture never stands in for a
// missing Chimaera one, and only pictures from our own storage go out: any other
// address would learn when the phone loads it.
export const chatLook = ({ senderId, recipientId, isGroup, room, members, storageUrl }) => {
  const shownName = member => member?.display_name || member?.username || ''
  const ownPicture = url => (storageUrl && String(url || '').startsWith(`${storageUrl}/storage/`) ? url : '')
  const sender = (members || []).find(member => member.id === senderId)
  return {
    senderName: safeLabel(shownName(sender), 'New message'),
    senderPicture: ownPicture(sender?.avatar_url),
    groupName: isGroup
      ? safeLabel(room?.name || (members || []).filter(member => member.id !== recipientId).map(shownName).filter(Boolean).join(', '), 'Group')
      : '',
    groupPicture: isGroup ? ownPicture(room?.photo_url) : ''
  }
}

// A channel message for Chimaera, shown like a group's: who wrote, in which server and channel.
export const buildChannelDataPayload = ({ look, ...context }) => buildChatDataPayload({
  ...context,
  look: { ...look, groupName: describeNotification(context).title }
})

// Data only: the phone opens the still encrypted message with its own keys and builds the
// notification itself. Without the encrypted part it still says who wrote and where.
export const buildChatDataPayload = ({ pushToken, recipientId, look, senderDevice, envelope, deviceList, groupMessage, ...context }) => {
  const { data } = describeNotification(context)
  const base = {
    ...data,
    recipient_id: String(recipientId),
    ...withoutEmpty({
      mentioned: context.mentioned ? 'true' : '',
      attachment_kind: context.attachmentKind,
      sender_name: look.senderName,
      sender_picture: look.senderPicture,
      group_name: look.groupName,
      group_picture: look.groupPicture
    })
  }
  const group = groupMessage
    ? { sender_device: senderDevice, session: groupMessage.session, ciphertext: groupMessage.body }
    : null
  const mail = envelope && deviceList
    ? {
      sender_device: senderDevice,
      devices: JSON.stringify(deviceList),
      mail: JSON.stringify({ message_id: envelope.message_id, kind: envelope.kind, session: envelope.session, body: envelope.body })
    }
    : null
  // A group message usually opens without the mail, because the phone has its key already.
  const options = context.isGroup
    ? [group && mail && { ...base, ...group, ...mail }, group && { ...base, ...group }]
    : [mail && { ...base, ...mail }]
  const fitting = options.find(option => option && dataBytes(option) <= MAX_DATA_BYTES)
  return {
    message: {
      token: pushToken,
      data: fitting || base,
      // No collapse key: each message is its own line in the notification.
      android: { priority: 'high' }
    }
  }
}

// Longer than this and the caller has given up (RING_MS in Chimaera's call-session.ts).
export const CALL_RING_SECONDS = 30

const CALL_PUSH_TYPES = { ringing: 'call', missed: 'missed_call', ended: 'call_ended' }

// A call that rings, or stopped to. Data only: the phone rings by itself.
export const buildCallDataPayload = ({ pushToken, recipientId, look, callId, state, isVideo, senderId, dmRoomId, isGroup }) => ({
  message: {
    token: pushToken,
    data: {
      type: CALL_PUSH_TYPES[state],
      call_id: String(callId),
      dm_room_id: String(dmRoomId),
      sender_id: String(senderId),
      recipient_id: String(recipientId),
      ...withoutEmpty({
        video: isVideo ? 'true' : '',
        is_group: isGroup ? 'true' : '',
        sender_name: look.senderName,
        sender_picture: look.senderPicture,
        group_name: look.groupName,
        group_picture: look.groupPicture
      })
    },
    // A phone that was off must not ring for a call that is over, but may hear it missed one.
    android: { priority: 'high', ...(state === 'missed' ? {} : { ttl: `${CALL_RING_SECONDS}s` }) }
  }
})

export const buildApnsPayload = context => {
  const { title, body, data, collapseKey } = describeNotification(context)
  return {
    payload: {
      aps: {
        alert: { title, body },
        sound: 'default',
        'thread-id': collapseKey
      },
      ...data
    },
    collapseId: collapseKey
  }
}

const extractFcmCode = payload => {
  const detailCode = payload?.error?.details?.find(detail => typeof detail?.errorCode === 'string')?.errorCode
  const rawCode = detailCode || payload?.error?.status || 'FCM_ERROR'
  const normalized = String(rawCode).toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 80)
  return SAFE_ERROR_CODE.test(normalized) ? normalized : 'FCM_ERROR'
}

export const classifyFcmError = (httpStatus, payload) => {
  const code = extractFcmCode(payload)
  if (code === 'UNREGISTERED') return { code, invalidToken: true, temporary: false }
  const temporary = [408, 429, 500, 502, 503, 504].includes(httpStatus)
    || ['INTERNAL', 'UNAVAILABLE', 'RESOURCE_EXHAUSTED'].includes(code)
  return { code, invalidToken: false, temporary }
}

export const classifyApnsError = (httpStatus, payload) => {
  const code = String(payload?.reason || 'APNS_ERROR')
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, '_')
    .slice(0, 80)
  const invalidToken = ['BADDEVICETOKEN', 'UNREGISTERED', 'DEVICETOKENNOTFORTOPIC']
    .includes(String(payload?.reason || '').toUpperCase())
  const temporary = httpStatus === 429 || httpStatus >= 500
  return {
    code: SAFE_ERROR_CODE.test(code) ? code : 'APNS_ERROR',
    invalidToken,
    temporary
  }
}
