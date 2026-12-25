import { createClient } from 'npm:@supabase/supabase-js@2.108.2'
import {
  buildApnsPayload,
  buildCallDataPayload,
  buildChannelDataPayload,
  buildChatDataPayload,
  buildEventKey,
  buildNotificationPayload,
  CALL_RING_SECONDS,
  classifyApnsError,
  classifyFcmError,
  countUnreadByRecipient,
  dedupeDevicesByToken,
  excludeDevicesViewingConversation,
  excludeSenderAndDedupe,
  applyNotificationLevels,
  chatDeviceId,
  chatLook,
  extractMentions,
  isChimaeraDevice,
  keepDevicesThatCanOpen,
  normalizePrivateKey,
  UNREAD_SCAN_LIMIT,
  parsePushWebhook,
  verifyWebhookSecret
} from './helpers.js'

type DeliverySummary = {
  recipients: number
  devices: number
  sent: number
  skipped: number
  failed: number
  disabled: number
}

type DeviceRow = {
  profile_id: string
  installation_id: string
  platform: 'android' | 'ios' | 'web'
  push_token: string
  active_conversation_id: string | null
  active_conversation_at: string | null
}

const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=utf-8' }
})

// Logs are intentionally restricted to IDs, counts, and bounded provider codes.
// Tokens, webhook bodies, message content, credentials, and URLs never enter logs.
const logEvent = (label: string, metadata: Record<string, unknown>) => console.log(`[${label}]`, metadata)

const requiredEnv = (name: string) => {
  const value = Deno.env.get(name)?.trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

const base64Url = (input: Uint8Array | string) => {
  const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

const importServiceAccountKey = async (privateKey: string) => {
  const encoded = normalizePrivateKey(privateKey)
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '')
  const binary = atob(encoded)
  const bytes = Uint8Array.from(binary, character => character.charCodeAt(0))
  return crypto.subtle.importKey(
    'pkcs8',
    bytes,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  )
}

let cachedOauthToken: { value: string; expiresAt: number } | null = null
let cachedApnsToken: { value: string; expiresAt: number; keyId: string; teamId: string } | null = null

const getFcmAccessToken = async (clientEmail: string, privateKey: string) => {
  const nowMs = Date.now()
  if (cachedOauthToken && cachedOauthToken.expiresAt - nowMs > 60_000) return cachedOauthToken.value

  const nowSeconds = Math.floor(nowMs / 1000)
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = base64Url(JSON.stringify({
    iss: clientEmail,
    scope: 'https://www.googleapis.com/auth/firebase.messaging',
    aud: 'https://oauth2.googleapis.com/token',
    iat: nowSeconds,
    exp: nowSeconds + 3600
  }))
  const unsignedJwt = `${header}.${claims}`
  const key = await importServiceAccountKey(privateKey)
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsignedJwt))
  const assertion = `${unsignedJwt}.${base64Url(new Uint8Array(signature))}`

  let response: Response
  let result: Record<string, unknown>
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion
      })
    })
    result = await response.json()
  } catch (_error) {
    logEvent('PUSH_FCM_AUTH', { status: 'failed', code: 'NETWORK_ERROR' })
    throw new Error('FCM OAuth authentication failed')
  }
  if (!response.ok || typeof result?.access_token !== 'string') {
    logEvent('PUSH_FCM_AUTH', { status: 'failed', code: 'FCM_AUTH_ERROR' })
    throw new Error('FCM OAuth authentication failed')
  }

  const expiresIn = Number(result.expires_in) || 3600
  cachedOauthToken = { value: result.access_token, expiresAt: nowMs + expiresIn * 1000 }
  logEvent('PUSH_FCM_AUTH', { status: 'refreshed', expiresIn })
  return cachedOauthToken.value
}

