/**
 * Orchestrates the authenticated shell: profile-derived state, server/DM
 * selection, presence, permissions, voice-channel state, and modal ownership.
 * Supabase/RPCs remain authoritative; switches must retire obsolete async work.
 */
import React, { useState, useEffect, useRef, useCallback, useMemo, lazy, Suspense } from 'react'
import { supabase } from '../supabaseClient'
import { exitApp, onBackButton } from '../lib/backButton';
import { keyStore } from '../lib/keyStore'
import { configureNativePushRegistration, registerWebPushDevice, reportActiveConversation, reportPushError, stopNativePushRegistration } from '../lib/pushDevices'
import toast, { Toaster } from 'react-hot-toast'
import { Search, SearchX, X, Download, Shield, Key, ChevronLeft, ChevronRight, ZoomIn, ZoomOut } from 'lucide-react'

import { audioSys } from '../lib/SoundEngine'
import { triggerInteractionFeedback } from '../lib/interactionFeedback'
import { useWebRTC } from '../hooks/useWebRTC'
import { useChatManager } from '../hooks/useChatManager'
import { useServerVoicePresence } from '../hooks/useServerVoicePresence'
import { useChimaeraPresence } from '../hooks/useChimaeraPresence'
import { playtimeLabel } from '../lib/chimaeraPresence'
import useStoredState from '../hooks/useStoredState'
import { isEditableTarget, stepRowIndex } from '../lib/conversationNav'
import { KEYBOARD_SHORTCUTS } from '../lib/keyboardShortcuts'

import ChatArea from './layout/ChatArea'

// Kept out of the boot bundle — each mounts only behind a user action
// (starting a call, opening the details pane, opening a modal).
const CallOverlay = lazy(() => import('./chat/CallOverlay'))
const RightSidebar = lazy(() => import('./layout/RightSidebar'))
const ChannelSettingsModal = lazy(() => import('./modals/ChannelSettings'))
const UserSettingsModal = lazy(() => import('./modals/UserSettings'))
const ReportContentModal = lazy(() => import('./modals/ReportContentModal'))

import { generateEcdhKeyPair, exportPublicKey, exportPrivateKey, generateSecureRandomNumber } from '../lib/crypto'
import { normalizeProfileBaseName } from '../lib/security'
import { downloadFile } from '../lib/downloadFile'
import { applySurfaceTint, applyThemeMode, applyUiStyle } from '../lib/theme'
import { getDmRoomErrorMessage, getOrCreateDmRoom } from '../lib/dmRooms'
import { buildNotifications, countUnreadNotifications, notificationAction } from '../lib/notifications'
import { submitContentReport } from '../lib/moderation'
import { loadMyProfileSecrets, saveMyProfileKeyBackup } from '../lib/profileSecrets'
import { signOutAndReset } from '../lib/signOut'
import {
  consumePendingPushTarget,
  consumePushTargetFromLocation,
  PUSH_NAVIGATION_EVENT,
  setActiveConversationId
} from '../lib/pushNavigation'
import {
  CONVERSATION_THEMES,
  getConversationTheme,
  getConversationThemeStyle,
  isConversationThemeSchemaError,
  resolveConversationThemeId,
  normalizeConversationThemeId
} from '../lib/conversationThemes'
import {
  getFreshWallpaperCacheEntry,
  getWallpaperScopeKey,
  preloadWallpaperImage,
  resolveWallpaperUrl
} from '../lib/wallpaperRuntime'
import {
  CHAT_WALLPAPERS,
  CUSTOM_WALLPAPER_PREFIX,
  getChatWallpaper,
  getCustomWallpaperPath,
  getWallpaperFileExtension,
  isCustomWallpaperValue,
  normalizeChatWallpaper,
  validateCustomWallpaperFile
} from '../lib/chatWallpapers'
import { createVoiceChannelClient } from '../lib/voiceChannelClient'
import { getIceServers } from '../lib/iceServers'
import StatusAvatar from './ui/StatusAvatar'
import { AtSign, CornerDownLeft, Hash, Users } from 'lucide-react'
import ActionSheet from './ui/ActionSheet'
import { debug } from '../lib/debug'
import { notifyDesktop, isDesktopApp } from '../lib/desktopNotify'
import { findDesktopUpdate, installDesktopUpdate } from '../lib/desktopUpdater'
import { SEARCH_DEBOUNCE_MS, SEARCH_MIN_QUERY_LENGTH } from '../lib/messageSearch'
import { activeStatusNote, cleanStatusNote, readStatusNote, statusNoteFromProfile, statusNoteToProfile } from '../lib/statusNote'
import { isTimedOut } from '../lib/serverModeration'
import { isChannelPrivate, privateOverwriteRows } from '../lib/channelPermissions'
import { emitRealtime, onRealtime } from '../lib/realtimeBus'
import { fuzzyFilter } from '../lib/fuzzy'
import InviteModal from './modals/InviteModal'
import AddFriendModal from './modals/AddFriendModal'
import InvitePreviewModal from './modals/InvitePreviewModal'
import { OPEN_INVITE_EVENT } from '../lib/invites'
import { listenForInviteLinks } from '../lib/desktopDeepLink'

const sortDmsByLastMessage = (items) => {
  return [...items].sort((a, b) => new Date(b.last_message_at || b.created_at || 0) - new Date(a.last_message_at || a.created_at || 0))
}

const readNavigationCache = (key) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '[]')
    return Array.isArray(value) ? value : []
  } catch (_err) {
    return []
  }
}

const writeNavigationCache = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch (_err) {}
}

const readServerWallpaperCache = (key) => {
  try {
    const value = JSON.parse(localStorage.getItem(key) || '{}')
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  } catch (_err) {
    return {}
  }
}

const writeServerWallpaperCache = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch (_err) {}
}

const getMyServerRole = (server, userId) => {
  if (!server || !userId) return 'member'
  if (server.owner_id === userId) return 'owner'
  const member = Array.isArray(server.server_members)
    ? server.server_members.find(item => item.profile_id === userId)
    : server.server_members
  return member?.role || 'member'
}

const canManageServer = (server, userId) => ['owner', 'admin'].includes(getMyServerRole(server, userId))

const debugStack = () => new Error().stack?.split('\n').slice(2, 8).join('\n')

const describeDebugTarget = (target) => {
  if (!target || target === window) return 'window'
  if (target === document) return 'document'
  const element = target.nodeType === 3 ? target.parentElement : target
  if (!element?.tagName) return 'unknown'
  const id = element.id ? `#${element.id}` : ''
  const classes = typeof element.className === 'string'
    ? `.${element.className.split(/\s+/).filter(Boolean).slice(0, 4).join('.')}`
    : ''
  return `${element.tagName.toLowerCase()}${id}${classes}`
}

const serializeDebugError = (value) => {
  if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack }
  if (typeof value === 'object' && value !== null) return value
  return String(value)
}

const logMenuDebug = (event, payload = {}) => {
  try {
    if (localStorage.getItem('messappDebugMenus') !== 'true') return
  } catch (_err) {
    return
  }
  console.debug('[MENU_DEBUG]', event, {
    componentPath: 'src/components/Dashboard.jsx',
    ...payload,
    stack: debugStack()
  })
}

const logUiFreezeDebug = (event, payload = {}) => {
  try {
    if (localStorage.getItem('messappDebugUiFreeze') !== 'true') return
  } catch (_err) {
    return
  }
  console.debug('[UI_FREEZE_DEBUG]', event, {
    componentPath: 'src/components/Dashboard.jsx',
    ...payload,
    stack: debugStack()
  })
}

const SERVER_MEMBER_COLUMNS = 'server_id, profile_id, role, joined_at, profiles!server_members_profile_id_fkey(id, username, unique_tag, avatar_url, bio, pronouns)'

// ponytail: retries without timed_out_until (42703 = undefined column) so the
// member list survives until the timeout migration is deployed; drop after.
const selectServerMembers = async (serverId) => {
  const query = columns => supabase.from('server_members').select(columns).eq('server_id', serverId)
  const result = await query(`${SERVER_MEMBER_COLUMNS}, timed_out_until`)
  return result.error?.code === '42703' ? query(SERVER_MEMBER_COLUMNS) : result
}

