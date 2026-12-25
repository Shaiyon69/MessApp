import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applyNotificationLevels,
  buildCallDataPayload,
  buildChannelDataPayload,
  buildChatDataPayload,
  buildEventKey,
  buildNotificationPayload,
  chatDeviceId,
  chatLook,
  classifyFcmError,
  dedupeDevicesByToken,
  excludeSenderAndDedupe,
  keepDevicesThatCanOpen,
  normalizePrivateKey,
  parsePushWebhook,
  verifyWebhookSecret
} from './helpers.js'

const MESSAGE_ID = '11111111-1111-4111-8111-111111111111'
const SENDER_ID = '22222222-2222-4222-8222-222222222222'
const RECIPIENT_ID = '33333333-3333-4333-8333-333333333333'
const INSTALLATION_ID = '44444444-4444-4444-8444-444444444444'

test('webhook parsing accepts only a known public insert and returns only its table and ID', () => {
  const parsed = parsePushWebhook({
    type: 'INSERT',
    schema: 'public',
    table: 'messages',
    record: { id: MESSAGE_ID, profile_id: RECIPIENT_ID, content: 'must not be trusted' }
  })
  assert.deepEqual(parsed, { table: 'messages', recordId: MESSAGE_ID })
  assert.throws(() => parsePushWebhook({ type: 'UPDATE', schema: 'public', table: 'messages', record: { id: MESSAGE_ID } }))
})

test('webhook secret rejects absent and incorrect values', () => {
  assert.equal(verifyWebhookSecret(new Headers(), 'expected-secret'), false)
  assert.equal(verifyWebhookSecret(new Headers({ authorization: 'Bearer wrong-secret' }), 'expected-secret'), false)
  assert.equal(verifyWebhookSecret(new Headers({ 'x-messapp-webhook-secret': 'expected-secret' }), 'expected-secret'), true)
})

test('sender is excluded and device tokens are deduplicated', () => {
  assert.deepEqual(excludeSenderAndDedupe([SENDER_ID, RECIPIENT_ID, RECIPIENT_ID], SENDER_ID), [RECIPIENT_ID])
  const devices = dedupeDevicesByToken([
    { installation_id: 'one-installation', push_token: 'same-token' },
    { installation_id: 'two-installation', push_token: 'same-token' },
    { installation_id: 'three-installation', push_token: 'different-token' }
  ])
  assert.equal(devices.length, 2)
})

test('private-key escaped newlines are normalized', () => {
  assert.equal(normalizePrivateKey(' line-one\\nline-two '), 'line-one\nline-two')
})

test('DM payload contains routing metadata but never message content', () => {
  const payload = buildNotificationPayload({
    type: 'dm_message',
    messageId: MESSAGE_ID,
    senderId: SENDER_ID,
    senderUsername: 'Sender',
    dmRoomId: RECIPIENT_ID,
    platform: 'android',
    pushToken: 'device-token',
    content: 'private plaintext'
  })
  assert.equal(payload.message.notification.body, 'Sent you a message')
  assert.equal(payload.message.data.dm_room_id, RECIPIENT_ID)
  assert.equal(payload.message.data.type, 'dm_message')
  assert.equal(JSON.stringify(payload).includes('private plaintext'), false)
  assert.equal('content' in payload.message.data, false)
})