const getApnsProviderToken = async (teamId: string, keyId: string, privateKey: string) => {
  const nowMs = Date.now()
  if (
    cachedApnsToken
    && cachedApnsToken.expiresAt - nowMs > 60_000
    && cachedApnsToken.keyId === keyId
    && cachedApnsToken.teamId === teamId
  ) return cachedApnsToken.value

  const encoded = normalizePrivateKey(privateKey)
    .replace('-----BEGIN PRIVATE KEY-----', '')
    .replace('-----END PRIVATE KEY-----', '')
    .replace(/\s/g, '')
  const binary = atob(encoded)
  const key = await crypto.subtle.importKey(
    'pkcs8',
    Uint8Array.from(binary, character => character.charCodeAt(0)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  )
  const header = base64Url(JSON.stringify({ alg: 'ES256', kid: keyId }))
  const claims = base64Url(JSON.stringify({ iss: teamId, iat: Math.floor(nowMs / 1000) }))
  const unsignedJwt = `${header}.${claims}`
  const signature = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    new TextEncoder().encode(unsignedJwt)
  )
  const value = `${unsignedJwt}.${base64Url(new Uint8Array(signature))}`
  cachedApnsToken = { value, expiresAt: nowMs + 50 * 60_000, keyId, teamId }
  return value
}

// Blocks are symmetric for push purposes: neither side may notify the other.
const loadBlockedProfileIds = async (database: ReturnType<typeof createClient>, profileId: string) => {
  const { data: relationships, error } = await database
    .from('user_relationships')
    .select('blocker_id, blocked_id')
    .or(`blocker_id.eq.${profileId},blocked_id.eq.${profileId}`)
  if (error) throw error
  const blockedProfiles = new Set<string>()
  for (const relationship of relationships || []) {
    if (relationship.blocker_id === profileId) blockedProfiles.add(relationship.blocked_id)
    if (relationship.blocked_id === profileId) blockedProfiles.add(relationship.blocker_id)
  }
  return blockedProfiles
}

const resolveFriendRequestContext = async (database: ReturnType<typeof createClient>, requestId: string) => {
  const { data: request, error: requestError } = await database
    .from('friendships')
    .select('id, sender_id, receiver_id, status')
    .eq('id', requestId)
    .maybeSingle()
  if (requestError) throw requestError
  // Accepted or withdrawn before the function ran: nothing left to announce.
  if (!request || request.status !== 'pending') return null

  const { data: sender, error: senderError } = await database
    .from('profiles')
    .select('username')
    .eq('id', request.sender_id)
    .maybeSingle()
  if (senderError) throw senderError

  const blockedProfiles = await loadBlockedProfileIds(database, request.sender_id)

  return {
    type: 'friend_request' as const,
    requestId: request.id,
    senderId: request.sender_id,
    senderUsername: sender?.username || 'Someone',
    recipientIds: blockedProfiles.has(request.receiver_id) ? [] : [request.receiver_id]
  }
}

const resolveCallContext = async (database: ReturnType<typeof createClient>, callId: string) => {
  const { data: call, error: callError } = await database
    .from('call_rings')
    .select('id, dm_room_id, caller_id, is_video, state, created_at')
    .eq('id', callId)
    .maybeSingle()
  if (callError) throw callError
  if (!call) return null
  // The webhook came late: nobody waits there anymore.
  if (call.state === 'ringing' && Date.now() - Date.parse(call.created_at) > CALL_RING_SECONDS * 1000) return null

  const [members, room, blockedProfiles] = await Promise.all([
    database.from('dm_members').select('profile_id').eq('dm_room_id', call.dm_room_id),
    database.from('dm_rooms').select('is_group, name, photo_url').eq('id', call.dm_room_id).maybeSingle(),
    loadBlockedProfileIds(database, call.caller_id)
  ])
  if (members.error) throw members.error
  if (room.error) throw room.error
  const memberIds = (members.data || []).map(member => member.profile_id as string)

  return {
    type: 'call' as const,
    callId: call.id as string,
    state: call.state as 'ringing' | 'missed' | 'ended',
    isVideo: Boolean(call.is_video),
    senderId: call.caller_id as string,
    dmRoomId: call.dm_room_id as string,
    isGroup: Boolean(room.data?.is_group),
    room: room.data,
    memberIds,
    recipientIds: excludeSenderAndDedupe(memberIds, call.caller_id).filter(profileId => !blockedProfiles.has(profileId))
  }
}