export default function Dashboard({ session, initialInviteCode = null }) {
  const serverListCacheKey = `server_list_${session.user.id}`
  const dmListCacheKey = `dm_list_${session.user.id}`
  const serverWallpaperCacheKey = `server_wallpapers_${session.user.id}`
  const cachedServers = useMemo(() => readNavigationCache(serverListCacheKey), [serverListCacheKey])
  const cachedDms = useMemo(() => readNavigationCache(dmListCacheKey), [dmListCacheKey])
  const [localServerWallpapers, setLocalServerWallpapers] = useState(() => readServerWallpaperCache(serverWallpaperCacheKey))
  const [appThemeMode, setAppThemeMode] = useState(() => (
    typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'
  ))
  const [conversationThemeSchemaAvailable, setConversationThemeSchemaAvailable] = useState(null)
  const [serverWallpaperSchemaAvailable, setServerWallpaperSchemaAvailable] = useState(null)
  const [customWallpaperState, setCustomWallpaperState] = useState({ scopeKey: '', url: '' })
  const [customWallpaperBusy, setCustomWallpaperBusy] = useState(false)
  const [view, setView] = useState('home')
  const [homeTab, setHomeTab] = useState('chats')
  const [servers, setServers] = useState(cachedServers)
  const [serversLoading, setServersLoading] = useState(cachedServers.length === 0)
  const [activeServer, setActiveServer] = useState(null)
  const [activeChannel, setActiveChannel] = useState(null)
  const [activeVoiceSession, setActiveVoiceSession] = useState(null)
  const [voiceSessionState, setVoiceSessionState] = useState({ status: 'idle', isSharing: false, remoteCount: 0 })
  const [voiceFocusRequest, setVoiceFocusRequest] = useState(null)
  const [voiceMuted, setVoiceMuted] = useState(false)
  const [voiceDeafened, setVoiceDeafened] = useState(false)
  const [serverCategories, setServerCategories] = useState([])
  /* Roles and permission overwrites of the open server: { roles, memberRoles,
     overwrites }. Empty until 20261103160000_server_roles is deployed. */
  const [serverPermissions, setServerPermissions] = useState({ roles: [], memberRoles: [], overwrites: [] })
  const serverPermissionsAvailable = useRef(false)
  const [serverChannelsLoading, setServerChannelsLoading] = useState(false)
  const [unreadChannelIds, setUnreadChannelIds] = useState([])
  const [serverMembers, setServerMembers] = useState([])
  const [dms, setDms] = useState(cachedDms)
  const [dmsLoading, setDmsLoading] = useState(cachedDms.length === 0)
  const [activeDm, setActiveDm] = useState(null)
  const [onlineUsers, setOnlineUsers] = useState([])
  const [userPresence, setUserPresence] = useState({})
  const [friendRequests, setFriendRequests] = useState([])
  const [acceptedFriends, setAcceptedFriends] = useState([])
  const [startingDmProfileId, setStartingDmProfileId] = useState(null)
  const [blockedUsers, setBlockedUsers] = useState([]) 
  const [blockedByUsers, setBlockedByUsers] = useState([])
  const [restrictedUsers, setRestrictedUsers] = useState(() => {
    try { return JSON.parse(localStorage.getItem(`restricted_${session.user.id}`)) || [] } catch (_e) { return [] }
  })
  /* Details panel reopens on load only where it docks as a column (xl); below
     that it is an overlay and must not pop over the chat unasked. */
  const [rightSidebarPref, setRightSidebarPref] = useStoredState('messapp.rightSidebarOpen', false)
  const [showRightSidebar, setShowRightSidebar] = useState(() => rightSidebarPref && Boolean(window.matchMedia?.('(min-width: 1280px)').matches))
  const [rightTab, setRightTab] = useState(() => showRightSidebar ? 'info' : 'search')
  const [listCollapsed, setListCollapsed] = useStoredState('messapp.listCollapsed', false)
  const [searchQuery, setSearchQuery] = useState('')
  
  const [settingsModalConfig, setSettingsModalConfig] = useState({ isOpen: false, tab: 'account' })
  const [userStatus, setUserStatus] = useState(() => localStorage.getItem(`user_status_${session.user.id}`) || 'online')
  const statusNoteKey = `status_note_${session.user.id}`
  const [statusNote, setStatusNote] = useState(() => readStatusNote(statusNoteKey))
  const statusText = activeStatusNote(statusNote)
  
  /* The Android back listener is registered once, so it reads handleBack
     through a ref rather than re-subscribing on every render. */
  const handleBackRef = useRef(() => {})
  // Declared below the feed that uses it; the feed reads it through this ref.
  const selectSearchResultRef = useRef(null)
  const serverMembersCacheRef = useRef(new Map())
  const serversFetchRef = useRef(null)
  const dmsFetchRef = useRef(null)
  const conversationThemeSchemaAvailableRef = useRef(null)
  const serverWallpaperSchemaAvailableRef = useRef(null)
  const customWallpaperCacheRef = useRef(new Map())
  const customWallpaperRequestRef = useRef(0)
  const serverChannelsRequestRef = useRef(0)
  const pushNavigationHandlerRef = useRef(null)
  const pushNavigationMountedRef = useRef(false)
  const [showChannelModal, setShowChannelModal] = useState(false)
  const [showChannelSettings, setShowChannelSettings] = useState(false)
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false)
  const [showAddFriend, setShowAddFriend] = useState(false)
  const [showShortcuts, setShowShortcuts] = useState(false)
  /* Desktop shortcuts. Read through a ref so the listener is registered once;
     the ref is refreshed every render below the handlers it calls. */
  const shortcutHandlersRef = useRef({})
  useEffect(() => {
    const onKeyDown = (event) => {
      const mod = (event.ctrlKey || event.metaKey) && !event.altKey
      const key = event.key.toLowerCase()
      const handlers = shortcutHandlersRef.current
      if (mod && key === 'k') {
        event.preventDefault()
        setShowQuickSwitcher(open => !open)
      } else if (mod && key === '/') {
        event.preventDefault()
        setShowShortcuts(open => !open)
      } else if (event.key === 'Escape' && (handlers.overlayOpen?.())) {
        event.preventDefault()
        setShowQuickSwitcher(false)
        setShowAddFriend(false)
        setShowShortcuts(false)
      } else if (isEditableTarget(event.target)) {
        return
      } else if (mod && !event.shiftKey && key === 'b') {
        event.preventDefault()
        setListCollapsed(collapsed => !collapsed)
      } else if (mod && !event.shiftKey && key === 'f' && handlers.openSearch?.()) {
        event.preventDefault()
      } else if (event.altKey && !event.ctrlKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
        event.preventDefault()
        const rows = [...document.querySelectorAll('#conversation-list [data-conv-row]')]
        const active = rows.findIndex(row => row.dataset.active !== undefined)
        const dir = event.key === 'ArrowDown' ? 1 : -1
        const from = active !== -1 ? active : dir === 1 ? -1 : rows.length
        const to = stepRowIndex(rows.map(row => ({ unread: row.dataset.unread !== undefined })), from, dir, event.shiftKey)
        rows[to]?.click()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [setListCollapsed])
  
  const [showRecoveryPrompt, setShowRecoveryPrompt] = useState(false)
  const [recoveryCodeInput, setRecoveryCodeInput] = useState('')
  
  const [showPinSetupPrompt, setShowPinSetupPrompt] = useState(false)
  const [setupPinInput, setSetupPinInput] = useState('')
  const [showKeyReplaceWarning, setShowKeyReplaceWarning] = useState(false)

  const [dmActionMenuId, setDmActionMenuId] = useState(null) 
  const [messageActionMenuId, setMessageActionMenuId] = useState(null)
  const [glassStyle, setGlassStyle] = useState(false)

  useEffect(() => {
    if (typeof document === 'undefined') return undefined
    const root = document.documentElement
    const syncMode = () => {
      setAppThemeMode(root.dataset.theme === 'light' ? 'light' : 'dark')
      setGlassStyle(root.dataset.uiStyle === 'glass')
    }
    const observer = new MutationObserver(syncMode)
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-ui-style'] })
    syncMode()
    return () => observer.disconnect()
  }, [])
  const [messageActionMenuPosition, setMessageActionMenuPosition] = useState(null)
  const [composerTrayOpen, setComposerTrayOpen] = useState(false)
  const [quickSwitcherQuery, setQuickSwitcherQuery] = useState('')
  const [confirmAction, setConfirmAction] = useState(null) 
  const [reportTarget, setReportTarget] = useState(null)
  // Forwarding: forwardText opens the destination sheet; pendingForward carries
  // the text to the destination's composer, which fills once that chat is open.
  // The user then sends it through the normal path, so a DM forward is
  // encrypted for its own room and ciphertext never crosses rooms.
  const [forwardText, setForwardText] = useState(null)
  const [pendingForward, setPendingForward] = useState(null)
  const [channelSettingsName, setChannelSettingsName] = useState('')
  const profileCacheKey = `profile_cache_${session.user.id}`
  const [profileOverride, setProfileOverride] = useState(() => {
    try {
      return { ...(session.user.user_metadata || {}), ...(JSON.parse(localStorage.getItem(profileCacheKey)) || {}) }
    } catch (_err) {
      return session.user.user_metadata || {}
    }
  })

  const profileData = { ...(session.user.user_metadata || {}), ...profileOverride }
  const myAvatar = profileData.avatar_url
  const myBanner = profileData.banner_url
  const myPronouns = profileData.pronouns
  const myUsername = profileData.username || session.user.email.split('@')[0]
  const myTag = profileData.unique_tag || `${myUsername}#0000`

  const handleSubmitReport = useCallback(async ({ reason, details }) => {
    if (!reportTarget) return
    await submitContentReport(supabase, {
      reporterId: session.user.id,
      targetType: reportTarget.targetType,
      targetId: reportTarget.id,
      reason,
      details,
      clientContent: reportTarget.clientContent
    })
    setReportTarget(null)
    toast.success('Report submitted for moderator review.')
  }, [reportTarget, session.user.id])

  const closeUserSettings = useCallback(() => {
    setSettingsModalConfig({ isOpen: false, tab: 'account' })
  }, [])

  const handleCurrentUserRead = useCallback((roomId, readAt) => {
    const applyReadAt = item => {
      if (item.dm_room_id !== roomId) return item
      if (item.last_read_at && new Date(item.last_read_at) >= new Date(readAt)) return item
      return { ...item, last_read_at: readAt, is_unread: false }
    }
    setDms(current => {
      const next = current.map(applyReadAt)
      writeNavigationCache(dmListCacheKey, next)
      return next
    })
    setActiveDm(current => current?.dm_room_id === roomId ? applyReadAt(current) : current)
  }, [dmListCacheKey])

  const chatManagerProps = useChatManager(session, activeChannel, activeDm, view, dms, handleCurrentUserRead)
  const webRTCProps = useWebRTC(session, activeDm)
  // Occupancy for every voice channel in the server, so members can see who is
  // already in a channel before deciding to join it.
  const privateVoiceChannelIds = useMemo(() => serverCategories
    .flatMap(category => category.channels)
    .filter(channel => channel.type === 'voice' && channel.is_private)
    .map(channel => channel.id), [serverCategories])
  const { getVoiceParticipantsForChannel } = useServerVoicePresence({
    serverId: activeServer?.id,
    privateChannelIds: privateVoiceChannelIds,
    profileId: session.user.id,
    displayName: myUsername,
    avatarUrl: myAvatar,
    activeVoiceSession,
    voiceSessionState,
    voiceMuted,
    voiceDeafened
  })
  const [imageZoom, setImageZoom] = useState(1)
  const [imagePan, setImagePan] = useState({ x: 0, y: 0 })
  const imageZoomRef = useRef(1)
  const imagePanRef = useRef({ x: 0, y: 0 })
  const imagePointersRef = useRef(new Map())
  const imageGestureRef = useRef({ pinchDistance: 0, pinchZoom: 1, dragStart: null })
  // Name and avatar only decorate presence, so they are read through a ref: a
  // profile edit mid-call used to rebuild the factory and re-handshake the
  // entire voice mesh.
  const voiceIdentityRef = useRef({ displayName: myUsername, avatarUrl: myAvatar })
  voiceIdentityRef.current = { displayName: myUsername, avatarUrl: myAvatar }
  const screenShareClientFactory = useMemo(() => roomId => createVoiceChannelClient({
    roomId,
    participant: {
      id: session.user.id,
      displayName: voiceIdentityRef.current.displayName,
      avatarUrl: voiceIdentityRef.current.avatarUrl
    },
    iceServers: getIceServers()
  }), [session.user.id])
  const hasConfirmAction = Boolean(confirmAction)
  const hasSelectedImage = Boolean(chatManagerProps.selectedImage)
  const selectedImageItems = chatManagerProps.selectedImage?.items?.length
    ? chatManagerProps.selectedImage.items
    : chatManagerProps.selectedImage?.url
      ? [{
          url: chatManagerProps.selectedImage.url,
          name: chatManagerProps.selectedImage.type === 'video' ? 'Video' : 'Image',
          type: chatManagerProps.selectedImage.type || 'image'
        }]
      : []
  const selectedImageIndex = Math.min(
    Math.max(Number(chatManagerProps.selectedImage?.index) || 0, 0),
    Math.max(selectedImageItems.length - 1, 0)
  )
  const selectedImageItem = selectedImageItems[selectedImageIndex]
  const selectedMediaIsVideo = selectedImageItem?.type === 'video'
  const moveSelectedImage = (direction) => {
    if (selectedImageItems.length < 2) return
    const index = (selectedImageIndex + direction + selectedImageItems.length) % selectedImageItems.length
    chatManagerProps.setSelectedImage(previous => ({ ...previous, index, url: selectedImageItems[index].url }))
  }

  useEffect(() => {
    imageZoomRef.current = 1
    imagePanRef.current = { x: 0, y: 0 }
    setImageZoom(1)
    setImagePan({ x: 0, y: 0 })
    imagePointersRef.current.clear()
    imageGestureRef.current = { pinchDistance: 0, pinchZoom: 1, dragStart: null }
  }, [selectedImageItem?.url])

  const clampImageZoom = value => Math.min(4, Math.max(1, value))
  const setCurrentImagePan = next => {
    imagePanRef.current = next
    setImagePan(next)
  }
  const setBoundedImageZoom = updater => {
    const current = imageZoomRef.current
    const next = Number(clampImageZoom(typeof updater === 'function' ? updater(current) : updater).toFixed(2))
    imageZoomRef.current = next
    setImageZoom(next)
    if (next === 1) setCurrentImagePan({ x: 0, y: 0 })
  }
  const getPointerDistance = pointers => Math.hypot(pointers[0].x - pointers[1].x, pointers[0].y - pointers[1].y)
  const handleImagePointerDown = event => {
    event.stopPropagation()
    event.currentTarget.setPointerCapture?.(event.pointerId)
    imagePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const pointers = Array.from(imagePointersRef.current.values())
    if (pointers.length === 2) {
      imageGestureRef.current.pinchDistance = getPointerDistance(pointers)
      imageGestureRef.current.pinchZoom = imageZoomRef.current
      imageGestureRef.current.dragStart = null
    } else if (pointers.length === 1 && imageZoomRef.current > 1) {
      imageGestureRef.current.dragStart = { x: event.clientX, y: event.clientY, pan: imagePanRef.current }
    }
  }
  const handleImagePointerMove = event => {
    if (!imagePointersRef.current.has(event.pointerId)) return
    event.preventDefault()
    event.stopPropagation()
    imagePointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    const pointers = Array.from(imagePointersRef.current.values())
    if (pointers.length >= 2 && imageGestureRef.current.pinchDistance > 0) {
      const distance = getPointerDistance(pointers)
      setBoundedImageZoom(imageGestureRef.current.pinchZoom * (distance / imageGestureRef.current.pinchDistance))
      return
    }
    const dragStart = imageGestureRef.current.dragStart
    if (pointers.length === 1 && dragStart && imageZoomRef.current > 1) {
      setCurrentImagePan({ x: dragStart.pan.x + event.clientX - dragStart.x, y: dragStart.pan.y + event.clientY - dragStart.y })
    }
  }
  const handleImagePointerEnd = event => {
    event.stopPropagation()
    imagePointersRef.current.delete(event.pointerId)
    const remaining = Array.from(imagePointersRef.current.values())
    imageGestureRef.current.pinchDistance = 0
    if (remaining.length === 1 && imageZoomRef.current > 1) {
      imageGestureRef.current.dragStart = { x: remaining[0].x, y: remaining[0].y, pan: imagePanRef.current }
    } else {
      imageGestureRef.current.dragStart = null
    }
  }

  const stateRef = useRef({});
  const activeDmRef = useRef(null);
  const dmsRef = useRef(dms);
  dmsRef.current = dms;
  const activeChannelRef = useRef(null);
  const presenceChannelRef = useRef(null);
  const acceptingRefs = useRef(new Set());
  const startingDmRefs = useRef(new Set());
  const exitTimerRef = useRef(null);
  const dmMenuScopeRef = useRef('');

  useEffect(() => {
    try {
      setProfileOverride({ ...(session.user.user_metadata || {}), ...(JSON.parse(localStorage.getItem(profileCacheKey)) || {}) })
    } catch (_err) {
      setProfileOverride(session.user.user_metadata || {})
    }
  }, [session.user.user_metadata, profileCacheKey])

  useEffect(() => {
    const unlockAudio = () => {
      void audioSys.unlock();
      document.removeEventListener('pointerdown', unlockAudio, true);
      document.removeEventListener('touchstart', unlockAudio, true);
      document.removeEventListener('click', unlockAudio, true);
      document.removeEventListener('keydown', unlockAudio, true);
    };
    
    document.addEventListener('pointerdown', unlockAudio, { once: true, capture: true });
    document.addEventListener('touchstart', unlockAudio, { once: true, capture: true });
    document.addEventListener('click', unlockAudio, { once: true, capture: true });
    document.addEventListener('keydown', unlockAudio, { once: true, capture: true });
    return () => {
      document.removeEventListener('pointerdown', unlockAudio, true);
      document.removeEventListener('touchstart', unlockAudio, true);
      document.removeEventListener('click', unlockAudio, true);
      document.removeEventListener('keydown', unlockAudio, true);
    }
  }, []);

  useEffect(() => {
    activeDmRef.current = activeDm;
    activeChannelRef.current = activeChannel;
    stateRef.current = { 
      homeTab,
      showRightSidebar, 
      settingsModalConfig, 
      selectedImage: chatManagerProps.selectedImage,
      showQuickSwitcher,
      showAddFriend,
	      confirmAction,
	      showChannelModal,
	      showChannelSettings,
	      dmActionMenuId,
	      messageActionMenuId,
	      activeDm,
	      view
	    };
	  }, [homeTab, showRightSidebar, settingsModalConfig, chatManagerProps.selectedImage, showQuickSwitcher, showAddFriend, confirmAction, showChannelModal, showChannelSettings, dmActionMenuId, messageActionMenuId, activeDm, view]);

  useEffect(() => {
    return onBackButton(() => {
        const state = stateRef.current;
        
	        if (state.messageActionMenuId) {
	          const reactionBackEvent = new Event('messapp:reaction-back', { cancelable: true })
	          window.dispatchEvent(reactionBackEvent)
	          if (reactionBackEvent.defaultPrevented) return
	          logMenuDebug('menu closed', { reason: 'android_back', messageId: state.messageActionMenuId })
	          setMessageActionMenuId(null)
	          setMessageActionMenuPosition(null)
	        }
	        else if (state.dmActionMenuId) {
	          logUiFreezeDebug('dm action menu closed', { reason: 'android_back', dmActionMenuId: state.dmActionMenuId })
	          setDmActionMenuId(null)
	        }
	        else if (state.selectedImage) chatManagerProps.setSelectedImage(null);
        else if (state.confirmAction) setConfirmAction(null);
        else if (state.showQuickSwitcher) setShowQuickSwitcher(false);
        else if (state.showAddFriend) setShowAddFriend(false);
        else if (state.showChannelModal) setShowChannelModal(false);
        else if (state.showChannelSettings) setShowChannelSettings(false);
        else if (state.settingsModalConfig.isOpen) closeUserSettings();
        else if (state.showRightSidebar) { setShowRightSidebar(false); setSearchQuery(''); }
        /* Bottom-bar tabs are destinations, so back leaves them for Chats
           before it starts unwinding conversations or exiting. */
        else if (state.view === 'home' && !state.activeDm && state.homeTab !== 'chats') setHomeTab('chats');
        else if (state.activeDm || state.view === 'server') {
            handleBackRef.current();
        } else {
            if (exitTimerRef.current) {
                exitApp();
            } else {
                toast("Press back again to exit", { duration: 2000, position: 'bottom-center' });
                exitTimerRef.current = setTimeout(() => { exitTimerRef.current = null; }, 2000);
            }
        }
    });
	  }, [closeUserSettings]);

  useEffect(() => {
    const handleUnhandledRejection = (event) => {
      logUiFreezeDebug('unhandledrejection', { reason: serializeDebugError(event.reason) })
    }

    const handleWindowError = (event) => {
      logUiFreezeDebug('window error', {
        message: event.message,
        source: event.filename,
        line: event.lineno,
        column: event.colno,
        error: serializeDebugError(event.error)
      })
    }

    window.addEventListener('unhandledrejection', handleUnhandledRejection)
    window.addEventListener('error', handleWindowError)
    return () => {
      window.removeEventListener('unhandledrejection', handleUnhandledRejection)
      window.removeEventListener('error', handleWindowError)
    }
  }, [])

  useEffect(() => {
    if (!dmActionMenuId) return undefined

    const closeDmActionMenu = (reason, payload = {}) => {
      logUiFreezeDebug('dm action menu closed', { reason, dmActionMenuId, ...payload })
      setDmActionMenuId(null)
    }

    const handlePointerDown = (event) => {
      if (event.target?.closest?.('[data-dm-action-menu]')) return
      closeDmActionMenu('document_pointerdown', {
        pointerType: event.pointerType,
        target: describeDebugTarget(event.target)
      })
    }

    const handleKeyDown = (event) => {
      if (event.key === 'Escape') closeDmActionMenu('escape_key')
    }

    document.addEventListener('pointerdown', handlePointerDown, true)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [dmActionMenuId])

  useEffect(() => {
    const nextScope = `${view}:${activeDm?.dm_room_id || 'none'}:${homeTab}`
    if (dmMenuScopeRef.current && dmMenuScopeRef.current !== nextScope && dmActionMenuId) {
      logUiFreezeDebug('dm action menu closed', {
        reason: 'scope_changed',
        dmActionMenuId,
        from: dmMenuScopeRef.current,
        to: nextScope
      })
      setDmActionMenuId(null)
    }
    dmMenuScopeRef.current = nextScope
  }, [activeDm?.dm_room_id, dmActionMenuId, homeTab, view])

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const overlays = Array.from(document.querySelectorAll('[data-ui-overlay-owner]')).map((element) => {
        const rect = element.getBoundingClientRect()
        const style = window.getComputedStyle(element)
        const coversViewport = rect.width >= window.innerWidth * 0.85 && rect.height >= window.innerHeight * 0.85
        return {
          owner: element.getAttribute('data-ui-overlay-owner'),
          pointerEvents: style.pointerEvents,
          opacity: style.opacity,
          visibility: style.visibility,
          display: style.display,
          rect: {
            x: Math.round(rect.x),
            y: Math.round(rect.y),
            width: Math.round(rect.width),
            height: Math.round(rect.height)
          },
          blocksInteraction: coversViewport && style.pointerEvents !== 'none' && style.visibility !== 'hidden' && style.display !== 'none'
        }
      })

      if (overlays.length > 0) {
        logUiFreezeDebug('overlay scan', { overlays })
      }
    })

    return () => cancelAnimationFrame(frame)
  }, [
    homeTab,
    showRightSidebar,
    settingsModalConfig.isOpen,
    showQuickSwitcher,
    hasConfirmAction,
    showChannelModal,
    showChannelSettings,
    hasSelectedImage,
    showPinSetupPrompt,
    showRecoveryPrompt,
    showKeyReplaceWarning,
    webRTCProps.callActive,
    webRTCProps.callMinimized,
    dmActionMenuId,
    messageActionMenuId
  ])

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, currentSession) => {
      if (event === 'SIGNED_OUT' || !currentSession) {
        window.location.reload();
      }
    });
    return () => subscription.unsubscribe();
  }, []);

  useEffect(() => {
    let cancelled = false
    findDesktopUpdate().then(update => {
      if (!update || cancelled) return
      toast(t => (
        <span className="flex items-center gap-3">
          <span>MessApp {update.version} is available.</span>
          <button
            type="button"
            className="rounded-lg border border-[var(--border-subtle)] px-2 py-1 type-label text-[var(--app-accent)]"
            onClick={() => {
              toast.dismiss(t.id)
              installDesktopUpdate(update).catch(error => toast.error(`Update failed: ${error?.message || 'unknown error'}`))
            }}
          >
            Install
          </button>
        </span>
      ), { duration: Infinity })
    })
    return () => { cancelled = true }
  }, [])

  useEffect(() => {
    if (localStorage.getItem('notificationsEnabled') !== 'true') return undefined
    // The desktop app notifies natively from Realtime (desktopNotify.js); it has no push service.
    if (isDesktopApp()) return undefined
    configureNativePushRegistration({ profileId: session.user.id })
      .then(result => {
        const vapidPublicKey = import.meta.env.VITE_WEB_PUSH_PUBLIC_KEY
        if (!result.supported && typeof Notification !== 'undefined' && Notification.permission === 'granted' && vapidPublicKey) {
          return registerWebPushDevice({ profileId: session.user.id, vapidPublicKey })
        }
        return undefined
      })
      .catch(error => reportPushError('session_registration', error))
    return () => {
      stopNativePushRegistration().catch(error => reportPushError('session_listener_cleanup', error))
    }
  }, [session.user.id])

  useEffect(() => {
    applyThemeMode(localStorage.getItem('appTheme') || 'dark');
    applySurfaceTint(localStorage.getItem('surfaceTint') || 'blue');
    applyUiStyle(localStorage.getItem('uiStyle'));

    const storedDensity = localStorage.getItem('uiDensity') || localStorage.getItem('chatMessageScale') || 'default';
    const uiDensity = storedDensity === 'comfortable' || storedDensity === 'normal' ? 'default' : storedDensity === 'large' ? 'spacious' : storedDensity;
    document.documentElement.setAttribute('data-ui-density', uiDensity);
  }, []);

  useEffect(() => { localStorage.setItem(`restricted_${session.user.id}`, JSON.stringify(restrictedUsers)) }, [restrictedUsers, session.user.id])
  useEffect(() => { localStorage.setItem(`user_status_${session.user.id}`, userStatus) }, [userStatus, session.user.id])
  useEffect(() => {
    try {
      if (statusNote) localStorage.setItem(statusNoteKey, JSON.stringify(statusNote))
      else localStorage.removeItem(statusNoteKey)
    } catch (_error) { /* storage full or blocked: the note just won't survive a reload */ }
    if (!statusNote?.expiresAt) return undefined
    const timer = setTimeout(() => setStatusNote(null), Math.max(statusNote.expiresAt - Date.now(), 0))
    return () => clearTimeout(timer)
  }, [statusNote, statusNoteKey])
  // The profile copy is what another device set; it wins over this device's
  // cached note. Fails quietly until the status columns are deployed.
  useEffect(() => {
    let active = true
    supabase.from('profiles').select('status_text, status_expires_at').eq('id', session.user.id).maybeSingle()
      .then(({ data, error }) => {
        if (active && !error && data) setStatusNote(statusNoteFromProfile(data))
      })
    return () => { active = false }
  }, [session.user.id])
  const saveStatusNote = useCallback((note) => {
    setStatusNote(note)
    void supabase.from('profiles').update(statusNoteToProfile(note)).eq('id', session.user.id)
      .then(({ error }) => { if (error) debug.warn('SUPABASE_ERROR', { operation: 'status-note-sync', code: error.code }) })
  }, [session.user.id])

  const selectDm = useCallback((dm) => {
    setActiveDm(dm)
    if (dm) {
      localStorage.setItem(`last_dm_${session.user.id}`, dm.dm_room_id)
      // Preserve the prior receipt until the message viewport proves what the
      // user actually saw. useChatManager owns visible-message receipt writes.
      setDms(current => {
        const next = current.map(item => item.dm_room_id === dm.dm_room_id ? { ...item, is_unread: false } : item)
        writeNavigationCache(dmListCacheKey, next)
        return next
      })
    } else {
      localStorage.removeItem(`last_dm_${session.user.id}`)
    }
  }, [dmListCacheKey, session.user.id])

  // Joining is its own action rather than a side effect of navigation, so the
  // "Join voice" button in an already-open channel has something real to call.
  const joinVoiceChannel = useCallback((channel) => {
    if (channel?.type !== 'voice' || !activeServer?.id) return
    if (activeVoiceSession?.channelId === channel.id) return
    setActiveVoiceSession({
      serverId: activeServer.id,
      serverName: activeServer.name,
      channelId: channel.id,
      channelName: channel.name,
      roomId: `channel:${channel.id}`
    })
    setVoiceMuted(false)
    setVoiceDeafened(false)
    setVoiceFocusRequest(null)
    audioSys.playVoiceJoined()
  }, [activeServer?.id, activeServer?.name, activeVoiceSession?.channelId])

  const selectChannel = useCallback((channel) => {
    if (!channel) {
      setActiveChannel(null)
      return
    }
    setView('server')
    setActiveDm(null)
    setActiveChannel(channel)
    // Local half only; useChatManager owns the channel_reads write, as with DMs.
    setUnreadChannelIds(current => current.filter(id => id !== channel.id))
    joinVoiceChannel(channel)
  }, [joinVoiceChannel])

  /* Unlike DMs, a channel read pointer is nobody else's receipt, so both
     directions write `channel_reads` and follow the user to other devices:
     read moves the pointer to now, unread drops the row. */
  const setChannelRead = useCallback(async (channel, read) => {
    setUnreadChannelIds(current => read ? current.filter(id => id !== channel.id) : current.includes(channel.id) ? current : [...current, channel.id])
    const query = supabase.from('channel_reads')
    const { error } = read
      ? await query.upsert({ profile_id: session.user.id, channel_id: channel.id, last_read_at: new Date().toISOString() })
      : await query.delete().eq('profile_id', session.user.id).eq('channel_id', channel.id)
    if (error) toast.error(read ? 'Could not mark as read' : 'Could not mark as unread')
  }, [session.user.id])

  const openActiveVoiceChannel = useCallback(() => {
    if (!activeVoiceSession) return
    const server = servers.find(item => item.id === activeVoiceSession.serverId) || activeServer
    const channel = serverCategories.flatMap(category => category.channels || []).find(item => item.id === activeVoiceSession.channelId) || {
      id: activeVoiceSession.channelId,
      name: activeVoiceSession.channelName,
      type: 'voice'
    }
    if (server) setActiveServer(server)
    setView('server')
    setActiveDm(null)
    setActiveChannel(channel)
  }, [activeServer, activeVoiceSession, serverCategories, servers])

  const leaveActiveVoice = useCallback(() => {
    setActiveVoiceSession(null)
    setVoiceSessionState({ status: 'idle', isSharing: false, remoteCount: 0 })
    setVoiceFocusRequest(null)
    setVoiceMuted(false)
    setVoiceDeafened(false)
    audioSys.playVoiceLeft()
  }, [])

  const focusVoiceParticipant = useCallback((participant) => {
    if (!participant || !activeVoiceSession) return
    openActiveVoiceChannel()
    if (participant.cameraActive || participant.screenShareActive) {
      setVoiceFocusRequest({
        ownerId: participant.id,
        requestedAt: Date.now()
      })
    }
  }, [activeVoiceSession, openActiveVoiceChannel])

  useEffect(() => {
    if (!session?.user?.id) return; 

    const syncProfile = async () => {
      if (session?.user?.id && session?.user?.user_metadata) {
        const [
          { data: existingProfile, error: profileFetchError },
          { data: profileSecrets, error: profileSecretsError }
        ] = await Promise.all([
          supabase.from('profiles').select('public_key, username, unique_tag, avatar_url, banner_url, bio, pronouns').eq('id', session.user.id).maybeSingle(),
          loadMyProfileSecrets(supabase, session.user.id)
        ])
        if (profileFetchError) {
          console.warn('Profile sync lookup failed', profileFetchError.message)
          return
        }
        if (profileSecretsError) {
          console.warn('Secure profile lookup failed', profileSecretsError.message)
        }

        let pubKeyStr = profileSecrets?.public_key || existingProfile?.public_key || null;
        let encryptedPrivKey = profileSecrets?.encrypted_private_key || null;
        let privKeyJwkStr = keyStore.getItem(`e2ee_private_key_${session.user.id}`);
        let pubKeyJwkStr = keyStore.getItem(`e2ee_public_key_${session.user.id}`);
        let forceNew = localStorage.getItem(`e2ee_force_new_key_${session.user.id}`) === 'true';

        if (encryptedPrivKey && !privKeyJwkStr && !forceNew) {
          setShowRecoveryPrompt(true);
          return;
        }

        // A key exists on the server but nowhere we can restore it from: making a
        // new one silently orphans every DM sent to the old key, so ask first.
        if (pubKeyStr && !privKeyJwkStr && !forceNew) {
          // Lookup failed, so a backup may exist; leave the key alone until next load.
          if (profileSecretsError) return;
          if (!encryptedPrivKey) {
            setShowKeyReplaceWarning(true);
            return;
          }
        }

        if (privKeyJwkStr && !pubKeyJwkStr) {
           try {
             const parsedPriv = JSON.parse(privKeyJwkStr);
             const reconstructedPub = { kty: parsedPriv.kty, crv: parsedPriv.crv, x: parsedPriv.x, y: parsedPriv.y, ext: true };
             pubKeyJwkStr = JSON.stringify(reconstructedPub);
             keyStore.setItem(`e2ee_public_key_${session.user.id}`, pubKeyJwkStr);
           } catch (_e) {
             if (pubKeyStr) {
               pubKeyJwkStr = pubKeyStr;
               keyStore.setItem(`e2ee_public_key_${session.user.id}`, pubKeyStr);
             }
           }
        }

        if (!privKeyJwkStr || !pubKeyJwkStr || forceNew) {
          try {
            localStorage.removeItem(`e2ee_force_new_key_${session.user.id}`);
            const keyPair = await generateEcdhKeyPair();
            const privJwk = await exportPrivateKey(keyPair.privateKey);
            const pubJwk = await exportPublicKey(keyPair.publicKey);
            privKeyJwkStr = JSON.stringify(privJwk);
            pubKeyJwkStr = JSON.stringify(pubJwk);
            keyStore.setItem(`e2ee_private_key_${session.user.id}`, privKeyJwkStr);
            keyStore.setItem(`e2ee_public_key_${session.user.id}`, pubKeyJwkStr);
          } catch (_err) {}
        }
        pubKeyStr = pubKeyJwkStr || pubKeyStr;

        if (!encryptedPrivKey) {
            setShowPinSetupPrompt(true);
        }

        const metadata = session.user.user_metadata || {}
        const fallbackUsername = metadata.username || session.user.email.split('@')[0]
        const fallbackTag = `${normalizeProfileBaseName(fallbackUsername) || 'user'}#${generateSecureRandomNumber(1000, 9999)}`
        const profilePayload = {
          username: existingProfile?.username || fallbackUsername,
          unique_tag: existingProfile?.unique_tag || metadata.unique_tag || fallbackTag,
          avatar_url: existingProfile?.avatar_url || metadata.avatar_url || null,
          banner_url: existingProfile?.banner_url || metadata.banner_url || null,
          bio: existingProfile?.bio || metadata.bio || null,
          pronouns: existingProfile?.pronouns || metadata.pronouns || null
        }
        setProfileOverride(prev => ({ ...prev, ...profilePayload }))
        localStorage.setItem(profileCacheKey, JSON.stringify(profilePayload))
        if (existingProfile) {
          const { error: updateProfileError } = await supabase.from('profiles').update({ public_key: pubKeyStr }).eq('id', session.user.id)
          if (updateProfileError) console.warn('Profile key sync failed', updateProfileError.message)
        } else {
          const { error: insertProfileError } = await supabase.from('profiles').insert({ id: session.user.id, ...profilePayload, public_key: pubKeyStr })
          if (insertProfileError) console.warn('Profile creation failed', insertProfileError.message)
        }
      }
    }
    
    const fetchRelationships = async () => {
      const [{ data: outboundBlocks }, { data: inboundBlocks }] = await Promise.all([
        supabase.from('user_relationships').select('blocked_id').eq('blocker_id', session.user.id),
        supabase.from('user_relationships').select('blocker_id').eq('blocked_id', session.user.id)
      ])
      if (outboundBlocks) setBlockedUsers(outboundBlocks.map(r => r.blocked_id))
      if (inboundBlocks) setBlockedByUsers(inboundBlocks.map(r => r.blocker_id))
    }

    syncProfile()
    fetchRelationships()
    fetchServers()
    fetchDms()
    fetchFriendRequests()
    fetchAcceptedFriends()
    
    const presenceChannel = supabase.channel('global-presence')
    presenceChannelRef.current = presenceChannel
    
    presenceChannel.on('presence', { event: 'sync' }, () => {
      const state = presenceChannel.presenceState()
      const presences = Object.values(state).flatMap(presenceList => presenceList)
      const activeUserIds = presences.map(presence => presence.user_id).filter(Boolean)
      const nextPresence = {}
      for (const presence of presences) {
        if (!presence.user_id) continue
        const status = ['online', 'idle', 'dnd'].includes(presence.status) ? presence.status : 'online'
        nextPresence[presence.user_id] = { status, online_at: presence.online_at || null, status_text: cleanStatusNote(presence.status_text) }
      }
      setOnlineUsers([...new Set(activeUserIds)])
      setUserPresence(nextPresence)
    }).subscribe(async (status) => {
      if (status === 'SUBSCRIBED') await presenceChannel.track({ user_id: session.user.id, status: userStatus, status_text: statusText, online_at: new Date().toISOString() })
    })
    
    /* Every database change meant for this user arrives on one private topic,
       sent by triggers (20261103155000_broadcast_realtime.sql). postgres_changes
       made Realtime poll the WAL nonstop, which drained the Disk IO budget. */
    const userChannel = supabase.channel(`user:${session.user.id}`, { config: { private: true } })
      .on('broadcast', { event: '*' }, ({ event, payload }) => emitRealtime(event, payload))
      .subscribe()

    const offListeners = [
      onRealtime('friendships', () => {
        fetchFriendRequests();
        fetchAcceptedFriends();
        fetchDms();
      }),
      onRealtime('dm_members', () => fetchDms()),
      onRealtime('user_relationships', fetchRelationships)
    ]

    return () => {
      presenceChannelRef.current = null;
      supabase.removeChannel(presenceChannel);
      supabase.removeChannel(userChannel);
      offListeners.forEach(off => off());
    }
  }, [session])

  /* Sidebar ordering and unread dots for DMs that are not open. The trigger
     sends dm_activity to every member of the room, so only rooms already in
     `dms` are handled; a new room arrives through dm_members first. */
  useEffect(() => onRealtime('dm_activity', (message) => {
    const roomId = message.dm_room_id
    if (!dmsRef.current.some(dm => dm.dm_room_id === roomId)) return
    // Chimaera-only rows are placeholders Messapp cannot read: no sound, toast or unread dot.
    if (message.chimaera_only) return
    const messageAt = message.created_at || new Date().toISOString();
    const isOwnMessage = message.profile_id === session.user.id;
    const isOpenRoom = activeDmRef.current?.dm_room_id === roomId;
    if (!isOwnMessage && !isOpenRoom) {
      audioSys.playMessageReceived()
      triggerInteractionFeedback('message-received')
    }
    const sender = dmsRef.current.find(dm => dm.dm_room_id === roomId)?.profiles
    notifyDesktop({
      title: sender?.display_name || sender?.username || 'New message',
      body: 'Sent you a message',
      isOwnMessage,
      isOpenRoom
    }).catch(error => debug.warn('DESKTOP_NOTIFY', { error: error?.message }))
    setDms(current => {
      const next = current.map(dm => dm.dm_room_id === roomId ? {
        ...dm,
        last_message_at: messageAt,
        last_message_profile_id: message.profile_id,
        last_read_at: dm.last_read_at,
        is_unread: !isOwnMessage && !isOpenRoom
      } : dm)
      return sortDmsByLastMessage(next)
    })
  }), [session.user.id])

  /* Unread dots for channels of the open server that are not the open channel.
     The trigger sends channel_activity only to members who can see the channel
     and never to the sender; channels of other servers are ignored here. */
  const serverChannelIdsKey = useMemo(
    () => serverCategories
      .flatMap(category => category.channels || [])
      .filter(channel => channel.type !== 'voice')
      .map(channel => channel.id)
      .sort()
      .join(','),
    [serverCategories]
  )

  useEffect(() => {
    if (!serverChannelIdsKey) return
    const channelIds = new Set(serverChannelIdsKey.split(','))
    return onRealtime('channel_activity', (message) => {
      const channelId = message.channel_id
      if (!channelIds.has(channelId) || message.profile_id === session.user.id) return
      if (activeChannelRef.current?.id === channelId) return
      setUnreadChannelIds(current => current.includes(channelId) ? current : [...current, channelId])
    })
  }, [serverChannelIdsKey, session.user.id])

  useEffect(() => {
    if (!presenceChannelRef.current) return
    void presenceChannelRef.current.track({ user_id: session.user.id, status: userStatus, status_text: statusText, online_at: new Date().toISOString() })
  }, [session.user.id, userStatus, statusText])

  useEffect(() => onRealtime('dm_rooms', (room) => {
    const roomUpdate = {
      theme_color: room.theme_color,
      theme_id: room.theme_id,
      wallpaper: room.wallpaper
    }
    setDms(current => current.map(dm => dm.dm_room_id === room.id
      ? { ...dm, dm_rooms: { ...(dm.dm_rooms || {}), ...roomUpdate } }
      : dm
    ))
    setActiveDm(current => current?.dm_room_id === room.id
      ? { ...current, dm_rooms: { ...(current.dm_rooms || {}), ...roomUpdate } }
      : current
    )
  }), [])

  useEffect(() => onRealtime('servers', (row) => {
    setServers(current => current.map(server => (
      server.id === row.id ? { ...server, ...row } : server
    )))
    setActiveServer(current => (
      current?.id === row.id ? { ...current, ...row } : current
    ))
  }), [])

  const fetchFriendRequests = async () => {
    const { data } = await supabase.from('friendships').select('id, sender_id, created_at, profiles!fk_sender(username, avatar_url, unique_tag, banner_url, bio, pronouns, public_key)').eq('receiver_id', session.user.id).eq('status', 'pending')
    if (data) setFriendRequests(data)
  }

  const fetchAcceptedFriends = async () => {
    const { data } = await supabase
      .from('friendships')
      .select('id, sender_id, receiver_id, sender:profiles!fk_sender(id, username, avatar_url, unique_tag, banner_url, bio, pronouns, public_key), receiver:profiles!fk_receiver(id, username, avatar_url, unique_tag, banner_url, bio, pronouns, public_key)')
      .or(`sender_id.eq.${session.user.id},receiver_id.eq.${session.user.id}`)
      .eq('status', 'accepted')

    if (data) {
      setAcceptedFriends(data.map(item => item.sender_id === session.user.id ? item.receiver : item.sender).filter(Boolean))
    }
  }

  const handleAcceptRequest = async (request) => {
    if (acceptingRefs.current.has(request.id)) return;
    acceptingRefs.current.add(request.id);
    try {
      const { data: check } = await supabase.from('friendships').select('status').eq('id', request.id).single()
      if (check?.status === 'accepted') return;

      const { error } = await supabase.from('friendships').update({ status: 'accepted' }).eq('id', request.id)
      if (error) throw error

      await Promise.all([fetchFriendRequests(), fetchAcceptedFriends(), fetchDms()])
      const targetProfile = { ...request.profiles, id: request.sender_id }
      toast.success(t => (
        <button
          type="button"
          className="text-left"
          onClick={() => {
            toast.dismiss(t.id)
            void createOrOpenDm({ dm_room_id: null, profiles: targetProfile, is_new_chat: true })
          }}
        >
          Friend request accepted from <strong>{targetProfile.username || 'your friend'}</strong>. Click to start chatting.
        </button>
      ), { duration: 7000 })
    } catch { toast.error("Failed to accept request.") }
    finally { acceptingRefs.current.delete(request.id); }
  }

  const handleDeclineRequest = async (requestId) => {
    try {
      await supabase.from('friendships').delete().eq('id', requestId)
      fetchFriendRequests()
    } catch { toast.error("Failed to decline request.") }
  }

  const closeRightSidebar = () => {
    setShowRightSidebar(false)
    setSearchQuery('')
    setRightSidebarPref(false)
  }

  shortcutHandlersRef.current = {
    overlayOpen: () => showQuickSwitcher || showAddFriend || showShortcuts,
    // Ctrl+F opens conversation search, focusing it if the panel is already up.
    openSearch: () => {
      if (!isChatActive) return false
      if (showRightSidebar && rightTab === 'search') document.getElementById('conversation-search-input')?.focus()
      else { setShowRightSidebar(true); setRightTab('search') }
      return true
    },
  }

  const toggleRightSidebar = (tab) => {
    if (showRightSidebar && rightTab === tab) {
      closeRightSidebar()
    } else { 
      setShowRightSidebar(true); 
      setRightTab(tab); 
      setRightSidebarPref(tab === 'info')
    }
  }

  /* The app bar's only back affordance, and the Android back button's. Server
     channels return to the channel list they were opened from; DMs return to
     the chat list. */
  const handleBack = () => {
    if (view === 'server') {
      setActiveChannel(null)
      setView('home')
      setHomeTab('servers')
    } else {
      selectDm(null)
    }
    closeRightSidebar()
  }

  handleBackRef.current = handleBack

  /* Stored feed rows (see src/lib/notifications.js for the kinds). Any change
     for this user refetches the newest page; a missing table (not yet
     deployed) just leaves the feed empty.
     ponytail: newest 50, no paging. */
  const [notificationFeed, setNotificationFeed] = useState([])
  /* Invites: `invitePreview` is an invite being looked at ({ code, voiceChannelId,
     voiceChannelName }); `inviteTarget` is the server (and voice channel) being
     invited to. An invite link the app was opened on starts as a preview. */
  const [invitePreview, setInvitePreview] = useState(() => (initialInviteCode ? { code: initialInviteCode } : null))
  const [inviteTarget, setInviteTarget] = useState(null)
  const [pendingVoiceJoinId, setPendingVoiceJoinId] = useState(null)
  const [pendingFirstChannelServerId, setPendingFirstChannelServerId] = useState(null)
  const announceInviteRef = useRef(null)
  // allFriends is derived further down; the live invite toast reads it through this.
  const allFriendsRef = useRef([])
  const fetchNotificationFeed = useCallback(async () => {
    const { data, error } = await supabase
      .from('notifications')
      .select('id, kind, created_at, read_at, message_id, channel_id, dm_room_id, server_id, data, actor:profiles!notifications_actor_id_fkey(id, username, avatar_url, unique_tag), message:messages(content, created_at, is_deleted, thread_root_id), channel:channels(name, categories(server_id))')
      .eq('recipient_id', session.user.id)
      .order('created_at', { ascending: false })
      .limit(50)
    if (error) return debug.warn('SUPABASE_ERROR', { operation: 'notification-feed', code: error.code })
    setNotificationFeed(data || [])
  }, [session.user.id])
  useEffect(() => {
    void fetchNotificationFeed()
    return onRealtime('notifications', (change) => {
      void fetchNotificationFeed()
      if (change.type === 'INSERT') announceInviteRef.current?.(change.new)
    })
  }, [fetchNotificationFeed, session.user.id])
  /* Read state is per row: a click reads that row, "Mark all read" reads the
     rest. Optimistic; the realtime refetch corrects a failed write. */
  const markNotificationsRead = (ids) => {
    const readAt = new Date().toISOString()
    setNotificationFeed(current => current.map(row => (row.read_at || (ids && !ids.includes(row.id)) ? row : { ...row, read_at: readAt })))
    let query = supabase.from('notifications').update({ read_at: readAt }).eq('recipient_id', session.user.id).is('read_at', null)
    if (ids) query = query.in('id', ids)
    void query.then(({ error }) => { if (error) debug.warn('SUPABASE_ERROR', { operation: 'notification-read', code: error.code }) })
  }
  const markAllNotificationsRead = () => markNotificationsRead(null)
  // `ids` null clears every read row; unread rows are never removed unseen.
  const dismissNotifications = (ids) => {
    setNotificationFeed(current => current.filter(row => (ids ? !ids.includes(row.id) : !row.read_at)))
    let query = supabase.from('notifications').delete().eq('recipient_id', session.user.id)
    query = ids ? query.in('id', ids) : query.not('read_at', 'is', null)
    void query.then(({ error }) => {
      if (error) {
        debug.warn('SUPABASE_ERROR', { operation: 'notification-dismiss', code: error.code })
        void fetchNotificationFeed()
      }
    })
  }
  const openNotification = (row) => {
    if (!row.read_at) markNotificationsRead([row.id])
    if (row.message?.is_deleted) return toast.error('That message was deleted.')
    const action = notificationAction(row)
    if (action?.type === 'jump') return selectSearchResultRef.current?.(action.target)
    if (action?.type === 'dm') {
      const dm = dms.find(item => item.dm_room_id === action.dmRoomId || item.profiles?.id === action.profile.id)
      if (!dm) return void createOrOpenDm({ profiles: action.profile })
      setView('home')
      setActiveChannel(null)
      return selectDm(dm)
    }
    if (action?.type === 'invite') {
      return setInvitePreview({ code: action.code, voiceChannelId: action.voiceChannelId, voiceChannelName: action.voiceChannelName })
    }
    if (action?.type === 'server') {
      const server = servers.find(item => item.id === action.serverId)
      if (!server) return toast.error('That server is no longer available.')
      setActiveServer(server)
      setView('server')
      setActiveDm(null)
    }
  }

  /* After joining from an invite (or opening one for a server you are already
     in): open the server, and for a voice invite join its channel once the
     channel list has loaded. */
  const handleInviteJoined = async (server, voiceChannelId) => {
    setInvitePreview(null)
    // Open the server at once; the server list refresh runs beside the channel load.
    setHomeTab('servers')
    setView('home')
    setActiveDm(null)
    setActiveChannel(null)
    setActiveServer(server)
    if (voiceChannelId) setPendingVoiceJoinId(voiceChannelId)
    else setPendingFirstChannelServerId(server.id)
    void fetchServers()
  }
  useEffect(() => {
    if (!pendingVoiceJoinId) return
    const channel = serverCategories.flatMap(category => category.channels || []).find(item => item.id === pendingVoiceJoinId)
    if (!channel) return
    setPendingVoiceJoinId(null)
    selectChannel(channel)
  }, [pendingVoiceJoinId, serverCategories, selectChannel])
  // After joining or creating a server, land in its first text channel (usually #general).
  useEffect(() => {
    if (!pendingFirstChannelServerId || activeServer?.id !== pendingFirstChannelServerId || serverChannelsLoading) return
    // The list still holds the previous server's channels for a render after the switch.
    const loaded = serverCategories.filter(category => category.server_id === pendingFirstChannelServerId)
    const channels = loaded.flatMap(category => category.channels || [])
    if (!channels.length) return
    setPendingFirstChannelServerId(null)
    const first = channels.find(item => item.type !== 'voice')
    if (first) selectChannel(first)
  }, [pendingFirstChannelServerId, activeServer?.id, serverChannelsLoading, serverCategories, selectChannel])

  // Invite cards in chat ask for the preview through a window event.
  useEffect(() => {
    const onOpenInvite = event => { if (event.detail?.code) setInvitePreview({ code: event.detail.code }) }
    window.addEventListener(OPEN_INVITE_EVENT, onOpenInvite)
    return () => window.removeEventListener(OPEN_INVITE_EVENT, onOpenInvite)
  }, [])

  // messapp://invite/ links clicked outside the desktop app.
  useEffect(() => listenForInviteLinks(code => setInvitePreview({ code })), [])

  /* A new invite arriving live gets a toast with Join, and a native
     notification on desktop when the window is in the background. */
  announceInviteRef.current = (row) => {
    if (row?.kind !== 'server_invite' && row?.kind !== 'voice_invite') return
    const data = row.data || {}
    const sender = allFriendsRef.current.find(friend => friend.id === row.actor_id)?.username || 'A friend'
    const text = row.kind === 'voice_invite'
      ? `${sender} invited you to voice in ${data.server_name || 'a server'}`
      : `${sender} invited you to ${data.server_name || 'a server'}`
    const open = () => setInvitePreview({
      code: data.code,
      voiceChannelId: row.kind === 'voice_invite' ? data.channel_id || null : null,
      voiceChannelName: row.kind === 'voice_invite' ? data.channel_name || null : null
    })
    toast(t => (
      <span className="flex items-center gap-3">
        <span className="min-w-0 flex-1">{text}</span>
        <button type="button" onClick={() => { toast.dismiss(t.id); open() }} className="shrink-0 rounded-md bg-[var(--app-accent)] px-3 py-1.5 type-label font-semibold text-[var(--accent-contrast)]">View</button>
      </span>
    ), { duration: 10000 })
    void notifyDesktop({ title: 'Messapp', body: text, isOwnMessage: false, isOpenRoom: false })
  }

  /* The bottom bar badge. Same derivation the notifications tab renders, so
     the count and the list can never disagree. */
  const notificationCount = useMemo(
    () => countUnreadNotifications(buildNotifications({ friendRequests, feed: notificationFeed })),
    [friendRequests, notificationFeed]
  )

  const handleConversationThemeChange = async (requestedThemeId) => {
    const themeId = normalizeConversationThemeId(requestedThemeId)
    const accent = getConversationTheme(themeId, appThemeMode).palette.accent

    if (view === 'home' && activeDm) {
      const previousDm = activeDm
      const updatedDm = {
        ...activeDm,
        dm_rooms: { ...(activeDm.dm_rooms || {}), theme_id: themeId, theme_color: accent }
      }
      setActiveDm(updatedDm)
      setDms(current => current.map(dm => dm.dm_room_id === activeDm.dm_room_id ? updatedDm : dm))
      const themeUpdate = conversationThemeSchemaAvailableRef.current !== false
        ? { theme_id: themeId, theme_color: accent }
        : { theme_color: accent }
      let { error } = await supabase
        .from('dm_rooms')
        .update(themeUpdate)
        .eq('id', activeDm.dm_room_id)
      if (themeUpdate.theme_id && isConversationThemeSchemaError(error)) {
        conversationThemeSchemaAvailableRef.current = false
        setConversationThemeSchemaAvailable(false)
        ;({ error } = await supabase
          .from('dm_rooms')
          .update({ theme_color: accent })
          .eq('id', activeDm.dm_room_id))
      } else if (themeUpdate.theme_id && !error) {
        conversationThemeSchemaAvailableRef.current = true
        setConversationThemeSchemaAvailable(true)
      }
      if (error) {
        setActiveDm(previousDm)
        setDms(current => current.map(dm => dm.dm_room_id === previousDm.dm_room_id ? previousDm : dm))
        toast.error('Could not update this chat theme.')
      }
      return
    }

    if (view !== 'server' || !activeServer?.id) return
    if (!canManageActiveServer) {
      toast.error('Only server admins can change the server theme.')
      return
    }
    if (conversationThemeSchemaAvailableRef.current === false) {
      toast.error('Server themes need the pending database update.')
      return
    }

    const previousServer = activeServer
    const updatedServer = { ...activeServer, theme_id: themeId }
    setActiveServer(updatedServer)
    setServers(current => current.map(server => server.id === activeServer.id ? updatedServer : server))
    const { error } = await supabase.from('servers').update({ theme_id: themeId }).eq('id', activeServer.id)
    if (error) {
      setActiveServer(previousServer)
      setServers(current => current.map(server => server.id === previousServer.id ? previousServer : server))
      if (isConversationThemeSchemaError(error)) {
        conversationThemeSchemaAvailableRef.current = false
        setConversationThemeSchemaAvailable(false)
        toast.error('Server themes need the pending database update.')
      } else {
        toast.error('Could not update the server theme.')
      }
    } else {
      conversationThemeSchemaAvailableRef.current = true
      setConversationThemeSchemaAvailable(true)
    }
  }

  const removeOwnedCustomWallpaper = async (value) => {
    const path = getCustomWallpaperPath(value)
    if (!path || !path.startsWith(`${session.user.id}/`)) return
    const { error } = await supabase.storage.from('chat-attachments').remove([path])
    if (error) console.warn('[CHAT_WALLPAPER]', { operation: 'remove', code: error.code, message: error.message })
  }

  const saveLocalServerWallpaper = (serverId, wallpaperValue) => {
    setLocalServerWallpapers(current => {
      const next = { ...current, [serverId]: wallpaperValue }
      writeServerWallpaperCache(serverWallpaperCacheKey, next)
      return next
    })
  }

  const persistWallpaperChange = async (wallpaperValue, targetDm = activeDm) => {
    if (view === 'server' && activeServer?.id) {
      if (!canManageActiveServer) {
        toast.error('Only server admins can change the server wallpaper.')
        return false
      }
      const previousServer = activeServer
      const updatedServer = { ...activeServer, wallpaper: wallpaperValue }
      setActiveServer(updatedServer)
      setServers(current => current.map(server => server.id === activeServer.id ? updatedServer : server))
      if (serverWallpaperSchemaAvailableRef.current === false) {
        saveLocalServerWallpaper(activeServer.id, wallpaperValue)
        return true
      }
      const { error } = await supabase.from('servers').update({ wallpaper: wallpaperValue }).eq('id', activeServer.id)
      if (error) {
        if (isConversationThemeSchemaError(error)) {
          serverWallpaperSchemaAvailableRef.current = false
          setServerWallpaperSchemaAvailable(false)
          saveLocalServerWallpaper(activeServer.id, wallpaperValue)
          return true
        } else {
          setActiveServer(current => current?.id === previousServer.id ? previousServer : current)
          setServers(current => current.map(server => server.id === previousServer.id ? previousServer : server))
          toast.error('Could not update the server wallpaper.')
        }
        return false
      }
      serverWallpaperSchemaAvailableRef.current = true
      setServerWallpaperSchemaAvailable(true)
      return true
    }

    if (!targetDm?.dm_room_id) return false
    const previousDm = targetDm
    const previousWallpaper = previousDm.dm_rooms?.wallpaper
    const updatedDm = { ...targetDm, dm_rooms: { ...(targetDm.dm_rooms || {}), wallpaper: wallpaperValue } }
    setActiveDm(current => current?.dm_room_id === targetDm.dm_room_id ? updatedDm : current)
    setDms(current => current.map(dm => dm.dm_room_id === targetDm.dm_room_id ? updatedDm : dm))
    const { error } = await supabase.from('dm_rooms').update({ wallpaper: wallpaperValue }).eq('id', targetDm.dm_room_id)
    if (error) {
      setActiveDm(current => (
        current?.dm_room_id === previousDm.dm_room_id && current.dm_rooms?.wallpaper === wallpaperValue
          ? previousDm
          : current
      ))
      setDms(current => current.map(dm => (
        dm.dm_room_id === previousDm.dm_room_id && dm.dm_rooms?.wallpaper === wallpaperValue ? previousDm : dm
      )))
      toast.error('Could not update this chat wallpaper.')
      return false
    }
    if (previousWallpaper !== wallpaperValue) await removeOwnedCustomWallpaper(previousWallpaper)
    return true
  }

  const handleWallpaperChange = async (wallpaperId) => {
    await persistWallpaperChange(normalizeChatWallpaper(wallpaperId))
  }

  const handleCustomWallpaperUpload = async (file) => {
    if (!activeDm?.dm_room_id || !file || customWallpaperBusy) return
    const targetDm = activeDm
    setCustomWallpaperBusy(true)
    let uploadedPath = ''
    try {
      validateCustomWallpaperFile(file)
      // Dynamic: the compressor is ~50 kB and only runs on an actual upload.
      const { default: imageCompression } = await import('browser-image-compression')
      const compressed = await imageCompression(file, {
        maxSizeMB: 1.5,
        maxWidthOrHeight: 2048,
        useWebWorker: true,
        initialQuality: 0.86
      })
      const contentType = compressed.type || file.type
      const extension = getWallpaperFileExtension(contentType)
      uploadedPath = `${session.user.id}/${targetDm.dm_room_id}/wallpaper-${crypto.randomUUID()}.${extension}`
      const { error: uploadError } = await supabase.storage
        .from('chat-attachments')
        .upload(uploadedPath, compressed, { contentType, upsert: false })
      if (uploadError) throw uploadError
      const saved = await persistWallpaperChange(`${CUSTOM_WALLPAPER_PREFIX}${uploadedPath}`, targetDm)
      if (!saved) {
        await supabase.storage.from('chat-attachments').remove([uploadedPath])
        return
      }
      toast.success('Custom wallpaper applied.')
    } catch (error) {
      if (uploadedPath) await supabase.storage.from('chat-attachments').remove([uploadedPath])
      toast.error(error?.message || 'Could not upload this wallpaper.')
    } finally {
      setCustomWallpaperBusy(false)
    }
  }

  const executeConfirmAction = async () => {
    if (!confirmAction) return;
    const { type, profile } = confirmAction;
    
    try {
      if (type === 'block') { 
        const { error } = await supabase.from('user_relationships').insert([{ blocker_id: session.user.id, blocked_id: profile.id }])
        if (error) throw error
        setBlockedUsers(prev => [...prev, profile.id]); 
        toast.error(`Blocked ${profile.username}`, { icon: '🚫' }); 
      } 
      else if (type === 'unblock') { 
        const { error } = await supabase.from('user_relationships').delete().match({ blocker_id: session.user.id, blocked_id: profile.id })
        if (error) throw error
        setBlockedUsers(prev => prev.filter(id => id !== profile.id)); 
        toast.success(`Unblocked ${profile.username}`); 
      } 
      else if (type === 'restrict') { 
        setRestrictedUsers(prev => [...prev, profile.id]); 
        toast.success(`Restricted ${profile.username}`, { icon: '🤫' }); 
      } 
      else if (type === 'unrestrict') { 
        setRestrictedUsers(prev => prev.filter(id => id !== profile.id)); 
        toast.success(`Unrestricted ${profile.username}`); 
      }
      else if (type === 'delete_dm') {
        const { error } = await supabase.from('dm_members').delete().match({ dm_room_id: confirmAction.dm_room_id, profile_id: session.user.id });
        if (error) throw error;

        setDms(prev => prev.filter(dm => dm.dm_room_id !== confirmAction.dm_room_id));
        if (activeDm?.dm_room_id === confirmAction.dm_room_id) {
          setActiveDm(null);
          setView('home');
          setShowRightSidebar(false);
        }
        toast.success("Conversation removed from your list");
      }
    } catch (_err) {
      toast.error("Failed to update user status or delete chat")
    }
    setConfirmAction(null);
  }

  const fetchServers = () => {
    if (serversFetchRef.current) return serversFetchRef.current
    if (servers.length === 0) setServersLoading(true)
    const request = (async () => {
      const { data } = await supabase.from('servers').select('*, server_members!inner(*)').eq('server_members.profile_id', session.user.id)
      if (data) {
        if (data.length > 0) {
          const hasConversationThemes = Object.hasOwn(data[0], 'theme_id')
          conversationThemeSchemaAvailableRef.current = hasConversationThemes
          setConversationThemeSchemaAvailable(hasConversationThemes)
          const hasServerWallpapers = Object.hasOwn(data[0], 'wallpaper')
          serverWallpaperSchemaAvailableRef.current = hasServerWallpapers
          setServerWallpaperSchemaAvailable(hasServerWallpapers)
        }
        setServers(data)
        writeNavigationCache(serverListCacheKey, data)
      }
      return data || []
    })()
    serversFetchRef.current = request
    return request.finally(() => {
      if (serversFetchRef.current === request) serversFetchRef.current = null
      setServersLoading(false)
    })
  }

  useEffect(() => {
    if (!activeServer?.id) {
      setServerMembers([])
      return
    }

    // Show the cache at once, then refetch: nothing broadcasts joins, so a cache-only
    // hit hid members who joined since (empty private-channel picker).
    const cachedMembers = serverMembersCacheRef.current.get(activeServer.id)
    if (cachedMembers) setServerMembers(cachedMembers)

    let active = true
    selectServerMembers(activeServer.id)
      .then(({ data, error }) => {
        if (error) {
          console.warn('[SERVER_MEMBERS]', { operation: 'load', code: error.code, message: error.message })
          if (active) setServerMembers(cachedMembers || [])
          return
        }
        const members = data || []
        serverMembersCacheRef.current.set(activeServer.id, members)
        if (active) setServerMembers(members)
      })
    return () => { active = false }
  }, [activeServer?.id])

  const refreshActiveServerMembers = useCallback(async () => {
    if (!activeServer?.id) return []
    const { data, error } = await selectServerMembers(activeServer.id)
    if (error) throw error
    const members = data || []
    serverMembersCacheRef.current.set(activeServer.id, members)
    setServerMembers(members)
    return members
  }, [activeServer?.id])

  const fetchServerChannels = useCallback(async (serverId = activeServer?.id) => {
    const requestId = serverChannelsRequestRef.current + 1
    serverChannelsRequestRef.current = requestId
    if (!serverId) {
      setServerChannelsLoading(false)
      setServerCategories([])
      setUnreadChannelIds([])
      setActiveChannel(null)
      return []
    }

    setServerChannelsLoading(true)
    try {
      /* One parallel round trip: channels filter on their category's server
         through the join, so they no longer wait for the category ids. Missing
         permission tables (migration not deployed yet) fall back to the old
         is_private column instead of failing the whole list. */
      const [categoriesResult, channelsResult, rolesResult, memberRolesResult, overwritesResult] = await Promise.all([
        supabase.from('categories').select('id, name, position, server_id').eq('server_id', serverId).order('position', { ascending: true, nullsFirst: false }),
        supabase.from('channels').select('*, categories!inner(server_id)').eq('categories.server_id', serverId).order('position', { ascending: true, nullsFirst: false }),
        supabase.from('server_roles').select('*').eq('server_id', serverId).order('position', { ascending: true }),
        supabase.from('server_member_roles').select('role_id, profile_id').eq('server_id', serverId),
        supabase.from('permission_overwrites').select('*').eq('server_id', serverId)
      ])
      if (categoriesResult.error) throw categoriesResult.error
      if (channelsResult.error) throw channelsResult.error
      const categories = categoriesResult.data
      const channels = (channelsResult.data || []).map(({ categories: _joined, ...channel }) => channel)
      const overwrites = overwritesResult.error ? null : overwritesResult.data || []
      serverPermissionsAvailable.current = Boolean(overwrites)

      const channelsByCategory = new Map()
      for (const rawChannel of channels || []) {
        // is_private is recomputed from the overwrites so every reader of it stays as is.
        const channel = overwrites ? { ...rawChannel, is_private: isChannelPrivate(rawChannel, overwrites) } : rawChannel
        const items = channelsByCategory.get(channel.category_id) || []
        items.push(channel)
        channelsByCategory.set(channel.category_id, items)
      }

      const nextCategories = (categories || []).map(category => ({
        ...category,
        channels: channelsByCategory.get(category.id) || []
      }))
      const nextChannels = nextCategories.flatMap(category => category.channels)

      /* Unread is `channels.last_message_at` (kept by a trigger) against this
         user's `channel_reads` row — the DM rule, minus the author check the DM
         list makes, because the trigger does not record who sent it. */
      const textChannelIds = nextChannels.filter(channel => channel.type !== 'voice').map(channel => channel.id)
      const { data: reads } = textChannelIds.length
        ? await supabase.from('channel_reads').select('channel_id, last_read_at').eq('profile_id', session.user.id).in('channel_id', textChannelIds)
        : { data: [] }
      const readByChannel = new Map((reads || []).map(item => [item.channel_id, item.last_read_at]))
      const nextUnread = nextChannels
        .filter(channel => {
          if (channel.type === 'voice' || !channel.last_message_at) return false
          const lastReadAt = readByChannel.get(channel.id)
          return !lastReadAt || new Date(channel.last_message_at) > new Date(lastReadAt)
        })
        .map(channel => channel.id)

      if (serverChannelsRequestRef.current !== requestId) return []
      setUnreadChannelIds(nextUnread)
      setServerCategories(nextCategories)
      setServerPermissions({
        roles: rolesResult.data || [],
        memberRoles: memberRolesResult.data || [],
        overwrites: overwrites || []
      })
      /* Swap in the freshly read row rather than keeping the held object, so a
         rename lands and a channel opened by id alone fills itself in. */
      setActiveChannel(current => (current && nextChannels.find(channel => channel.id === current.id)) || null)
      setServerChannelsLoading(false)
      return nextCategories
    } catch (_err) {
      if (serverChannelsRequestRef.current !== requestId) return []
      setServerCategories([])
      setUnreadChannelIds([])
      setActiveChannel(null)
      setServerChannelsLoading(false)
      return []
    }
  }, [activeServer?.id])

  /* `access` makes it private: { roleIds, profileIds } allowed in, everyone
     else kept out. Without it the channel syncs with its category. */
  const handleCreateChannel = async ({ name, type, category_id, server_id, access = null }) => {
    const cleanName = name.trim()
    const serverId = server_id || activeServer?.id
    if (!cleanName || !serverId || serverId !== activeServer?.id || !category_id) return null
    if (!canManageServer(activeServer, session.user.id)) throw new Error('Only server admins can add channels.')
    const channelType = type === 'voice' ? 'voice' : 'text'

    const { data: lastChannel, error: positionError } = await supabase
      .from('channels')
      .select('position')
      .eq('category_id', category_id)
      .order('position', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle()

    if (positionError) throw positionError

    /* No insert ... returning: reading the new row back in the insert's own
       snapshot is what failed under the private-channel read policy. */
    const id = crypto.randomUUID()
    const { error: insertError } = await supabase
      .from('channels')
      .insert({
        id,
        category_id,
        name: cleanName,
        type: channelType,
        position: Number.isFinite(lastChannel?.position) ? lastChannel.position + 1 : 0,
        // Synced unless private; the column only exists once server_roles is deployed.
        ...(access || serverPermissionsAvailable.current ? { sync_permissions: !access } : null)
      })

    if (insertError) throw insertError
    if (access) await insertOverwrites(privateOverwriteRows({ channel_id: id }, access))

    const categories = await fetchServerChannels(serverId)
    const channel = categories.flatMap(category => category.channels).find(item => item.id === id) || { id, category_id, name: cleanName, type: channelType }
    selectChannel(channel)
    return channel
  }

  // server_id is overwritten by a trigger from the category or channel.
  const insertOverwrites = async (rows) => {
    if (!rows.length) return
    const { error } = await supabase.from('permission_overwrites').insert(rows.map(row => ({ ...row, server_id: activeServer.id })))
    if (error) throw error
  }

  const handleCreateCategory = async (name, access = null) => {
    const cleanName = name.trim()
    const serverId = activeServer?.id
    if (!cleanName || !serverId) return null
    if (!canManageServer(activeServer, session.user.id)) throw new Error('Only server admins can add categories.')

    const { data: lastCategory, error: positionError } = await supabase
      .from('categories')
      .select('position')
      .eq('server_id', serverId)
      .order('position', { ascending: false, nullsFirst: false })
      .limit(1)
      .maybeSingle()

    if (positionError) throw positionError

    const id = crypto.randomUUID()
    const { error: insertError } = await supabase
      .from('categories')
      .insert({
        id,
        server_id: serverId,
        name: cleanName,
        position: Number.isFinite(lastCategory?.position) ? lastCategory.position + 1 : 0
      })

    if (insertError) throw insertError
    if (access) await insertOverwrites(privateOverwriteRows({ category_id: id }, access))

    await fetchServerChannels(serverId)
    return { id, server_id: serverId, name: cleanName }
  }

  const handleUpdateCategory = async (categoryId, name) => {
    const cleanName = name.trim()
    if (!activeServer?.id || !categoryId || !cleanName) return null
    if (!canManageServer(activeServer, session.user.id)) throw new Error('Only server admins can edit categories.')
    const { data: category, error } = await supabase
      .from('categories')
      .update({ name: cleanName })
      .eq('id', categoryId)
      .eq('server_id', activeServer.id)
      .select()
      .single()
    if (error) throw error
    await fetchServerChannels(activeServer.id)
    return category
  }

  const handleDeleteCategory = async (categoryId) => {
    if (!activeServer?.id || !categoryId) return
    if (!canManageServer(activeServer, session.user.id)) throw new Error('Only server admins can delete categories.')
    const { error } = await supabase
      .from('categories')
      .delete()
      .eq('id', categoryId)
      .eq('server_id', activeServer.id)
    if (error) throw error
    const deletedCategory = serverCategories.find(category => category.id === categoryId)
    if (deletedCategory?.channels?.some(channel => channel.id === activeVoiceSession?.channelId)) leaveActiveVoice()
    await fetchServerChannels(activeServer.id)
  }

  const handleUpdateChannel = async (channelId, name) => {
    const cleanName = name.trim()
    if (!activeServer?.id || !channelId || !cleanName) return null
    if (!canManageServer(activeServer, session.user.id)) throw new Error('Only server admins can edit channels.')
    const { data: channel, error } = await supabase
      .from('channels')
      .update({ name: cleanName })
      .eq('id', channelId)
      .select()
      .single()
    if (error) throw error
    await fetchServerChannels(activeServer.id)
    setActiveChannel(current => current?.id === channel.id ? channel : current)
    return channel
  }

  const handleDeleteChannel = async (channelId) => {
    if (!activeServer?.id || !channelId) return
    if (!canManageServer(activeServer, session.user.id)) throw new Error('Only server admins can delete channels.')
    const { error } = await supabase
      .from('channels')
      .delete()
      .eq('id', channelId)
    if (error) throw error
    if (activeVoiceSession?.channelId === channelId) leaveActiveVoice()
    await fetchServerChannels(activeServer.id)
  }

  /* Both of these go through RPCs rather than deleting the rows directly. A
     PostgREST delete that RLS filters down to zero rows reports no error, so
     the raw version could not tell "left/deleted" from "silently refused" and
     reported success either way. The functions raise instead, and delete_server
     also queues the server's attachments for storage cleanup. */
  const handleLeaveServer = async (target = activeServer) => {
    if (!target?.id) return
    const { error } = await supabase.rpc('leave_server', { target_server_id: target.id })
    if (error) throw error
    setServers(current => current.filter(server => server.id !== target.id))
    if (activeVoiceSession?.serverId === target.id) leaveActiveVoice()
    if (activeServer?.id === target.id) {
      setActiveServer(null)
      setActiveChannel(null)
      setServerCategories([])
      setView('home')
    }
    await fetchServers()
  }

  const handleDeleteServer = async (target = activeServer) => {
    if (!target?.id) return
    const { error } = await supabase.rpc('delete_server', { target_server_id: target.id })
    if (error) throw error
    setServers(current => current.filter(server => server.id !== target.id))
    if (activeVoiceSession?.serverId === target.id) leaveActiveVoice()
    if (activeServer?.id === target.id) {
      setActiveServer(null)
      setActiveChannel(null)
      setServerCategories([])
      setView('home')
    }
    await fetchServers()
  }

  const fetchDms = () => {
    if (dmsFetchRef.current) return dmsFetchRef.current
    if (dms.length === 0) setDmsLoading(true)
    const request = (async () => {
    const { data: myRooms } = await supabase.from('dm_members').select('dm_room_id').eq('profile_id', session.user.id)
    if (!myRooms || myRooms.length === 0) {
      setDms([])
      writeNavigationCache(dmListCacheKey, [])
      return []
    }
    const roomIds = myRooms.map(r => r.dm_room_id)
    const latestMessagesPromise = Promise.resolve(supabase.from('messages').select('dm_room_id, profile_id, created_at').in('dm_room_id', roomIds).order('created_at', { ascending: false }).limit(Math.min(Math.max(roomIds.length * 2, 50), 500)))
    const readsPromise = Promise.resolve(supabase.from('dm_reads').select('dm_room_id, last_read_at').eq('profile_id', session.user.id).in('dm_room_id', roomIds))
    const selectDmMembers = (includeThemeId) => supabase
      .from('dm_members')
      .select(includeThemeId
        ? 'dm_room_id, dm_rooms (theme_color, theme_id, wallpaper), profiles!inner(id, username, avatar_url, unique_tag, banner_url, bio, pronouns, public_key)'
        : 'dm_room_id, dm_rooms (theme_color, wallpaper), profiles!inner(id, username, avatar_url, unique_tag, banner_url, bio, pronouns, public_key)')
      .in('dm_room_id', roomIds)
      .neq('profile_id', session.user.id)
    const requestedThemeId = conversationThemeSchemaAvailableRef.current !== false
    let otherMembersRes = await selectDmMembers(requestedThemeId)
    if (requestedThemeId && isConversationThemeSchemaError(otherMembersRes.error)) {
      conversationThemeSchemaAvailableRef.current = false
      setConversationThemeSchemaAvailable(false)
      otherMembersRes = await selectDmMembers(false)
    } else if (requestedThemeId && !otherMembersRes.error) {
      conversationThemeSchemaAvailableRef.current = true
      setConversationThemeSchemaAvailable(true)
    }
    const otherMembers = otherMembersRes.data

    if (otherMembers) {
      const basicByPeer = new Map()
      for (const dm of otherMembers) {
        if (!basicByPeer.has(dm.profiles.id)) basicByPeer.set(dm.profiles.id, { ...dm, last_message_at: null, last_message_profile_id: null, last_read_at: null, is_unread: false })
      }
      const basicDms = Array.from(basicByPeer.values())
      setDms(basicDms)
      setDmsLoading(false)
      writeNavigationCache(dmListCacheKey, basicDms)

      const [latestMessagesRes, readsRes] = await Promise.all([latestMessagesPromise, readsPromise])
      const latestByRoom = new Map()
      const readByRoom = new Map((readsRes.data || []).map(item => [item.dm_room_id, item.last_read_at]))
      for (const message of latestMessagesRes.data || []) {
        if (message.dm_room_id && !latestByRoom.has(message.dm_room_id)) latestByRoom.set(message.dm_room_id, message)
      }
      const roomEntries = otherMembers.map(item => {
        const latestMessage = latestByRoom.get(item.dm_room_id)
        const lastReadAt = readByRoom.get(item.dm_room_id) || null
        const lastMessageAt = latestMessage?.created_at || null
        const isUnread = Boolean(lastMessageAt && latestMessage?.profile_id !== session.user.id && (!lastReadAt || new Date(lastMessageAt) > new Date(lastReadAt)))
        return { ...item, last_message_at: lastMessageAt, last_message_profile_id: latestMessage?.profile_id || null, last_read_at: lastReadAt, is_unread: isUnread }
      })
      const uniqueByPeer = new Map()
      for (const dm of sortDmsByLastMessage(roomEntries)) {
        if (!uniqueByPeer.has(dm.profiles.id)) uniqueByPeer.set(dm.profiles.id, dm)
      }
      const nextDms = Array.from(uniqueByPeer.values())
      setDms(nextDms)
      writeNavigationCache(dmListCacheKey, nextDms)
      return nextDms
    }
    return []
    })()
    dmsFetchRef.current = request
    return request.finally(() => {
      if (dmsFetchRef.current === request) dmsFetchRef.current = null
      setDmsLoading(false)
    })
  }

  const createOrOpenDm = async (entry) => {
    const targetProfile = entry.profiles
    if (!targetProfile?.id || startingDmRefs.current.has(targetProfile.id)) return
    startingDmRefs.current.add(targetProfile.id)
    setStartingDmProfileId(targetProfile.id)
    try {
      const roomId = await getOrCreateDmRoom(targetProfile.id, supabase)
      const openedDm = dms.find(dm => dm.dm_room_id === roomId) || {
        dm_room_id: roomId,
        dm_rooms: entry.dm_rooms || { theme_color: '#f5f5f5', theme_id: 'mono', wallpaper: 'default' },
        profiles: targetProfile,
        last_message_at: entry.last_message_at || null,
        last_message_profile_id: entry.last_message_profile_id || null,
        last_read_at: entry.last_read_at || null,
        is_unread: false
      }
      setDms(current => sortDmsByLastMessage([openedDm, ...current.filter(dm => dm.dm_room_id !== roomId && dm.profiles.id !== targetProfile.id)]))
      setView('home')
      selectDm(openedDm)
      setShowQuickSwitcher(false)
      setQuickSwitcherQuery('')
      await fetchDms()
      toast.success(`Started chat with ${targetProfile.username}`)
    } catch (_err) {
      toast.error(getDmRoomErrorMessage(_err))
    } finally {
      startingDmRefs.current.delete(targetProfile.id)
      setStartingDmProfileId(current => current === targetProfile.id ? null : current)
    }
  }

  pushNavigationHandlerRef.current = async target => {
      if (!target || !pushNavigationMountedRef.current) return
      try {
        if (target.type === 'friend_request') {
          setView('home')
          setActiveDm(null)
          setHomeTab('notifs')
          await fetchFriendRequests()
          return
        }
        if (target.type === 'dm_message') {
          let dm = dms.find(item => item.dm_room_id === target.dmRoomId)
          if (!dm) {
            const nextDms = await fetchDms()
            dm = nextDms.find(item => item.dm_room_id === target.dmRoomId)
          }
          if (!pushNavigationMountedRef.current) return
          if (!dm) throw new Error('DM is not available to the signed-in user')
          setView('home')
          selectDm(dm)
          return
        }

        let server = servers.find(item => item.id === target.serverId)
        if (!server) {
          const nextServers = await fetchServers()
          server = nextServers.find(item => item.id === target.serverId)
        }
        if (!pushNavigationMountedRef.current) return
        if (!server) throw new Error('Server is not available to the signed-in user')
        setActiveServer(server)
        const categories = await fetchServerChannels(server.id)
        if (!pushNavigationMountedRef.current) return
        const channel = categories
          .flatMap(category => category.channels || [])
          .find(item => item.id === target.channelId)
        if (!channel) throw new Error('Channel is not available to the signed-in user')
        setView('server')
        setActiveDm(null)
        setActiveChannel(channel)
          } catch (error) {
        reportPushError('open_conversation', error)
        if (pushNavigationMountedRef.current) toast.error('That conversation is no longer available.')
      }
    }

  /* Whichever room is on screen is the one push has to stay quiet about — told
     to the service worker for notifications already in flight, and to the push
     sender so it can skip this device entirely. Nothing is reported while the
     app is hidden: a backgrounded chat is exactly when a notification is
     wanted. The repeat keeps the server-side report inside its freshness
     window while the conversation stays open. */
  useEffect(() => {
    const conversationId = (view === 'home' ? activeDm?.dm_room_id : activeChannel?.id) || null
    const profileId = session.user.id
    const publish = () => {
      const visibleConversationId = document.visibilityState === 'visible' ? conversationId : null
      setActiveConversationId(visibleConversationId)
      void reportActiveConversation({ profileId, conversationId: visibleConversationId })
    }
    publish()
    document.addEventListener('visibilitychange', publish)
    const refresh = conversationId ? window.setInterval(publish, 60_000) : null
    return () => {
      document.removeEventListener('visibilitychange', publish)
      if (refresh) window.clearInterval(refresh)
      setActiveConversationId(null)
    }
  }, [view, activeDm?.dm_room_id, activeChannel?.id, session.user.id])

  useEffect(() => {
    pushNavigationMountedRef.current = true
    const handlePushNavigation = event => {
      consumePendingPushTarget()
      void pushNavigationHandlerRef.current?.(event.detail)
    }
    window.addEventListener(PUSH_NAVIGATION_EVENT, handlePushNavigation)

    const locationTarget = consumePushTargetFromLocation()
    const pendingTarget = consumePendingPushTarget()
    void pushNavigationHandlerRef.current?.(locationTarget || pendingTarget)

    return () => {
      pushNavigationMountedRef.current = false
      window.removeEventListener(PUSH_NAVIGATION_EVENT, handlePushNavigation)
    }
  }, [session.user.id])

  useEffect(() => {
    if (activeServer?.id) {
      setServerCategories([])
      fetchServerChannels(activeServer.id)
    } else {
      setServerCategories([])
    }
  }, [activeServer?.id, fetchServerChannels])

  /* Someone else adds, renames, moves or hides a category or channel, or
     changes a role: refetch the tree. The trigger sends it to server members
     only; one debounced refetch absorbs a burst (a preset makes many rows). */
  useEffect(() => {
    const serverId = activeServer?.id
    if (!serverId) return undefined
    let timer = null
    const refetch = () => {
      clearTimeout(timer)
      timer = setTimeout(() => fetchServerChannels(serverId), 250)
    }
    /* Categories, channels, roles and overwrites all send server_layout. The
       trigger already skips the last_message_at bump every message makes. */
    const off = onRealtime('server_layout', change => {
      if (change.server_id === serverId) refetch()
    })
    return () => {
      clearTimeout(timer)
      off()
    }
  }, [activeServer?.id, fetchServerChannels])

  /* Search now reaches every conversation, not just the open one, so it is a
     round trip (and, for DMs, a decrypt pass) rather than a filter over state.
     Debounced, and the previous query is aborted so a fast typist does not
     stack passes. */
  const [searchResults, setSearchResults] = useState([])
  const [searchLoading, setSearchLoading] = useState(false)
  const searchAllConversations = chatManagerProps.searchAllConversations
  useEffect(() => {
    const query = searchQuery.trim()
    if (!showRightSidebar || rightTab !== 'search' || query.length < SEARCH_MIN_QUERY_LENGTH) {
      setSearchResults([])
      setSearchLoading(false)
      return
    }
    const controller = new AbortController()
    setSearchLoading(true)
    const timer = setTimeout(() => {
      searchAllConversations(query, { signal: controller.signal })
        .then(results => { if (!controller.signal.aborted) setSearchResults(results) })
        .catch(error => {
          if (controller.signal.aborted) return
          debug.error('MESSAGE_SEARCH', { operation: 'search-all', error })
          setSearchResults([])
        })
        .finally(() => { if (!controller.signal.aborted) setSearchLoading(false) })
    }, SEARCH_DEBOUNCE_MS)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [rightTab, searchAllConversations, searchQuery, showRightSidebar])

  /* A hit can live in a conversation that is not open. Switch to it first, then
     let scrollToMessage do its usual thing (it pages in the surrounding
     messages itself when the target is not already rendered). */
  const [pendingSearchJump, setPendingSearchJump] = useState(null)
  const selectSearchResult = useCallback((message) => {
    const scope = message?.__search
    const alreadyOpen = scope?.type === 'dm'
      ? scope.dmRoomId === activeDm?.dm_room_id
      : scope?.channelId === activeChannel?.id
    if (!scope || alreadyOpen) {
      chatManagerProps.scrollToMessage(message)
      return
    }
    if (scope.type === 'dm') {
      const dm = dms.find(item => item.dm_room_id === scope.dmRoomId)
      if (!dm) return toast.error('That conversation is no longer available.')
      setView('home')
      setActiveChannel(null)
      selectDm(dm)
    } else {
      const server = servers.find(item => item.id === scope.serverId)
      if (!server) return toast.error('That server is no longer available.')
      setActiveServer(server)
      setView('server')
      setActiveDm(null)
      setActiveChannel({ id: scope.channelId, name: scope.channelName, type: 'text' })
    }
    setPendingSearchJump(message)
  }, [activeChannel?.id, activeDm?.dm_room_id, chatManagerProps.scrollToMessage, dms, selectDm, servers])
  selectSearchResultRef.current = selectSearchResult

  useEffect(() => {
    if (!pendingSearchJump || !chatManagerProps.initialMessagesLoaded) return
    const scope = pendingSearchJump.__search
    const arrived = scope.type === 'dm'
      ? activeDm?.dm_room_id === scope.dmRoomId
      : activeChannel?.id === scope.channelId
    if (!arrived) return
    chatManagerProps.scrollToMessage(pendingSearchJump)
    setPendingSearchJump(null)
  }, [activeChannel?.id, activeDm?.dm_room_id, chatManagerProps.initialMessagesLoaded, chatManagerProps.scrollToMessage, pendingSearchJump])
  const restrictedUsersSet = useMemo(() => new Set(restrictedUsers), [restrictedUsers]);
  const onlineUsersSet = useMemo(() => new Set(onlineUsers), [onlineUsers]);
  const gamePresence = useChimaeraPresence(acceptedFriends.map(profile => profile.id))
  // Ticks the "Playing X · 12m" labels once a minute.
  const [presenceNow, setPresenceNow] = useState(Date.now)
  useEffect(() => {
    const id = setInterval(() => setPresenceNow(Date.now()), 60_000)
    return () => clearInterval(id)
  }, [])
  const getPresenceStatus = useCallback((profileId) => {
    if (!profileId) return 'offline'
    // A friend with only Chimaera open is online too.
    return userPresence[profileId]?.status || (onlineUsersSet.has(profileId) || gamePresence[profileId]?.online ? 'online' : 'offline')
  }, [gamePresence, onlineUsersSet, userPresence])
  // The game a friend plays in Chimaera with its live playtime, else null.
  const getPlaying = useCallback((profileId) => {
    const playing = gamePresence[profileId]?.playing
    return playing ? { ...playing, time: playtimeLabel(playing.startedAt, presenceNow) } : null
  }, [gamePresence, presenceNow])
  // The game a friend plays in Chimaera, then a custom status note, stand in for the plain "Online".
  const getPresenceLabel = useCallback((profileId) => {
    const playing = getPlaying(profileId)
    if (playing) return playing.time ? `Playing ${playing.title} · ${playing.time}` : `Playing ${playing.title}`
    const status = getPresenceStatus(profileId)
    const note = status !== 'offline' && userPresence[profileId]?.status_text
    if (note) return note
    if (status === 'dnd') return 'Do Not Disturb'
    if (status === 'idle') return 'Idle'
    if (status === 'online') return 'Online'
    return 'Offline'
  }, [getPlaying, getPresenceStatus, userPresence])
  const blockedUsersSet = useMemo(() => new Set(blockedUsers), [blockedUsers]);
  const blockedByUsersSet = useMemo(() => new Set(blockedByUsers), [blockedByUsers]);
  const allFriends = useMemo(() => {
    const existingIds = new Set(dms.map(dm => dm.profiles.id))
    const selectableFriends = acceptedFriends
      .filter(profile => !existingIds.has(profile.id))
      .map(profile => ({ dm_room_id: null, profiles: profile, is_new_chat: true }))
    return [...dms, ...selectableFriends].filter(dm => !restrictedUsersSet.has(dm.profiles.id))
  }, [acceptedFriends, dms, restrictedUsersSet]);
  allFriendsRef.current = acceptedFriends
  const onlineFriends = useMemo(() => allFriends.filter(dm => getPresenceStatus(dm.profiles.id) !== 'offline'), [allFriends, getPresenceStatus]);
  const activeServerRole = useMemo(() => getMyServerRole(activeServer, session.user.id), [activeServer, session.user.id])
  const canManageActiveServer = useMemo(() => canManageServer(activeServer, session.user.id), [activeServer, session.user.id])
  /* delete_server is owner-only; admins can manage everything else but must
     leave rather than delete, so the two actions gate on different checks. */

  const quickSwitcherBase = allFriends

  const activeDmPeerId = activeDm?.profiles?.id
  // ponytail: read from the member list loaded with the server, so a timeout
  // issued mid-session shows only after a member refresh; until then the send
  // is refused by RLS. A lapsed timeout clears on the next render.
  const myServerMember = view === 'server' ? serverMembers.find(member => member.profile_id === session.user.id) : null
  const isTimedOutHere = isTimedOut(myServerMember)
  const isDmBlocked = Boolean(activeDmPeerId && (blockedUsersSet.has(activeDmPeerId) || blockedByUsersSet.has(activeDmPeerId)))
  const isBlocked = isDmBlocked || isTimedOutHere
  const blockReason = isTimedOutHere
    ? `You are timed out in this server until ${new Date(myServerMember.timed_out_until).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' })}.`
    : activeDmPeerId && blockedByUsersSet.has(activeDmPeerId) ? 'This user has blocked you.' : 'You blocked this user.'
  const isChatActive = (view === 'server' && activeChannel) || (view === 'home' && activeDm)
  const isViewingActiveVoiceChannel = Boolean(view === 'server' && activeChannel?.id === activeVoiceSession?.channelId)

  const quickSwitcherResults = useMemo(
    () => fuzzyFilter(quickSwitcherBase, quickSwitcherQuery, dm => [dm.profiles.username, dm.profiles.unique_tag]),
    [quickSwitcherBase, quickSwitcherQuery]
  )
  /* Servers and the open server's channels, from state that is already loaded —
     channels of other servers are not fetched until that server is opened, so
     they are reachable through their server rather than listed here. */
  const quickSwitcherPlaces = useMemo(() => {
    if (!quickSwitcherQuery.trim()) return []
    const places = [
      ...servers.map(server => ({ kind: 'server', id: server.id, name: server.name, server })),
      ...serverCategories.flatMap(category => (category.channels || []).map(channel => (
        { kind: 'channel', id: channel.id, name: channel.name, channel, context: activeServer?.name }
      )))
    ]
    return fuzzyFilter(places, quickSwitcherQuery, place => [place.name])
  }, [activeServer?.name, quickSwitcherQuery, serverCategories, servers])

  const openQuickSwitcherPlace = useCallback((place) => {
    setShowQuickSwitcher(false)
    if (place.kind === 'server') {
      setActiveServer(place.server)
      setView('server')
      setActiveDm(null)
      setActiveChannel(null)
      return
    }
    selectChannel(place.channel)
  }, [selectChannel])
  const currentConversationThemeId = resolveConversationThemeId(
    // A channel's own theme wins over its server's.
    view === 'server' ? (activeChannel?.theme_id || activeServer?.theme_id) : activeDm?.dm_rooms?.theme_id,
    view === 'home' ? activeDm?.dm_rooms?.theme_color : null
  )
  const currentConversationTheme = getConversationTheme(currentConversationThemeId, appThemeMode)
  const currentThemeHex = currentConversationTheme.palette.accent
  const serverWallpaper = activeServer?.id && serverWallpaperSchemaAvailable !== true
    ? localServerWallpapers[activeServer.id] || activeServer?.wallpaper
    : activeServer?.wallpaper
  const currentWallpaper = normalizeChatWallpaper(
    view === 'server' ? serverWallpaper : activeDm?.dm_rooms?.wallpaper
  )
  const currentWallpaperConfig = getChatWallpaper(currentWallpaper)
  const customWallpaperPath = view === 'home' ? getCustomWallpaperPath(currentWallpaper) : null
  const customWallpaperScopeKey = getWallpaperScopeKey(activeDm?.dm_room_id, customWallpaperPath)
  const resolvedCustomWallpaperUrl = resolveWallpaperUrl(
    customWallpaperCacheRef.current,
    customWallpaperScopeKey,
    customWallpaperState
  )
  const wallpaperCSS = customWallpaperScopeKey && resolvedCustomWallpaperUrl
    ? `url(${JSON.stringify(resolvedCustomWallpaperUrl)})`
    : currentWallpaperConfig.css || 'none'

  useEffect(() => {
    const roomId = activeDm?.dm_room_id
    const path = customWallpaperPath
    const scopeKey = getWallpaperScopeKey(roomId, path)
    const requestId = ++customWallpaperRequestRef.current
    if (!scopeKey) {
      setCustomWallpaperState({ scopeKey: '', url: '' })
      return undefined
    }

    let active = true
    let refreshTimer
    const cached = getFreshWallpaperCacheEntry(customWallpaperCacheRef.current, scopeKey)
    setCustomWallpaperState(cached
      ? { scopeKey, url: cached.url }
      : { scopeKey, url: '' }
    )

    const loadSignedUrl = async () => {
      const { data, error } = await supabase.storage
        .from('chat-attachments')
        .createSignedUrl(path, 3600)
      if (!active || requestId !== customWallpaperRequestRef.current) return
      if (error || !data?.signedUrl) {
        setCustomWallpaperState(current => current.scopeKey === scopeKey ? { scopeKey, url: '' } : current)
        console.warn('[CHAT_WALLPAPER]', { operation: 'sign', code: error?.code, message: error?.message })
        return
      }
      try {
        await preloadWallpaperImage(data.signedUrl)
      } catch (_err) {
        if (active && requestId === customWallpaperRequestRef.current) {
          setCustomWallpaperState(current => current.scopeKey === scopeKey ? { scopeKey, url: '' } : current)
        }
        return
      }
      if (!active || requestId !== customWallpaperRequestRef.current) return
      const entry = { url: data.signedUrl, expiresAt: Date.now() + (55 * 60 * 1000) }
      customWallpaperCacheRef.current.set(scopeKey, entry)
      setCustomWallpaperState({ scopeKey, url: entry.url })
      refreshTimer = window.setTimeout(loadSignedUrl, 50 * 60 * 1000)
    }

    if (!cached) loadSignedUrl()
    else refreshTimer = window.setTimeout(loadSignedUrl, Math.max(60_000, cached.expiresAt - Date.now() - (5 * 60 * 1000)))

    return () => {
      active = false
      window.clearTimeout(refreshTimer)
    }
  }, [activeDm?.dm_room_id, customWallpaperPath])

  const scopedChatStyle = isChatActive ? getConversationThemeStyle(currentConversationThemeId, appThemeMode, { glass: glassStyle }) : {
    '--theme-base': 'var(--app-accent)',
    '--theme-10': 'var(--app-accent-10)',
    '--theme-20': 'var(--app-accent-20)',
    '--theme-50': 'var(--app-accent-50)',
    '--chat-bg-base': 'var(--bg-base)',
    '--chat-bg-surface': 'var(--bg-surface)',
    '--chat-bg-element': 'var(--bg-element)',
    '--chat-border': 'var(--border-subtle)',
    '--chat-text': 'var(--text-main)',
    // Voice channels render outside an active chat, so without these the
    // --chat-control-* variables are undefined: control buttons lose their
    // accent background and fall back to inherited white text, which reads as
    // white icons on a white highlight.
    '--chat-control-bg': 'var(--app-accent)',
    '--chat-control-border': 'var(--app-accent)',
    '--chat-control-text': '#ffffff',
  }

  return (
    <div className="ambient-shell flex h-full min-h-0 w-full text-[var(--text-main)] overflow-hidden font-sans selection:bg-[var(--theme-50)] relative z-0">
      <a href="#messapp-main" className="skip-link">Skip to conversation</a>
      {/* CallOverlay already self-guards on callActive; gating here as well keeps
          its lazy chunk out of the boot path. */}
      {webRTCProps.callActive && (
        <Suspense fallback={null}>
          <CallOverlay
            {...webRTCProps}
            acceptCall={webRTCProps.acceptCall}
            endCallNetwork={webRTCProps.endCallNetwork}
            toggleMic={webRTCProps.toggleMic}
            toggleVideo={webRTCProps.toggleVideo}
            toggleNoiseCancellation={webRTCProps.toggleNoiseCancellation}
            acceptVideoRequest={webRTCProps.acceptVideoRequest}
            declineVideoRequest={webRTCProps.declineVideoRequest}
            composerTrayOpen={composerTrayOpen}
          />
        </Suspense>
      )}

      <Toaster
        position="top-center"
        containerStyle={{ top: 'calc(env(safe-area-inset-top, 0px) + 18px)' }}
        toastOptions={{ className: 'app-toast menu-glass', style: { background: 'var(--bg-surface)', border: '1px solid var(--border-subtle)', color: 'var(--text-main)' } }}
      />

<ChatArea
        session={session}
        view={view}
        activeDm={activeDm}
        activeChannel={activeChannel}
        activeServerRole={activeServerRole}
        activeVoiceSession={activeVoiceSession}
        getVoiceParticipantsForChannel={getVoiceParticipantsForChannel}
        joinVoiceChannel={joinVoiceChannel}
        screenShareClientFactory={screenShareClientFactory}
        voiceSessionState={voiceSessionState}
        voiceMuted={voiceMuted}
        voiceDeafened={voiceDeafened}
        isViewingActiveVoiceChannel={isViewingActiveVoiceChannel}
        voiceFocusRequest={voiceFocusRequest}
        setVoiceSessionState={setVoiceSessionState}
        selectChannel={selectChannel}
        leaveActiveVoice={leaveActiveVoice}
        openActiveVoiceChannel={openActiveVoiceChannel}
        setVoiceMuted={setVoiceMuted}
        setVoiceDeafened={setVoiceDeafened}
        setView={setView}
        homeTab={homeTab}
        setHomeTab={setHomeTab}
        listCollapsed={listCollapsed}
        setListCollapsed={setListCollapsed}
        myTag={myTag}
        myPronouns={myPronouns}
        myBanner={myBanner}
        userStatus={userStatus}
        statusText={statusText}
        setUserStatus={setUserStatus}
        statusNote={statusNote}
        setStatusNote={saveStatusNote}
        setSettingsModalConfig={setSettingsModalConfig}
        notificationCount={notificationCount}
        handleBack={handleBack}
        dms={dms}
        dmsLoading={dmsLoading}
        appThemeMode={appThemeMode}
        setShowQuickSwitcher={setShowQuickSwitcher}
        setShowAddFriend={setShowAddFriend}
        onForwardMessage={setForwardText}
        pendingForward={pendingForward}
        clearPendingForward={() => setPendingForward(null)}
        servers={servers}
        serversLoading={serversLoading}
        activeServer={activeServer}
        setActiveServer={setActiveServer}
        setActiveChannel={selectChannel}
        serverCategories={serverCategories}
        serverPermissions={serverPermissions}
        serverChannelsLoading={serverChannelsLoading}
        unreadChannelIds={unreadChannelIds}
        setChannelRead={setChannelRead}
        canManageActiveServer={canManageActiveServer}
        fetchServers={fetchServers}
        handleCreateChannel={handleCreateChannel}
        handleCreateCategory={handleCreateCategory}
        handleUpdateCategory={handleUpdateCategory}
        handleDeleteCategory={handleDeleteCategory}
        handleUpdateChannel={handleUpdateChannel}
        handleDeleteChannel={handleDeleteChannel}
        handleLeaveServer={handleLeaveServer}
        handleDeleteServer={handleDeleteServer}
        onVoiceParticipantSelect={focusVoiceParticipant}
        onInvite={(server, voiceChannel) => setInviteTarget({ server, voiceChannel })}
        onOpenInvite={(code) => setInvitePreview({ code })}
        onChannelsChanged={() => fetchServerChannels(activeServer?.id)}
        friendRequests={friendRequests}
        notificationFeed={notificationFeed}
        openNotification={openNotification}
        markAllNotificationsRead={markAllNotificationsRead}
        dismissNotifications={dismissNotifications}
        onlineFriends={onlineFriends}
        allFriends={allFriends}
        selectDm={selectDm}
        createOrOpenDm={createOrOpenDm}
        startingDmProfileId={startingDmProfileId}
        startCall={webRTCProps.startCall}
        toggleRightSidebar={toggleRightSidebar}
        rightTab={rightTab}
        showRightSidebar={showRightSidebar}
        currentWallpaper={currentWallpaper}
        currentThemeHex={currentThemeHex}
        wallpaperCSS={wallpaperCSS}
        wallpaperSize={currentWallpaperConfig.size}
        wallpaperRepeat={currentWallpaperConfig.repeat}
        wallpaperPosition={currentWallpaperConfig.position}
        isBlocked={isBlocked}
        blockReason={blockReason}
        isCallMinimized={webRTCProps.callActive && webRTCProps.callMinimized}
        blockedUsersSet={blockedUsersSet}
        scopedChatStyle={scopedChatStyle}
        isChatActive={isChatActive}
        handleAcceptRequest={handleAcceptRequest}
        handleDeclineRequest={handleDeclineRequest}
        dmActionMenuId={dmActionMenuId}
        setDmActionMenuId={setDmActionMenuId}
        messageActionMenuId={messageActionMenuId}
        setMessageActionMenuId={setMessageActionMenuId}
        messageActionMenuPosition={messageActionMenuPosition}
        setMessageActionMenuPosition={setMessageActionMenuPosition}
        setComposerTrayOpen={setComposerTrayOpen}
        setConfirmAction={setConfirmAction}
        restrictedUsersSet={restrictedUsersSet}
        onlineUsersSet={onlineUsersSet}
        userPresence={userPresence}
        getPresenceStatus={getPresenceStatus}
        getPresenceLabel={getPresenceLabel}
        getPlaying={getPlaying}
        serverMembers={serverMembers}
        refreshServerMembers={refreshActiveServerMembers}
        openFirstChannelOf={setPendingFirstChannelServerId}
        myUsername={myUsername}
        myAvatar={myAvatar}
        {...chatManagerProps}
      />

      {showRightSidebar && isChatActive && (
        <Suspense fallback={null}>
        <RightSidebar
          activeDm={activeDm}
          currentUserId={session.user.id}
          closeRightSidebar={closeRightSidebar}
          rightTab={rightTab}
          onlineUsersSet={onlineUsersSet}
          activeServer={activeServer}
          activeServerRole={activeServerRole}
          serverMembers={serverMembers}
          onServerMembersChanged={refreshActiveServerMembers}
          serverPermissions={serverPermissions}
          toggleRightSidebar={toggleRightSidebar}
          userPresence={userPresence}
          getPresenceStatus={getPresenceStatus}
          getPresenceLabel={getPresenceLabel}
          handleConversationThemeChange={handleConversationThemeChange}
          currentConversationThemeId={currentConversationThemeId}
          conversationThemeSchemaAvailable={conversationThemeSchemaAvailable}
          serverWallpaperSchemaAvailable={serverWallpaperSchemaAvailable}
          currentThemeHex={currentThemeHex}
          handleWallpaperChange={handleWallpaperChange}
          handleCustomWallpaperUpload={handleCustomWallpaperUpload}
          customWallpaperBusy={customWallpaperBusy}
          customWallpaperSelected={isCustomWallpaperValue(currentWallpaper)}
          currentWallpaper={currentWallpaper}
          setConfirmAction={setConfirmAction}
          restrictedUsersSet={restrictedUsersSet}
          blockedUsersSet={blockedUsersSet}
          searchQuery={searchQuery}
          setSearchQuery={setSearchQuery}
          searchResults={searchResults}
          searchLoading={searchLoading}
          onSelectSearchResult={selectSearchResult}
          scrollToMessage={chatManagerProps.scrollToMessage}
          CONVERSATION_THEMES={CONVERSATION_THEMES}
          WALLPAPERS={CHAT_WALLPAPERS}
          scopedChatStyle={scopedChatStyle}
          messages={chatManagerProps.validMessages}
          pinnedMessages={chatManagerProps.pinnedMessages}
          togglePinnedMessage={chatManagerProps.togglePinnedMessage}
          setSelectedImage={chatManagerProps.setSelectedImage}
          onReportTarget={setReportTarget}
        />
        </Suspense>
      )}

      {inviteTarget && (
        <InviteModal
          server={inviteTarget.server}
          voiceChannel={inviteTarget.voiceChannel || null}
          friends={acceptedFriends}
          onClose={() => setInviteTarget(null)}
        />
      )}
      {invitePreview?.code && (
        <InvitePreviewModal
          code={invitePreview.code}
          voiceChannelId={invitePreview.voiceChannelId || null}
          voiceChannelName={invitePreview.voiceChannelName || null}
          onJoined={handleInviteJoined}
          onClose={() => setInvitePreview(null)}
        />
      )}

      {forwardText !== null && (
        <ActionSheet
          aria-label="Forward message"
          onClose={() => setForwardText(null)}
          header={<p className="type-title font-semibold text-[var(--text-main)]">Forward to</p>}
          items={[
            ...dms.map(dm => ({
              label: dm.profiles.username,
              Icon: AtSign,
              onSelect: () => {
                setPendingForward({ chatKey: `home:${dm.dm_room_id}`, text: forwardText })
                setView('home')
                selectDm(dm)
              }
            })),
            // ponytail: only the open server's channels are loaded; forwarding to
            // another server means opening it first.
            ...(view === 'server' ? serverCategories : []).flatMap(category => (category.channels || [])
              .filter(channel => channel.type !== 'voice')
              .map(channel => ({
                label: `#${channel.name}`,
                Icon: Hash,
                onSelect: () => {
                  setPendingForward({ chatKey: `server:${channel.id}`, text: forwardText })
                  selectChannel(channel)
                }
              })))
          ]}
        />
      )}

      {showShortcuts && (
        <div data-ui-overlay-owner="Dashboard:shortcuts" className="premium-backdrop fixed inset-0 z-[200] flex items-center justify-center animate-fade-in px-4 py-[max(1rem,env(safe-area-inset-top))]" onClick={() => setShowShortcuts(false)}>
          <div role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" className="premium-modal w-full max-w-md rounded-2xl p-5" onClick={e => e.stopPropagation()}>
            <div className="mb-3 flex items-center justify-between">
              <h2 id="shortcuts-title" className="type-title font-bold text-[var(--text-main)]">Keyboard shortcuts</h2>
              <button type="button" autoFocus onClick={() => setShowShortcuts(false)} className="grid h-10 w-10 place-items-center rounded-full text-[var(--text-muted)] hover:bg-[var(--bg-element)] hover:text-[var(--text-main)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-base)]" aria-label="Close shortcuts"><X size={18} aria-hidden="true" /></button>
            </div>
            <dl className="grid grid-cols-[auto_1fr] items-center gap-x-4 gap-y-2.5 type-body">
              {KEYBOARD_SHORTCUTS.map(([keys, action]) => (
                <React.Fragment key={keys}>
                  <dt><kbd className="rounded-md border border-[var(--border-subtle)] bg-[var(--bg-element)] px-2 py-0.5 font-mono type-meta font-bold text-[var(--text-main)]">{keys}</kbd></dt>
                  <dd className="text-[var(--text-muted)]">{action}</dd>
                </React.Fragment>
              ))}
            </dl>
          </div>
        </div>
      )}

      {showAddFriend && <AddFriendModal session={session} onClose={() => setShowAddFriend(false)} />}

      {showQuickSwitcher && (
        <div data-ui-overlay-owner="Dashboard:quick-switcher" className="premium-backdrop fixed inset-0 z-[200] flex items-center justify-center animate-fade-in px-4 py-[max(1rem,env(safe-area-inset-top))]" onClick={() => setShowQuickSwitcher(false)}>
          <div role="dialog" aria-modal="true" aria-label="Quick switcher" className="premium-modal menu-glass w-full max-w-md sm:max-w-xl md:max-w-2xl rounded-2xl flex flex-col overflow-hidden animate-quick-switch" onClick={e => e.stopPropagation()}>
            <div className="relative z-10 px-4 sm:px-6 py-4 sm:py-5 flex items-center gap-3 sm:gap-4 bg-[var(--surface-strong)] border-b border-[var(--border-subtle)]">
              <Search size={22} className="text-indigo-400 shrink-0" />
              <input type="text" autoFocus placeholder="Where would you like to go?" value={quickSwitcherQuery} onChange={(e) => setQuickSwitcherQuery(e.target.value)} onKeyDown={(e) => {
                // Enter opens the highlighted first row, as the "START ↵" hint promises.
                if (e.key !== 'Enter' || e.nativeEvent.isComposing) return
                e.preventDefault()
                const first = quickSwitcherResults[0]
                if (first) { if (startingDmProfileId !== first.profiles.id) createOrOpenDm(first) }
                else if (quickSwitcherPlaces[0]) openQuickSwitcherPlace(quickSwitcherPlaces[0])
              }} className="w-full min-w-0 bg-transparent text-[var(--text-main)] outline-none type-view-title font-display placeholder-gray-500" />
              <div className="hidden sm:block type-meta font-bold text-gray-500 bg-white/5 px-2 py-1 rounded-md border border-white/10 shrink-0 select-none">ESC</div>
            </div>
            
            <div className="relative z-10 max-h-[60vh] sm:max-h-[400px] overflow-y-auto p-2 sm:p-3 custom-scrollbar">
              {quickSwitcherQuery && quickSwitcherResults.length === 0 && quickSwitcherPlaces.length === 0 ? (
                 <div className="text-center py-12 flex flex-col items-center">
                    <SearchX size={36} className="text-gray-600 mb-2" aria-hidden="true" />
                    <span className="text-gray-400 font-medium">Nothing matches that query.</span>
                 </div>
              ) : (
                <>
                  {quickSwitcherPlaces.length > 0 && (
                    <>
                      <div className="type-meta font-bold text-gray-500 uppercase tracking-widest px-3 mb-2 mt-2">Servers & Channels</div>
                      {quickSwitcherPlaces.map(place => (
                        <button
                          key={`qs-place-${place.kind}-${place.id}`}
                          onClick={() => openQuickSwitcherPlace(place)}
                          className="w-full flex items-center justify-between p-3 rounded-xl transition-all text-left group cursor-pointer border border-transparent hover:bg-[var(--bg-base)] hover:border-[var(--border-subtle)]"
                        >
                          <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--bg-element)] text-gray-400">
                              {place.kind === 'server' ? <Users size={18} aria-hidden="true" /> : <Hash size={18} aria-hidden="true" />}
                            </div>
                            <div className="flex flex-col min-w-0">
                              <span className="font-bold type-body text-[var(--text-main)] group-hover:text-indigo-400 transition-colors truncate">{place.kind === 'channel' ? `#${place.name}` : place.name}</span>
                              <span className="type-meta text-gray-500 truncate">{place.kind === 'server' ? 'Server' : place.context || 'Channel'}</span>
                            </div>
                          </div>
                        </button>
                      ))}
                    </>
                  )}
                  {quickSwitcherResults.length > 0 && (
                  <div className="type-meta font-bold text-gray-500 uppercase tracking-widest px-3 mb-2 mt-2">Friends & Conversations</div>
                  )}
                  {quickSwitcherResults.map((dm, idx) => (
                    <button 
                      key={dm.dm_room_id ? `qs-${dm.dm_room_id}` : `qs-fallback-${idx}`} 
                      onClick={() => createOrOpenDm(dm)}
                      disabled={startingDmProfileId === dm.profiles.id}
                      className={`w-full flex items-center justify-between p-3 rounded-xl transition-all text-left group cursor-pointer border border-transparent ${idx === 0 ? 'bg-indigo-500/10 border-indigo-500/20' : 'hover:bg-[var(--bg-base)] hover:border-[var(--border-subtle)]'}`}
                    >
                      <div className="flex items-center gap-3 sm:gap-4 min-w-0">
                        <StatusAvatar url={dm.profiles.avatar_url} username={dm.profiles.username} status={getPresenceStatus(dm.profiles.id)} className="w-10 h-10" />
                        <div className="flex flex-col min-w-0">
                          <span className={`font-bold type-body transition-colors ${idx === 0 ? 'text-indigo-400' : 'text-[var(--text-main)] group-hover:text-indigo-400'}`}>{dm.profiles.username}</span>
                          <span className="type-meta text-gray-500 font-mono tracking-wide">{dm.profiles.unique_tag}</span>
                        </div>
                      </div>
                      <div className={`hidden sm:flex opacity-0 transition-opacity items-center gap-1 type-meta font-bold uppercase text-gray-500 ${idx === 0 ? 'opacity-100' : 'group-hover:opacity-100'}`}>
                        {dm.is_new_chat ? 'Start' : 'Jump To'} <CornerDownLeft size={12} className="text-indigo-400 ml-1" />
                      </div>
                    </button>
                  ))}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {confirmAction && (
        <div data-ui-overlay-owner="Dashboard:confirm-action" className="premium-backdrop fixed inset-0 z-[200] flex items-center justify-center p-4 animate-fade-in" style={scopedChatStyle}>
          <div className="premium-modal w-full max-w-md rounded-2xl p-6">
            <h3 className="gradient-text relative z-10 type-view-title font-semibold mb-2">
              {confirmAction.type === 'block' && `Block ${confirmAction.profile.username}?`}
              {confirmAction.type === 'unblock' && `Unblock ${confirmAction.profile.username}?`}
              {confirmAction.type === 'restrict' && `Restrict ${confirmAction.profile.username}?`}
              {confirmAction.type === 'unrestrict' && `Unrestrict ${confirmAction.profile.username}?`}
              {confirmAction.type === 'delete_dm' && `Delete conversation with ${confirmAction.profile.username}?`}
            </h3>
            <p className="relative z-10 text-gray-400 type-label mb-8">
              {confirmAction.type === 'block' && "They won't be able to message you or see your online status."}
              {confirmAction.type === 'unblock' && "They will be able to message you again."}
              {confirmAction.type === 'restrict' && "We'll move the chat out of your main list."}
              {confirmAction.type === 'unrestrict' && "This chat will return to your main list."}
              {confirmAction.type === 'delete_dm' && "This removes the conversation from your list. Your friendship will remain intact."}
            </p>
            <div className="relative z-10 flex gap-3">
              <button onClick={() => setConfirmAction(null)} className="premium-secondary-button flex-1 py-3 font-bold cursor-pointer">Cancel</button>
              <button onClick={executeConfirmAction} className={`flex-1 py-3 font-bold text-white transition-all shadow-lg focus-visible:ring-2 focus-visible:ring-white cursor-pointer ${confirmAction.type.includes('un') ? 'rounded-full bg-green-500 hover:bg-green-600 shadow-green-500/20' : 'premium-danger-button'}`}>
                Confirm
              </button>
            </div>
          </div>
        </div>
      )}

      {chatManagerProps.selectedImage && (
        <div 
          data-ui-overlay-owner="Dashboard:image-lightbox"
          className="premium-backdrop fixed inset-0 z-[400] flex flex-col items-center justify-center px-[max(1rem,env(safe-area-inset-left))] py-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] animate-fade-in"
          onClick={() => chatManagerProps.setSelectedImage(null)}
        >
          {selectedMediaIsVideo ? (
            <div
              className="flex h-full min-h-0 w-full items-center justify-center overflow-hidden px-4 pb-[calc(9.5rem+env(safe-area-inset-bottom))] pt-4"
              onClick={event => event.stopPropagation()}
              aria-label="Video viewer"
            >
              <video
                key={selectedImageItem?.url}
                src={selectedImageItem?.url}
                controls
                muted
                playsInline
                preload="metadata"
                className="max-h-full max-w-full rounded-lg bg-black object-contain shadow-[0_22px_70px_rgba(0,0,0,0.55)] animate-slide-up"
                aria-label={selectedImageItem?.name || 'Expanded video'}
              >
                Your browser cannot play this video.
              </video>
            </div>
          ) : (
            <div
              className={`flex h-full min-h-0 w-full items-center justify-center overflow-hidden px-4 pb-[calc(9.5rem+env(safe-area-inset-bottom))] pt-4 select-none touch-none ${imageZoom > 1 ? 'cursor-grab active:cursor-grabbing' : 'cursor-zoom-in'}`}
              onClick={event => event.stopPropagation()}
              onDoubleClick={() => setBoundedImageZoom(imageZoomRef.current > 1 ? 1 : 2)}
              onPointerDown={handleImagePointerDown}
              onPointerMove={handleImagePointerMove}
              onPointerUp={handleImagePointerEnd}
              onPointerCancel={handleImagePointerEnd}
              onLostPointerCapture={handleImagePointerEnd}
              onWheel={event => {
                event.preventDefault()
                event.stopPropagation()
                setBoundedImageZoom(value => value + (event.deltaY < 0 ? 0.25 : -0.25))
              }}
              aria-label="Image viewer. Pinch or use controls to zoom."
            >
              <img
                src={selectedImageItem?.url}
                alt="Expanded view"
                className="pointer-events-none max-h-full max-w-full origin-center rounded-lg object-contain shadow-[0_22px_70px_rgba(0,0,0,0.55)]"
                style={{ transform: `translate3d(${imagePan.x}px, ${imagePan.y}px, 0) scale(${imageZoom})` }}
                onClick={event => event.stopPropagation()}
                draggable="false"
                decoding="async"
                fetchPriority="high"
              />
            </div>
          )}

          <div
            className="absolute bottom-[max(1rem,env(safe-area-inset-bottom))] z-10 flex w-[min(42rem,calc(100%_-_2rem))] flex-col gap-1.5 rounded-2xl border border-white/10 bg-black/75 p-2 text-white shadow-lg backdrop-blur-md"
            onClick={event => event.stopPropagation()}
          >
            <div className="flex min-w-0 items-center justify-between gap-3 px-2 py-1">
              <div className="flex min-w-0 flex-col">
                <span className="truncate type-label font-bold text-white">{chatManagerProps.selectedImage.user}</span>
                <span className="truncate type-meta text-gray-400">{chatManagerProps.selectedImage.time}{selectedImageItems.length > 1 ? ` • ${selectedImageIndex + 1} of ${selectedImageItems.length}` : ''}</span>
              </div>
              <button
                type="button"
                className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-white/10 text-white/70 transition hover:bg-white/20 hover:text-white"
                onClick={() => chatManagerProps.setSelectedImage(null)}
                aria-label="Close media viewer"
              >
                <X size={22} aria-hidden="true" />
              </button>
            </div>

            <div className="flex items-center justify-center gap-1 overflow-x-auto">
              {!selectedMediaIsVideo && (
                <button type="button" className="shrink-0 rounded-full p-2.5 transition hover:bg-white/15 disabled:opacity-35" onClick={() => setBoundedImageZoom(value => value - 0.25)} disabled={imageZoom <= 1} aria-label="Zoom out">
                  <ZoomOut size={20} />
                </button>
              )}
              <button type="button" className="shrink-0 rounded-full p-2.5 transition hover:bg-white/15 disabled:opacity-35" onClick={() => moveSelectedImage(-1)} disabled={selectedImageItems.length < 2} aria-label="Previous media">
                <ChevronLeft size={22} />
              </button>
              <button
                type="button"
                className="flex shrink-0 items-center gap-2 rounded-full bg-white/10 px-4 py-2.5 type-label font-bold transition hover:bg-white/20"
                onClick={() => {
                  const fallbackName = `messapp_${selectedMediaIsVideo ? 'video' : 'image'}_${crypto.randomUUID().substring(0, 8)}.${selectedMediaIsVideo ? 'mp4' : 'jpg'}`
                  downloadFile(selectedImageItem?.url, selectedImageItem?.name || fallbackName)
                    .then(() => toast.success(`${selectedMediaIsVideo ? 'Video' : 'Image'} download started`))
                    .catch(error => { debug.error('ATTACHMENT_DOWNLOAD', { operation: 'lightbox', error }); toast.error('Download failed') })
                }}
              >
                <Download size={18} /><span className="hidden sm:inline">Save {selectedMediaIsVideo ? 'Video' : 'Image'}</span><span className="sm:hidden">Save</span>
              </button>
              <button type="button" className="shrink-0 rounded-full p-2.5 transition hover:bg-white/15 disabled:opacity-35" onClick={() => moveSelectedImage(1)} disabled={selectedImageItems.length < 2} aria-label="Next media">
                <ChevronRight size={22} />
              </button>
              {!selectedMediaIsVideo && (
                <button type="button" className="shrink-0 rounded-full p-2.5 transition hover:bg-white/15 disabled:opacity-35" onClick={() => setBoundedImageZoom(value => value + 0.25)} disabled={imageZoom >= 4} aria-label="Zoom in">
                  <ZoomIn size={20} />
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showPinSetupPrompt && !showRecoveryPrompt && (
        <div data-ui-overlay-owner="Dashboard:pin-setup" className="premium-backdrop fixed inset-0 z-[500] flex items-center justify-center p-4 animate-fade-in text-[var(--text-main)]">
          <div className="premium-modal w-full max-w-md rounded-3xl p-6 md:p-8 text-center">
            <div className="premium-brand-mark relative z-10 w-16 h-16 rounded-full flex items-center justify-center mb-6 mx-auto">
               <Key size={32} />
            </div>
            <h3 className="gradient-text relative z-10 type-view-title font-semibold mb-2 font-display">Secure Your Messages</h3>
            <p className="relative z-10 text-gray-400 type-label mb-6 leading-relaxed">
              MessApp uses <strong>End-to-End Encryption</strong>. Before you can chat, create a 6-Digit PIN to securely back up your keys so you don't lose your messages if you clear your browser.
            </p>
            
            <input
              type="password"
              maxLength="6"
              value={setupPinInput}
              onChange={(e) => setSetupPinInput(e.target.value)}
              placeholder="••••••"
              className="premium-input relative z-10 w-60 max-w-full rounded-xl p-4 text-white text-center tracking-[0.5em] font-mono type-view-title mb-6 outline-none transition-all mx-auto block"
            />
            
            <button
              onClick={async () => {
                if (setupPinInput.length !== 6 || isNaN(setupPinInput)) return toast.error('PIN must be exactly 6 digits.');
                const priv = keyStore.getItem(`e2ee_private_key_${session.user.id}`);
                const pubKey = keyStore.getItem(`e2ee_public_key_${session.user.id}`);
                if (!priv) return toast.error('Fatal error: No local keys found. Refresh page.');

                const toastId = toast.loading('Encrypting and securing keys...');
                try {
                  const { encryptKeyWithPin } = await import('../lib/crypto');
                  const encryptedKey = await encryptKeyWithPin(setupPinInput, priv);
                  
                  const { error } = await saveMyProfileKeyBackup(supabase, {
                    profileId: session.user.id,
                    encryptedPrivateKey: encryptedKey,
                    publicKey: pubKey
                  });
                  if (error) throw error;
                  
                  toast.success('Security setup complete!', { id: toastId });
                  setShowPinSetupPrompt(false);
                } catch (_e) {
                  toast.error('Failed to secure keys.', { id: toastId });
                }
              }}
              className="premium-button relative z-10 w-full py-4 font-bold cursor-pointer"
            >
              Set PIN & Continue
            </button>
          </div>
        </div>
      )}

      {showRecoveryPrompt && (
        <div data-ui-overlay-owner="Dashboard:pin-recovery" className="premium-backdrop fixed inset-0 z-[500] flex items-center justify-center p-4 animate-fade-in text-[var(--text-main)]">
          <div className="premium-modal w-full max-w-md rounded-3xl p-6 md:p-8 text-center">
            <div className="premium-brand-mark relative z-10 w-16 h-16 rounded-full flex items-center justify-center mb-6 mx-auto">
               <Shield size={32} />
            </div>
            <h3 className="gradient-text relative z-10 type-view-title font-semibold mb-2 font-display">Enter Your PIN</h3>
            <p className="relative z-10 text-gray-400 type-label mb-6 leading-relaxed">
              You are logging in from a new device. Enter your <strong>6-Digit PIN</strong> to unlock your Secure Storage and restore your messages.
            </p>
            
            <input
              type="password"
              maxLength="6"
              value={recoveryCodeInput}
              onChange={(e) => setRecoveryCodeInput(e.target.value)}
              placeholder="••••••"
              className="premium-input relative z-10 w-60 max-w-full rounded-xl p-4 text-white text-center tracking-[0.5em] font-mono type-view-title mb-6 outline-none transition-all mx-auto block"
            />
            
            <div className="relative z-10 flex flex-col gap-3">
              <button
                onClick={async () => {
                  try {
                    if (recoveryCodeInput.length !== 6) throw new Error("Invalid PIN length");
                    const { data, error } = await loadMyProfileSecrets(supabase, session.user.id);
                    if (error) throw error;
                    if (!data?.encrypted_private_key) throw new Error("No backup found");
                    
                    const { decryptKeyWithPin, importPrivateKey } = await import('../lib/crypto');
                    const decryptedKeyStr = await decryptKeyWithPin(recoveryCodeInput, data.encrypted_private_key);
                    
                    if (!decryptedKeyStr) throw new Error("Decryption failed");
                    
                    let parsedKey;
                    try {
                      parsedKey = JSON.parse(decryptedKeyStr);
                      if (!parsedKey.kty) throw new Error();
                      await importPrivateKey(parsedKey); 
                    } catch (_err) {
                      throw new Error("Incorrect PIN");
                    }
                    
                    keyStore.setItem(`e2ee_private_key_${session.user.id}`, decryptedKeyStr);
                    
                    const recoveredPubJwk = {
                      kty: parsedKey.kty,
                      crv: parsedKey.crv,
                      x: parsedKey.x,
                      y: parsedKey.y,
                      ext: true
                    };
                    keyStore.setItem(`e2ee_public_key_${session.user.id}`, JSON.stringify(recoveredPubJwk));

                    toast.success('Keys restored! Reloading system...');
                    setTimeout(() => keyStore.flush().then(() => window.location.reload()), 1000);
                  } catch (e) {
                    // Only a failed decrypt means a wrong PIN; surface load/backup errors as they are.
                    debug.error('PIN_RECOVERY', e);
                    const wrongPin = e?.message === 'Incorrect PIN' || e?.message === 'Decryption failed' || e?.name === 'OperationError';
                    toast.error(wrongPin ? 'Incorrect PIN. Please try again.' : `Could not unlock: ${e?.message || e}`);
                  }
                }}
                className="premium-button w-full py-4 font-bold cursor-pointer"
              >
                Unlock & Enter
              </button>
              <button
                onClick={() => {
                  localStorage.setItem(`e2ee_force_new_key_${session.user.id}`, 'true');
                  toast('Generating new keys...', { icon: '⚠️' });
                  setTimeout(() => window.location.reload(), 1000);
                }}
                className="premium-secondary-button w-full py-4 font-bold cursor-pointer"
              >
                Skip (Lose old messages)
              </button>
            </div>
          </div>
        </div>
      )}

      {showKeyReplaceWarning && (
        <div data-ui-overlay-owner="Dashboard:key-replace" className="premium-backdrop fixed inset-0 z-[500] flex items-center justify-center p-4 animate-fade-in text-[var(--text-main)]">
          <div role="alertdialog" aria-modal="true" aria-labelledby="key-replace-title" aria-describedby="key-replace-body" className="premium-modal w-full max-w-md rounded-3xl p-6 md:p-8 text-center">
            <div className="premium-brand-mark relative z-10 w-16 h-16 rounded-full flex items-center justify-center mb-6 mx-auto">
               <Shield size={32} />
            </div>
            <h3 id="key-replace-title" className="gradient-text relative z-10 type-view-title font-semibold mb-2 font-display">No Key Backup Found</h3>
            <p id="key-replace-body" className="relative z-10 text-gray-400 type-label mb-6 leading-relaxed">
              Your account already has an encryption key on another device, but it was never backed up with a PIN. If you continue here, this device gets a <strong>new key</strong> and can't read your earlier DMs. To keep them, sign out, open MessApp on your other device and set a PIN there first.
            </p>
            <div className="relative z-10 flex flex-col gap-3">
              <button
                onClick={async () => {
                  try {
                    await signOutAndReset({ profileId: session.user.id })
                  } catch (_e) {
                    toast.error('Sign out failed. Please try again.')
                  }
                }}
                className="premium-button w-full py-4 font-bold cursor-pointer"
              >
                Sign Out
              </button>
              <button
                onClick={() => {
                  localStorage.setItem(`e2ee_force_new_key_${session.user.id}`, 'true');
                  window.location.reload();
                }}
                className="premium-secondary-button w-full py-4 font-bold cursor-pointer"
              >
                Create New Key (Lose old messages)
              </button>
            </div>
          </div>
        </div>
      )}

      <Suspense fallback={null}>
        {settingsModalConfig.isOpen && <UserSettingsModal session={session} settingsConfig={settingsModalConfig} setSettingsConfig={setSettingsModalConfig} onProfileUpdated={(updates) => {
          setProfileOverride(prev => {
            const next = { ...prev, ...updates }
            localStorage.setItem(profileCacheKey, JSON.stringify(next))
            return next
          })
        }} onClose={closeUserSettings} />}
        {reportTarget && <ReportContentModal targetLabel={reportTarget.label} onSubmit={handleSubmitReport} onClose={() => setReportTarget(null)} />}
        {showChannelSettings && <ChannelSettingsModal handleUpdate={() => {}} handleDelete={() => {}} onClose={() => setShowChannelSettings(false)} name={channelSettingsName} setName={setChannelSettingsName} />}
      </Suspense>
    </div>
  )
}