test('channel payload contains channel and server routing metadata', () => {
  const payload = buildNotificationPayload({
    type: 'channel_message',
    messageId: MESSAGE_ID,
    senderId: SENDER_ID,
    senderUsername: 'Sender',
    channelId: RECIPIENT_ID,
    channelName: 'general',
    serverId: INSTALLATION_ID,
    serverName: 'MessApp',
    platform: 'ios',
    pushToken: 'device-token'
  })
  assert.deepEqual(payload.message.data, {
    type: 'channel_message',
    message_id: MESSAGE_ID,
    channel_id: RECIPIENT_ID,
    server_id: INSTALLATION_ID,
    sender_id: SENDER_ID
  })
  assert.match(payload.message.notification.title, /MessApp #general/)
})

test('FCM errors distinguish unregistered tokens from temporary failures', () => {
  assert.deepEqual(classifyFcmError(404, { error: { details: [{ errorCode: 'UNREGISTERED' }] } }), {
    code: 'UNREGISTERED', invalidToken: true, temporary: false
  })
  assert.deepEqual(classifyFcmError(503, { error: { status: 'UNAVAILABLE' } }), {
    code: 'UNAVAILABLE', invalidToken: false, temporary: true
  })
})

test('event keys are deterministic per message, recipient, and installation', () => {
  const input = { messageId: MESSAGE_ID, profileId: RECIPIENT_ID, installationId: INSTALLATION_ID }
  assert.equal(buildEventKey(input), buildEventKey(input))
  assert.notEqual(buildEventKey(input), buildEventKey({ ...input, installationId: 'different-installation' }))
})

test('a Chimaera message reaches only Chimaera phones, anything else every device', () => {
  const messapp = { installation_id: INSTALLATION_ID }
  const chimaera = { installation_id: `chimaera-${INSTALLATION_ID}` }
  const both = [messapp, chimaera]
  assert.deepEqual(keepDevicesThatCanOpen(both, { chimaeraOnly: true }), [chimaera])
  assert.deepEqual(keepDevicesThatCanOpen(both, { chimaeraOnly: false }), both)
})

test('a thread message reaches only the people in the thread and the mentioned', () => {
  const [ann, bob, cid, dee] = ['ann', 'bob', 'cid', 'dee']
  const members = [ann, bob, cid, dee].map(id => ({ profile_id: id, profiles: { username: id } }))
  const input = { recipientIds: [ann, bob, cid, dee], levelRows: [{ profile_id: cid, level: 'mentions' }, { profile_id: dee, level: 'none' }], members }
  assert.deepEqual(applyNotificationLevels({ ...input, content: 'hi' }).recipientIds, [ann, bob])
  assert.deepEqual(
    applyNotificationLevels({ ...input, content: 'ask @Cid. or @dee', threadProfileIds: [bob, dee] }),
    { recipientIds: [bob, cid], mentionedIds: [cid] }
  )
})

test('a channel push for Chimaera names the server and channel and never carries the text', () => {
  const { message } = buildChannelDataPayload({
    type: 'channel_message', messageId: MESSAGE_ID, senderId: SENDER_ID, senderUsername: 'sender', channelId: INSTALLATION_ID,
    channelName: 'general', serverId: RECIPIENT_ID, serverName: 'Raids', content: 'must not leave', attachmentKind: 'photo', mentioned: true,
    pushToken: 'device-token', recipientId: RECIPIENT_ID, look: { senderName: 'Sen', senderPicture: '', groupName: '', groupPicture: '' }
  })
  assert.deepEqual(message, {
    token: 'device-token',
    data: {
      type: 'channel_message', message_id: MESSAGE_ID, channel_id: INSTALLATION_ID, server_id: RECIPIENT_ID, sender_id: SENDER_ID,
      recipient_id: RECIPIENT_ID, mentioned: 'true', attachment_kind: 'photo', sender_name: 'Sen', group_name: 'Raids #general'
    },
    android: { priority: 'high' }
  })
})

test('a group message says so and carries the flag the tap needs', () => {
  const group = { type: 'dm_message', messageId: MESSAGE_ID, senderId: SENDER_ID, senderUsername: 'Sender', dmRoomId: RECIPIENT_ID, platform: 'android', pushToken: 'device-token' }
  const { message } = buildNotificationPayload({ ...group, isGroup: true })
  assert.equal(message.notification.body, 'Sent a message in a group')
  assert.equal(message.data.is_group, 'true')
  assert.equal('is_group' in buildNotificationPayload(group).message.data, false)
})

test('only a Chimaera phone with a chat device gets the encrypted message', () => {
  assert.equal(chatDeviceId({ platform: 'android', installation_id: `chimaera-${INSTALLATION_ID}` }), INSTALLATION_ID)
  assert.equal(chatDeviceId({ platform: 'android', installation_id: INSTALLATION_ID }), null)
  assert.equal(chatDeviceId({ platform: 'android', installation_id: 'chimaera-not-a-uuid-at-all' }), null)
})

test('a chat push shows Chimaera names and only pictures from our storage', () => {
  const members = [
    { id: SENDER_ID, username: 'sender', display_name: 'Sen', avatar_url: 'https://x.supabase.co/storage/v1/a.png' },
    { id: RECIPIENT_ID, username: 'me' },
    { id: INSTALLATION_ID, username: 'third', avatar_url: 'https://evil.example/a.png' }
  ]
  const input = { senderId: SENDER_ID, recipientId: RECIPIENT_ID, members, storageUrl: 'https://x.supabase.co' }
  assert.deepEqual(chatLook({ ...input, isGroup: false, room: { name: null } }), {
    senderName: 'Sen', senderPicture: 'https://x.supabase.co/storage/v1/a.png', groupName: '', groupPicture: ''
  })
  const group = chatLook({ ...input, senderId: INSTALLATION_ID, isGroup: true, room: { name: null, photo_url: 'https://x.supabase.co.evil.example/storage/a.png' } })
  assert.deepEqual(group, { senderName: 'third', senderPicture: '', groupName: 'Sen, third', groupPicture: '' })
  assert.equal(chatLook({ ...input, isGroup: true, room: { name: 'Squad' } }).groupName, 'Squad')
})

test('a chat push is data only and drops the encrypted parts that do not fit', () => {
  const look = { senderName: 'Sen', senderPicture: '', groupName: '', groupPicture: '' }
  const envelope = { message_id: MESSAGE_ID, kind: 1, session: 's', body: 'b' }
  const dm = {
    type: 'dm_message', messageId: MESSAGE_ID, senderId: SENDER_ID, dmRoomId: INSTALLATION_ID, isGroup: false,
    pushToken: 'device-token', recipientId: RECIPIENT_ID, look, senderDevice: 'device', envelope, deviceList: { version: 1 }
  }
  const { message } = buildChatDataPayload(dm)
  assert.equal('notification' in message, false)
  assert.equal(message.android.priority, 'high')
  assert.deepEqual(JSON.parse(message.data.mail), envelope)
  assert.equal(message.data.sender_name, 'Sen')
  assert.ok(Object.values(message.data).every(value => typeof value === 'string'))

  const big = 'x'.repeat(4000)
  const long = buildChatDataPayload({ ...dm, envelope: { ...envelope, body: big } }).message.data
  assert.equal('mail' in long || 'devices' in long, false)
  assert.equal(long.sender_name, 'Sen')

  const group = { ...dm, isGroup: true, groupMessage: { session: 'g', body: 'c' } }
  assert.equal(buildChatDataPayload(group).message.data.ciphertext, 'c')
  assert.ok(buildChatDataPayload(group).message.data.mail)
  const noKey = buildChatDataPayload({ ...group, envelope: { ...envelope, body: big } }).message.data
  assert.equal(noKey.ciphertext, 'c')
  assert.equal('mail' in noKey, false)
})

test('a call push rings only while the caller waits, and a missed one may come late', () => {
  const call = {
    pushToken: 'device-token', recipientId: RECIPIENT_ID, callId: MESSAGE_ID, state: 'ringing', isVideo: true,
    senderId: SENDER_ID, dmRoomId: INSTALLATION_ID, isGroup: false,
    look: { senderName: 'Sen', senderPicture: '', groupName: '', groupPicture: '' }
  }
  const { message } = buildCallDataPayload(call)
  assert.equal('notification' in message, false)
  assert.deepEqual(message.android, { priority: 'high', ttl: '30s' })
  assert.deepEqual(message.data, {
    type: 'call', call_id: MESSAGE_ID, dm_room_id: INSTALLATION_ID, sender_id: SENDER_ID, recipient_id: RECIPIENT_ID,
    video: 'true', sender_name: 'Sen'
  })
  const missed = buildCallDataPayload({ ...call, state: 'missed' }).message
  assert.equal(missed.data.type, 'missed_call')
  assert.equal('ttl' in missed.android, false)
  assert.equal(buildCallDataPayload({ ...call, state: 'ended' }).message.data.type, 'call_ended')
})