const resolveMessageContext = async (database: ReturnType<typeof createClient>, messageId: string) => {
  const { data: message, error: messageError } = await database
    .from('messages')
    .select('id, profile_id, dm_room_id, channel_id, content, sender_device, system, thread_root_id, attachment_kind')
    .eq('id', messageId)
    .maybeSingle()
  if (messageError) throw messageError
  // Group membership lines are not worth a notification.
  if (!message || message.system) return null

  const { data: sender, error: senderError } = await database
    .from('profiles')
    .select('username')
    .eq('id', message.profile_id)
    .maybeSingle()
  if (senderError) throw senderError
  const senderUsername = sender?.username || 'New message'

  if (message.dm_room_id) {
    const [{ data: members, error: membersError }, { data: room, error: roomError }] = await Promise.all([
      database.from('dm_members').select('profile_id').eq('dm_room_id', message.dm_room_id),
      database.from('dm_rooms').select('is_group, name, photo_url').eq('id', message.dm_room_id).maybeSingle()
    ])
    if (membersError) throw membersError
    if (roomError) throw roomError
    let recipientIds = excludeSenderAndDedupe(members?.map(member => member.profile_id), message.profile_id)

    if (recipientIds.length > 0) {
      const blockedProfiles = await loadBlockedProfileIds(database, message.profile_id)
      recipientIds = recipientIds.filter(profileId => !blockedProfiles.has(profileId))
    }

    return {
      type: 'dm_message' as const,
      messageId: message.id,
      senderId: message.profile_id,
      senderUsername,
      dmRoomId: message.dm_room_id,
      isGroup: Boolean(room?.is_group),
      chimaeraOnly: Boolean(message.sender_device),
      senderDevice: message.sender_device as string | null,
      room,
      memberIds: (members || []).map(member => member.profile_id as string),
      recipientIds
    }
  }

  const { data: channel, error: channelError } = await database
    .from('channels')
    .select('id, name, category_id')
    .eq('id', message.channel_id)
    .maybeSingle()
  if (channelError) throw channelError
  if (!channel) return null

  const { data: category, error: categoryError } = await database
    .from('categories')
    .select('server_id')
    .eq('id', channel.category_id)
    .maybeSingle()
  if (categoryError) throw categoryError
  if (!category) return null

  const [{ data: server, error: serverError }, { data: members, error: membersError }, blockedProfiles, thread] = await Promise.all([
    database.from('servers').select('id, name').eq('id', category.server_id).maybeSingle(),
    // Usernames are only needed to resolve @mentions; skip the join otherwise.
    database.from('server_members')
      .select(extractMentions(message.content).size > 0 ? 'profile_id, profiles(username)' : 'profile_id')
      .eq('server_id', category.server_id),
    loadBlockedProfileIds(database, message.profile_id),
    message.thread_root_id
      ? database.from('messages').select('profile_id').or(`id.eq.${message.thread_root_id},thread_root_id.eq.${message.thread_root_id}`)
      : Promise.resolve({ data: null, error: null })
  ])
  if (serverError) throw serverError
  if (membersError) throw membersError
  if (thread.error) throw thread.error
  if (!server) return null

  return {
    type: 'channel_message' as const,
    messageId: message.id,
    senderId: message.profile_id,
    senderUsername,
    channelId: channel.id,
    channelName: channel.name,
    serverId: server.id,
    serverName: server.name,
    content: message.content as string | null,
    attachmentKind: message.attachment_kind as string | null,
    threadProfileIds: thread.data?.map(row => row.profile_id as string) ?? null,
    members: members || [],
    mentionedIds: [] as string[],
    recipientIds: excludeSenderAndDedupe(members?.map(member => member.profile_id), message.profile_id)
      .filter(profileId => !blockedProfiles.has(profileId))
  }
}

type MessageContext = NonNullable<Awaited<ReturnType<typeof resolveMessageContext>>>
type DmContext = Extract<MessageContext, { type: 'dm_message' }>
type ChannelContext = Extract<MessageContext, { type: 'channel_message' }>
type CallContext = NonNullable<Awaited<ReturnType<typeof resolveCallContext>>>

// A private channel's name must not reach a member who cannot see it.
// shortcut: one call per person with a device; a set-returning function when servers get big.
const keepDevicesThatCanView = async (database: ReturnType<typeof createClient>, channelId: string, devices: DeviceRow[]) => {
  const profileIds = [...new Set(devices.map(device => device.profile_id))]
  const allowed = new Set<string>()
  await Promise.all(profileIds.map(async profileId => {
    const { data, error } = await database.rpc('can_view_channel', { target_channel_id: channelId, target_profile_id: profileId })
    if (error) console.error('Channel access check failed; that person gets no push', { code: error.code })
    if (data === true) allowed.add(profileId)
  }))
  return devices.filter(device => allowed.has(device.profile_id))
}

const loadChannelPushes = async (database: ReturnType<typeof createClient>, context: ChannelContext, devices: DeviceRow[], storageUrl: string) => {
  const pushes = new Map<DeviceRow, unknown>()
  const wanted = devices.filter(isChimaeraDevice)
  if (wanted.length === 0) return pushes

  const { data: look, error } = await database
    .from('app_profiles')
    .select('display_name, avatar_url')
    .eq('app', 'chimaera')
    .eq('profile_id', context.senderId)
    .maybeSingle()
  if (error) throw error
  const members = [{ id: context.senderId, username: context.senderUsername, ...look }]
  for (const device of wanted) {
    pushes.set(device, buildChannelDataPayload({
      ...context,
      pushToken: device.push_token,
      recipientId: device.profile_id,
      mentioned: context.mentionedIds.includes(device.profile_id),
      look: chatLook({ senderId: context.senderId, recipientId: device.profile_id, isGroup: false, room: null, members, storageUrl })
    }))
  }
  return pushes
}

// Usernames with each member's Chimaera name and picture over them, for chatLook.
const loadMembers = async (database: ReturnType<typeof createClient>, memberIds: string[]) => {
  const [profiles, looks] = await Promise.all([
    database.from('profiles').select('id, username').in('id', memberIds),
    database.from('app_profiles').select('profile_id, display_name, avatar_url').eq('app', 'chimaera').in('profile_id', memberIds)
  ])
  for (const { error } of [profiles, looks]) if (error) throw error
  const lookOf = new Map((looks.data || []).map(row => [row.profile_id, row]))
  return (profiles.data || []).map(row => ({ ...row, ...lookOf.get(row.id) }))
}

const loadCallPushes = async (database: ReturnType<typeof createClient>, context: CallContext, devices: DeviceRow[], storageUrl: string) => {
  const members = await loadMembers(database, context.memberIds)
  return new Map<DeviceRow, unknown>(devices.map(device => [device, buildCallDataPayload({
    ...context,
    pushToken: device.push_token,
    recipientId: device.profile_id,
    look: chatLook({ senderId: context.senderId, recipientId: device.profile_id, isGroup: context.isGroup, room: context.room, members, storageUrl })
  })]))
}

// Everything Chimaera phones need to show the message itself: names, pictures and the
// ciphertext the server already stores for each device. Returns one payload builder per
// push device. Nothing read here may be logged.
const loadChatPushes = async (database: ReturnType<typeof createClient>, context: DmContext, devices: DeviceRow[], storageUrl: string) => {
  const pushes = new Map<DeviceRow, unknown>()
  const wanted = devices.filter(device => chatDeviceId(device))
  // Old-format messages have no sender device and nothing this phone could open.
  if (wanted.length === 0 || !context.senderDevice) return pushes

  const chatDeviceIds = wanted.map(device => chatDeviceId(device) as string)
  const [chatDevices, envelopes, account, groupMessage, members] = await Promise.all([
    database.from('chat_devices').select('id, profile_id').in('id', chatDeviceIds),
    // In a group the mail holds the room key, sent with an earlier message or this one.
    (context.isGroup
      ? database.from('chat_envelopes').select('to_user, to_device, message_id, kind, session, body').eq('dm_room_id', context.dmRoomId)
      : database.from('chat_envelopes').select('to_user, to_device, message_id, kind, session, body').eq('message_id', context.messageId)
    ).in('to_device', chatDeviceIds).eq('from_user', context.senderId).eq('from_device', context.senderDevice).lt('kind', 2).order('id', { ascending: false }).limit(200),
    database.from('chat_accounts').select('device_list').eq('profile_id', context.senderId).maybeSingle(),
    context.isGroup
      ? database.from('chat_group_messages').select('session, body').eq('id', context.messageId).maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    loadMembers(database, context.memberIds)
  ])
  for (const { error } of [chatDevices, envelopes, account, groupMessage]) if (error) throw error

  for (const device of wanted) {
    const id = chatDeviceId(device)
    if (!chatDevices.data?.some(row => row.id === id && row.profile_id === device.profile_id)) continue
    pushes.set(device, buildChatDataPayload({
      ...context,
      pushToken: device.push_token,
      recipientId: device.profile_id,
      look: chatLook({ senderId: context.senderId, recipientId: device.profile_id, isGroup: context.isGroup, room: context.room, members, storageUrl }),
      envelope: envelopes.data?.find(row => row.to_device === id && row.to_user === device.profile_id),
      deviceList: account.data?.device_list,
      groupMessage: groupMessage.data
    }))
  }
  return pushes
}

// One scan of the conversation's recent messages plus one read-marker lookup
// serves every recipient, so the cost does not grow with channel membership.
// A failure here only costs the count, never the notification.
const loadUnreadCounts = async (
  database: ReturnType<typeof createClient>,
  { column, conversationId, recipientIds }: { column: 'dm_room_id' | 'channel_id'; conversationId: string; recipientIds: string[] }
) => {
  const readsTable = column === 'dm_room_id' ? 'dm_reads' : 'channel_reads'
  const [reads, messages] = await Promise.all([
    database.from(readsTable).select('profile_id, last_read_at').eq(column, conversationId).in('profile_id', recipientIds),
    database.from('messages').select('profile_id, created_at').eq(column, conversationId)
      .order('created_at', { ascending: false }).limit(UNREAD_SCAN_LIMIT)
  ])
  if (reads.error) throw reads.error
  if (messages.error) throw messages.error
  return countUnreadByRecipient({
    recipientIds,
    messages: messages.data,
    reads: reads.data
  }) as Record<string, number>
}

const markDelivery = async (
  database: ReturnType<typeof createClient>,
  eventKey: string,
  status: 'sent' | 'failed',
  errorCode: string | null = null
) => {
  const values = status === 'sent'
    ? { status, delivered_at: new Date().toISOString(), last_error_code: null }
    : { status, delivered_at: null, last_error_code: errorCode || 'FCM_ERROR' }
  const { error } = await database.from('push_delivery_events').update(values).eq('event_key', eventKey)
  if (error) throw error
}

Deno.serve(async request => {
  if (request.method !== 'POST') return jsonResponse({ error: 'Method not allowed' }, 405)

  let webhookSecret: string
  try {
    webhookSecret = requiredEnv('MESSAPP_PUSH_WEBHOOK_SECRET')
  } catch (_error) {
    return jsonResponse({ error: 'Function is not configured' }, 500)
  }
  if (!verifyWebhookSecret(request.headers, webhookSecret)) return jsonResponse({ error: 'Unauthorized' }, 401)
  logEvent('PUSH_WEBHOOK_AUTH', { status: 'accepted' })

  let recordId: string
  let sourceTable: string
  try {
    const body = await request.json()
    const parsed = parsePushWebhook(body)
    recordId = parsed.recordId
    sourceTable = parsed.table
  } catch (_error) {
    return jsonResponse({ error: 'Invalid webhook payload' }, 400)
  }
  // Log and delivery-event field name predates friend requests; for those it carries
  // the friendship id.
  const messageId = recordId
  const summary: DeliverySummary = { recipients: 0, devices: 0, sent: 0, skipped: 0, failed: 0, disabled: 0 }
  const complete = () => {
    logEvent('PUSH_DELIVERY_COMPLETE', { messageId, ...summary })
    return jsonResponse(summary)
  }

  try {
    const supabaseUrl = requiredEnv('SUPABASE_URL')
    const serviceRoleKey = requiredEnv('SUPABASE_SERVICE_ROLE_KEY')
    const database = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    })

    const context = sourceTable === 'friendships'
      ? await resolveFriendRequestContext(database, recordId)
      : sourceTable === 'call_rings'
      ? await resolveCallContext(database, recordId)
      : await resolveMessageContext(database, recordId)
    if (!context) return complete()
    if (context.type === 'channel_message' && context.recipientIds.length > 0) {
      const { data: levelRows, error: levelError } = await database
        .from('server_notification_preferences')
        .select('profile_id, level')
        .eq('server_id', context.serverId)
        .neq('level', 'all')
        .in('profile_id', context.recipientIds)
      if (levelError) throw levelError
      const resolved = applyNotificationLevels({
        recipientIds: context.recipientIds,
        levelRows,
        members: context.members,
        content: context.content,
        threadProfileIds: context.threadProfileIds
      })
      context.recipientIds = resolved.recipientIds
      context.mentionedIds = resolved.mentionedIds
    }
    logEvent('PUSH_MESSAGE_RESOLVE', { messageId, type: context.type, status: 'resolved' })
    summary.recipients = context.recipientIds.length
    logEvent('PUSH_RECIPIENT_RESOLVE', { messageId, recipients: summary.recipients, type: context.type })
    if (context.recipientIds.length === 0) return complete()

    const { data: rawDevices, error: devicesError } = await database
      .from('push_devices')
      .select('profile_id, installation_id, platform, push_token, active_conversation_id, active_conversation_at')
      .in('profile_id', context.recipientIds)
      .eq('enabled', true)
    if (devicesError) throw devicesError

    // Devices with this conversation open are showing the message already.
    const conversationId = context.type === 'dm_message'
      ? context.dmRoomId
      : context.type === 'channel_message' ? context.channelId : null
    const openable = keepDevicesThatCanOpen(rawDevices as DeviceRow[], {
      chimaeraOnly: context.type === 'dm_message' && context.chimaeraOnly
    }) as DeviceRow[]
    const capable = context.type === 'channel_message'
      ? await keepDevicesThatCanView(database, context.channelId, openable)
      // Messapp has its own calls.
      : context.type === 'call'
      ? openable.filter(device => isChimaeraDevice(device) && device.platform === 'android')
      : openable
    const attentive = excludeDevicesViewingConversation(capable, conversationId) as DeviceRow[]
    const viewing = Math.max(capable.length - attentive.length, 0)

    const devices = dedupeDevicesByToken(attentive) as DeviceRow[]
    summary.devices = devices.length
    summary.skipped += Math.max(capable.length - devices.length, 0)
    logEvent('PUSH_DEVICE_RESOLVE', {
      messageId,
      devices: summary.devices,
      deduplicated: summary.skipped - viewing,
      viewingConversation: viewing
    })
    if (devices.length === 0) return complete()

    const needsFcm = devices.some(device => device.platform !== 'ios')
    const needsApns = devices.some(device => device.platform === 'ios')
    const fcm = needsFcm ? {
      projectId: requiredEnv('FCM_PROJECT_ID'),
      clientEmail: requiredEnv('FCM_CLIENT_EMAIL'),
      privateKey: requiredEnv('FCM_PRIVATE_KEY')
    } : null
    const apns = needsApns ? {
      teamId: requiredEnv('APNS_TEAM_ID'),
      keyId: requiredEnv('APNS_KEY_ID'),
      privateKey: requiredEnv('APNS_PRIVATE_KEY'),
      bundleId: requiredEnv('APNS_BUNDLE_ID'),
      environment: Deno.env.get('APNS_ENVIRONMENT')?.trim() === 'sandbox' ? 'sandbox' : 'production'
    } : null
    const fcmAccessToken = fcm
      ? await getFcmAccessToken(fcm.clientEmail, fcm.privateKey)
      : null
    const apnsProviderToken = apns
      ? await getApnsProviderToken(apns.teamId, apns.keyId, apns.privateKey)
      : null

    // ponytail: friend requests get no delivery-event row because
    // push_delivery_events.message_id references messages(id). pg_net fires once per
    // insert and does not retry, so the duplicate window is a resent webhook only. If
    // that ever happens, make the events table source-agnostic instead.
    // Calls the same: the phone tells a repeat by the call's id.
    const tracksDelivery = context.type === 'dm_message' || context.type === 'channel_message'

    let unreadCounts: Record<string, number> = {}
    if (conversationId) {
      try {
        unreadCounts = await loadUnreadCounts(database, {
          column: context.type === 'dm_message' ? 'dm_room_id' : 'channel_id',
          conversationId,
          recipientIds: [...new Set(devices.map(device => device.profile_id))]
        })
      } catch (_error) {
        logEvent('PUSH_UNREAD_COUNT', { messageId, status: 'failed' })
      }
    }

    let chatPushes = new Map<DeviceRow, unknown>()
    if (context.type === 'call') {
      // Not caught: a plain notification could not ring.
      chatPushes = await loadCallPushes(database, context, devices, supabaseUrl)
    } else if (context.type !== 'friend_request') {
      try {
        chatPushes = context.type === 'dm_message'
          ? await loadChatPushes(database, context, devices, supabaseUrl)
          : await loadChannelPushes(database, context, devices, supabaseUrl)
      } catch (_error) {
        // The plain notification goes out instead.
        logEvent('PUSH_CHAT_RESOLVE', { messageId, status: 'failed' })
      }
    }

    const mentionedIds = new Set(context.type === 'channel_message' ? context.mentionedIds : [])

    for (const device of devices) {
      // Chimaera keeps no read markers on the server, so its count would be wrong.
      const unreadCount = isChimaeraDevice(device) ? 0 : unreadCounts[device.profile_id] || 0
      const mentioned = mentionedIds.has(device.profile_id)
      const eventKey = buildEventKey({
        messageId,
        profileId: device.profile_id,
        installationId: device.installation_id
      })
      const { data: claimed, error: claimError } = tracksDelivery
        ? await database.rpc('claim_push_delivery_event', {
          target_event_key: eventKey,
          target_message_id: messageId,
          target_profile_id: device.profile_id,
          target_installation_id: device.installation_id
        })
        : { data: true, error: null }
      if (claimError) throw claimError
      if (!claimed) {
        summary.skipped += 1
        logEvent('PUSH_DELIVERY_CLAIM', { messageId, profileId: device.profile_id, installationId: device.installation_id, status: 'skipped' })
        continue
      }
      logEvent('PUSH_DELIVERY_CLAIM', { messageId, profileId: device.profile_id, installationId: device.installation_id, status: 'claimed' })

      let failureCounted = false
      try {
        let response: Response
        if (device.platform === 'ios') {
          const message = buildApnsPayload({ ...context, unreadCount, mentioned })
          const host = apns?.environment === 'sandbox'
            ? 'https://api.sandbox.push.apple.com'
            : 'https://api.push.apple.com'
          response = await fetch(`${host}/3/device/${encodeURIComponent(device.push_token)}`, {
            method: 'POST',
            headers: {
              authorization: `bearer ${apnsProviderToken}`,
              'apns-topic': String(apns?.bundleId),
              'apns-push-type': 'alert',
              'apns-priority': '10',
              'apns-collapse-id': message.collapseId,
              'content-type': 'application/json'
            },
            body: JSON.stringify(message.payload)
          })
        } else {
          const payload = chatPushes.get(device) ?? buildNotificationPayload({ ...context, unreadCount, mentioned, platform: device.platform, pushToken: device.push_token })
          response = await fetch(
            `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(String(fcm?.projectId))}/messages:send`,
            {
              method: 'POST',
              headers: {
                authorization: `Bearer ${fcmAccessToken}`,
                'content-type': 'application/json'
              },
              body: JSON.stringify(payload)
            }
          )
        }
        const result = await response.json().catch(() => ({}))
        if (response.ok) {
          if (tracksDelivery) await markDelivery(database, eventKey, 'sent')
          summary.sent += 1
          logEvent('PUSH_FCM_RESULT', { messageId, profileId: device.profile_id, installationId: device.installation_id, status: 'sent' })
          continue
        }

        const classification = device.platform === 'ios'
          ? classifyApnsError(response.status, result)
          : classifyFcmError(response.status, result)
        if (tracksDelivery) await markDelivery(database, eventKey, 'failed', classification.code)
        summary.failed += 1
        failureCounted = true
        logEvent('PUSH_FCM_RESULT', {
          messageId,
          profileId: device.profile_id,
          installationId: device.installation_id,
          code: classification.code,
          temporary: classification.temporary
        })

        if (classification.invalidToken) {
          const { data: disabledRows, error: disableError } = await database
            .from('push_devices')
            .update({ enabled: false })
            .eq('profile_id', device.profile_id)
            .eq('installation_id', device.installation_id)
            .eq('push_token', device.push_token)
            .select('id')
          if (disableError) throw disableError
          if ((disabledRows?.length || 0) > 0) {
            summary.disabled += 1
            logEvent('PUSH_DEVICE_DISABLE', {
              messageId,
              profileId: device.profile_id,
              installationId: device.installation_id,
              code: classification.code
            })
          }
        }
      } catch (error) {
        const code = failureCounted
          ? 'DEVICE_DISABLE_ERROR'
          : error instanceof Error && error.message === 'FCM OAuth authentication failed' ? 'FCM_AUTH_ERROR' : 'NETWORK_ERROR'
        if (!failureCounted && tracksDelivery) await markDelivery(database, eventKey, 'failed', code).catch(() => {})
        if (!failureCounted) summary.failed += 1
        logEvent('PUSH_FCM_RESULT', {
          messageId,
          profileId: device.profile_id,
          installationId: device.installation_id,
          code,
          temporary: true
        })
      }
    }

    return complete()
  } catch (_error) {
    logEvent('PUSH_DELIVERY_ERROR', { messageId, code: 'FUNCTION_ERROR' })
    return jsonResponse({ ...summary, error: 'Push delivery failed' }, 500)
  }
})
