import {
  AutofillRunsChip,
  announceLocalPrefs,
  applyDisplayPrefs,
  configureTabSound,
  configureUserSync,
  DEMO_USER,
  DndMark,
  DoNotDisturbRow,
  EnvironmentEdge,
  ForceReloadBanner,
  hexToRgbChannels,
  installReplayTail,
  isDndActive,
  parseThemeAccents,
  registerViewAsOpener,
  resolveAccentColor,
  rumRouteChange,
  SignOutNoteAfterSignIn,
  setRecordingSelf,
  startRum,
  UserAvatar,
  useCleanRecording,
  useIntentPrefetch,
  useUserSync
} from '@nivaro/shared'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Check,
  Handshake,
  LogOut,
  Menu,
  PanelLeftClose,
  PanelLeftOpen,
  ScrollText,
  SlidersHorizontal,
  Star,
  Unplug,
  UserRound,
  X
} from 'lucide-react'
import {
  Component,
  Fragment,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore
} from 'react'
import { Link, Navigate, Outlet, useLocation, useNavigate, useNavigationType } from 'react-router'
import { toast } from 'sonner'
import { DevStaleBanner } from '@/components/dev-stale-banner'
import { InstanceSwitcher } from '@/components/InstanceSwitcher'
import { FloatingReplaySlot } from '@/components/replay-player/FloatingReplaySlot'
import { SystemBusy } from '@/components/system-busy'
import { getRecorderState, subscribeRecorder } from '@/lib/e2e-recorder'
import { adminListTarget, adminRecordTarget, preloadRoute } from '@/lib/route-preload'
import { adminRealtime } from '@/lib/socket'
import { applyThemeSettings } from '@/lib/theme-settings'
import { partnerWorkspacePath, splitSwitcherWorkspaces } from './workspace-switcher'

/** '/collections/workflows/312100' → '/collections/:c/:id' — RUM aggregates
 *  per page, not per record. */
function rumPattern(path: string): string {
  return path
    .split('/')
    .map((seg, i) => {
      if (i <= 1) return seg
      if (/^\d+$/.test(seg) || /^[0-9a-f-]{16,}$/i.test(seg)) return ':id'
      return seg
    })
    .join('/')
    .replace(/^\/collections\/[^/]+/, (m) => (m.split('/').length > 2 ? '/collections/:c' : m))
}

import { createNivaro } from '@nivaro/sdk'
import {
  AnnouncementBanner,
  ApiUpdateBanner,
  arrivedByListReturn,
  CLIENT_CHAOS_SHORTCUT,
  ClientChaosToolbar,
  DrillBanner,
  defaultItemUrl,
  ErrorSurface,
  focusPopoutOpener,
  getNavTrail,
  HelpVideoMatchChip,
  HelpVideoRecordingProvider,
  HubSwitcher,
  HuddleCallLayer,
  IncidentBanner,
  ItemEditAuthContext,
  isCodeError,
  isRecordPopout,
  JobsTray,
  LiveAnnouncer,
  LivePreferenceHost,
  NavigationContext,
  NivaroProvider,
  OfflineBanner,
  openClientChaosToolbar,
  RealtimeContext,
  RealtimeStatusBanner,
  RecordOutboxHost,
  RecordPeekHost,
  recordNavigation,
  restoreTrailScroll,
  ScreenRefreshButton,
  ScreenShareHost,
  type ScreenShareRuntime,
  SentViewCards,
  SOMETHING_WENT_WRONG,
  SupportDialogHost,
  scrollPathOf,
  scrollToRestore,
  setTrailScroll,
  TabCountHost,
  TipLayer,
  useClientChaosGate,
  useLiveQueryBridge,
  WatchDock,
  WatchListButton
} from '@nivaro/shared'
import { AskPanelHost } from '@/components/ask-panel-host'
import { BugReporter } from '@/components/bug-reporter'
import { CommandPalette } from '@/components/command-palette'
import { HubFleetStrip } from '@/components/hub-brand/HubFleetStrip'
import { HubTopBar } from '@/components/hub-brand/HubTopBar'
import { HubLiveSync } from '@/components/hub-brand/use-hub-live'
import { NOTIF_ROUTES, NotificationBell } from '@/components/notification-bell'
import { KeyboardShortcuts } from '@/components/shortcuts-overlay'
import { TeamChatDock } from '@/components/team-chat'
import { ThemeSwitcher } from '@/components/theme-switcher'
import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { useCloudPlugins, useExtensionPlugins } from '@/extensions/store'
import type { NavSidebarSlot } from '@/extensions/types'
import { api, WORKSPACE_KEY, type Workspace } from '@/lib/api'
import { logout, useAuth } from '@/lib/auth'
import { reportRenderCrash } from '@/lib/global-error-report'
import {
  defaultAccentFor,
  isStockProjectName,
  OPERATOR_ACCENT_PROPS,
  operatorAccentTokens,
  readableOn,
  useHubProduct
} from '@/lib/hub-product'
import { hubForPath } from '@/lib/hubs'
import { useT } from '@/lib/i18n'
import { openViewAsTab, readMasquerade } from '@/lib/masquerade'
import { isPageHidden, permissionPageFor } from '@/lib/permission-pages'
import { registerThemePersist, useTheme } from '@/lib/theme'
import { usePageAccess } from '@/lib/use-page-access'
import { usePagePresence } from '@/lib/use-page-presence'
import { useSessionRecorder } from '@/lib/use-session-recorder'
import { useServerFeatures } from '@/lib/useServerFeatures'
import { useSettings } from '@/lib/useSettings'
import { useUiPermissions } from '@/lib/useUiPermissions'
import { cn } from '@/lib/utils'
import { HubDrBanner } from '@/pages/hub/recovery/HubDrBanner'
import { FavoritePinButton, FavoritesPanel, PanelLink, useNavFavorites } from './FavoritesNav'
import { NavCustomizePanel } from './NavCustomize'
import { NavFind } from './NavFind'
import {
  findCategoryForPath,
  iconForPath,
  isActiveRoute,
  type NavCategory,
  type NavItem,
  navCategories,
  pageLabelForPath
} from './nav-config'
import { applyNavLayout, applyRail, permittedCategories } from './nav-layout'
import { RecentNav } from './RecentNav'
import { useNavLayout } from './useNavLayout'
import { ViewAsBar } from './ViewAsBar'

const announcementsClient = createNivaro(window.location.origin, { timeoutMs: 90_000 })

const SIDEBAR_KEY = 'nivaro-sidebar-collapsed'

/** An open Radix popover/menu (anything but a tooltip) or another open dialog. */
function otherLayerOpen(): boolean {
  const layers = document.querySelectorAll('[data-radix-popper-content-wrapper]')
  for (const w of layers) if (!w.querySelector('[role="tooltip"]')) return true
  return !!document.querySelector('[role="dialog"][data-state="open"]:not(#app-nav-drawer)')
}

/** Below Tailwind's `md` (768 px) the sidebar is an off-canvas drawer (phone shell). */
const PHONE_QUERY = '(max-width: 767px)'
function useIsPhone(): boolean {
  const [phone, setPhone] = useState(
    () => typeof window !== 'undefined' && !!window.matchMedia?.(PHONE_QUERY).matches
  )
  useEffect(() => {
    const m = window.matchMedia?.(PHONE_QUERY)
    if (!m) return
    const on = () => setPhone(m.matches)
    on()
    m.addEventListener('change', on)
    return () => m.removeEventListener('change', on)
  }, [])
  return phone
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
const CATEGORY_KEY = 'nivaro-nav-category'

export type { NavCategory, NavItem } from './nav-config'
export { navCategories }

class PageErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  constructor(props: { children: ReactNode }) {
    super(props)
    this.state = { error: null }
  }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    // Report to the issue log (Issue Log → Crashes: grouped by signature + screen + release,
    // with the replay clip when a recorder runs); never blocks rendering.
    reportRenderCrash(error, info.componentStack)
  }
  render() {
    if (this.state.error) {
      return (
        <ErrorSurface
          variant='500'
          // Never raw JS error text ("Cannot read properties of null…") — the
          // real error went to the issue log in componentDidCatch.
          detail={isCodeError(this.state.error) ? SOMETHING_WENT_WRONG : this.state.error.message}
          action={
            <button
              type='button'
              onClick={() => this.setState({ error: null })}
              className='rounded-md bg-nvr-cyan px-3 py-1.5 text-xs font-semibold text-white hover:brightness-110'
            >
              Try again
            </button>
          }
        />
      )
    }
    return this.props.children
  }
}

function NivaroMark({ size = 24, color = 'currentColor' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox='0 0 24 24' aria-hidden='true'>
      <rect x='2' y='2' width='6' height='20' fill={color} />
      <rect x='16' y='2' width='6' height='20' fill={color} />
      <polygon points='8,2 12.5,2 16,22 11.5,22' fill={color} />
    </svg>
  )
}

function WorkspaceSwitcher() {
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  // The trigger's tooltip never stays up while the menu is open: as the top layer it
  // took Escape, so the menu stayed open (a11y A11Y-16).
  const [tipOpen, setTipOpen] = useState(false)

  const { data: workspaces = [] } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => api.get<{ data: Workspace[] }>('/workspaces').then((r) => r.data.data)
  })

  const navigate = useNavigate()
  const switchMut = useMutation({
    mutationFn: (id: string) => api.post(`/workspaces/${id}/switch`),
    onSuccess: (_, id) => {
      localStorage.setItem(WORKSPACE_KEY, id)
      window.location.reload()
    },
    onError: () => toast.error('Could not switch workspace. Try again.')
  })
  // A partner workspace is never switched to (the API refuses it): it opens its configuration.
  const { work: workWorkspaces, partner: partnerWorkspaces } = splitSwitcherWorkspaces(
    workspaces as Array<Workspace & { kind?: string | null }>
  )

  const current = workWorkspaces.find((w) => w.id === user?.current_workspace) ?? workWorkspaces[0]
  const dotColor = current?.color ?? '#00ceff'

  return (
    <Tooltip open={tipOpen && !open} onOpenChange={setTipOpen}>
      <Popover open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <PopoverTrigger asChild>
            <button
              type='button'
              className='flex h-8 w-8 items-center justify-center rounded-md transition-colors hover:bg-white/[0.05]'
              aria-label={`Workspace: ${current?.name ?? 'Select workspace'}`}
            >
              <div className='h-3 w-3 rounded-full' style={{ backgroundColor: dotColor }} />
            </button>
          </PopoverTrigger>
        </TooltipTrigger>
        <TooltipContent side='right' sideOffset={8}>
          {current?.name ?? 'Workspace'}
        </TooltipContent>
        <PopoverContent side='right' sideOffset={8} className='w-52 !p-3'>
          <p className='px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-muted-foreground'>
            Workspaces
          </p>
          {workWorkspaces.map((ws) => {
            const isCurrent = ws.id === user?.current_workspace
            return (
              <button
                key={ws.id}
                type='button'
                onClick={() => {
                  if (!isCurrent) switchMut.mutate(ws.id)
                  setOpen(false)
                }}
                className='flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-accent'
              >
                <div
                  className='h-2.5 w-2.5 shrink-0 rounded-full'
                  style={{ backgroundColor: ws.color ?? '#00ceff' }}
                />
                <span className='flex-1 min-w-0 truncate'>{ws.name}</span>
                {isCurrent && <Check className='h-3.5 w-3.5 text-nvr-cyan shrink-0' />}
              </button>
            )
          })}
          {partnerWorkspaces.length > 0 && (
            <>
              <p className='mt-2 border-t border-border px-2 pb-1 pt-2.5 text-[10px] font-medium uppercase tracking-wider text-muted-foreground'>
                Partner workspaces
              </p>
              {partnerWorkspaces.map((ws) => (
                <button
                  key={ws.id}
                  type='button'
                  title='Configure (partners sign in on its own hosts; staff never work in it)'
                  onClick={() => {
                    setOpen(false)
                    navigate(partnerWorkspacePath(ws.id))
                  }}
                  className='flex w-full items-center gap-2.5 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-accent'
                >
                  <Handshake
                    className='h-3 w-3 shrink-0 text-violet-600 dark:text-violet-300'
                    aria-hidden
                  />
                  <span className='flex-1 min-w-0 truncate'>{ws.name}</span>
                  <span className='shrink-0 text-[11px] text-muted-foreground'>Configure</span>
                </button>
              ))}
            </>
          )}
        </PopoverContent>
      </Popover>
    </Tooltip>
  )
}

export function AppLayout() {
  useSessionKeepalive()
  const t = useT()
  usePagePresence()
  useSessionRecorder()
  const { user } = useAuth()
  // Do not disturb (#2114): the mark on the person's avatar, cleared when the time runs out.
  const [, dndTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => dndTick((n) => n + 1), 30_000)
    return () => clearInterval(t)
  }, [])
  const dndOn = isDndActive(user?.preferences as Record<string, unknown> | undefined)
  // "View as" on a person's page (#640) opens a new tab as them.
  useEffect(() => registerViewAsOpener(openViewAsTab), [])
  // A clean help-video recording shows the signed-in person as Demo User.
  const cleanRecording = useCleanRecording()
  useEffect(() => setRecordingSelf(user?.id), [user?.id])
  const { data: settings } = useSettings()
  useQuery({
    queryKey: ['health'],
    queryFn: () => api.get<{ cloud?: boolean }>('/health').then((r) => r.data),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false
  })

  const projectName = settings?.project_name ?? 'Nivaro'
  // A standalone Hub (server feature `hub_only`) wears its own look: top bar, amber accent, Hub
  // icons (lib/hub-product.ts). Everything Hub-only below is gated on it.
  const hubProduct = useHubProduct()

  // Timezone preference (#31): the shared formatters render in the user's
  // chosen zone once set; browser default otherwise.
  const { user: authUser } = useAuth()
  // Theme follows the person across devices (rt4 #19): a choice made here is saved to their
  // account, and one made elsewhere (authUser.preferences.theme, refetched on prefs:changed)
  // is applied here. Other tabs of this browser follow through the storage event.
  // A "View as" tab is someone else on this browser's storage: it neither saves nor adopts.
  const viewingAs = !!readMasquerade()
  const { adoptServerTheme } = useTheme()
  useEffect(() => {
    if (viewingAs) return
    registerThemePersist((t) => {
      void api
        .patch('/users/me/preferences', { admin_theme: t })
        .then(() => announceLocalPrefs(['admin_theme']))
        .catch(() => {})
    })
    return () => registerThemePersist(null)
  }, [viewingAs])
  // The admin's own theme setting: `theme` belongs to the frontend app (efp-new), so a pick
  // there never flips the admin and the other way round.
  const serverTheme = (authUser?.preferences as Record<string, unknown> | undefined)?.admin_theme
  useEffect(() => {
    if (!viewingAs) adoptServerTheme(serverTheme)
  }, [serverTheme, adoptServerTheme, viewingAs])
  useEffect(() => {
    // Display prefs (#229/#230/#232/#411): the shared formatters honor them and
    // Text size scales the root — the same applyDisplayPrefs efp-new's shell runs.
    const prefs = authUser?.preferences as Record<string, unknown> | undefined
    applyDisplayPrefs(prefs)
    // Instance default timezone (#178): users without a pref get the
    // instance-configured default rather than the browser zone.
    if (typeof prefs?.timezone !== 'string') {
      void api
        .get<{ data: { default_timezone?: string | null } }>('/settings')
        .then((r) => applyDisplayPrefs(prefs, r.data.data.default_timezone ?? null))
        .catch(() => {})
    }
  }, [authUser])

  const location = useLocation()
  // A popped-out record (#2131) is the record page alone — no navigation chrome.
  const [popout] = useState(isRecordPopout)
  // Real-user monitoring: one 'load' event per page load, one 'route' event
  // per SPA navigation, aggregated per ROUTE PATTERN so ids don't explode
  // the cardinality. Fire-and-forget — never affects the page it measures.
  useEffect(() => {
    startRum({ app: 'admin', routePattern: rumPattern })
    // #1377 — the console + request tail a support request attaches.
    installReplayTail()
  }, [])
  const firstRouteRef = useRef(true)
  useEffect(() => {
    // The initial render is the 'load' event's job, not a route change.
    if (firstRouteRef.current) {
      firstRouteRef.current = false
      return
    }
    rumRouteChange(location.pathname)
  }, [location.pathname])
  const extensionPlugins = useExtensionPlugins()
  const cloudPlugins = useCloudPlugins()
  const extensionNavItems = extensionPlugins.flatMap((p) =>
    p.slots?.['nav-sidebar'] ? [p.slots['nav-sidebar'] as NavSidebarSlot] : []
  )
  const cloudNavItems = cloudPlugins.flatMap((p) =>
    p.slots?.['nav-sidebar'] ? [p.slots['nav-sidebar'] as NavSidebarSlot] : []
  )

  const [storedCollapsed, setCollapsed] = useState(
    () => localStorage.getItem(SIDEBAR_KEY) === 'true'
  )
  // Phone shell: the whole sidebar (rail + panel) is a drawer, closed by default; inside it
  // the panel is always open. Desktop keeps the stored collapse exactly as before.
  const isPhone = useIsPhone()
  const [drawerOpen, setDrawerOpen] = useState(false)
  const collapsed = isPhone ? false : storedCollapsed
  const asideRef = useRef<HTMLElement>(null)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const drawerShown = isPhone && drawerOpen
  useEffect(() => {
    if (!isPhone) setDrawerOpen(false)
  }, [isPhone])
  // Open drawer: Esc closes, page behind does not scroll, focus moves in (and back out).
  useEffect(() => {
    if (!drawerShown) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Focus moving in opens the focused rail button's tooltip, which takes Esc first and
      // marks it handled; that alone must not keep the drawer open. Any other open layer (a
      // menu or popover inside the drawer) closes first and keeps the drawer.
      if (e.defaultPrevented && otherLayerOpen()) return
      setDrawerOpen(false)
    }
    window.addEventListener('keydown', onKey)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    // Focus the drawer itself, not its first button: a focused rail button opens its tooltip,
    // which covered the panel's first links on phones. Tab then walks into the drawer.
    asideRef.current?.focus({ preventScroll: true })
    const menuBtn = menuButtonRef.current
    return () => {
      window.removeEventListener('keydown', onKey)
      document.body.style.overflow = prevOverflow
      menuBtn?.focus()
    }
  }, [drawerShown])
  /** Tab stays inside the open drawer (focus trap). */
  const trapDrawerFocus = (e: ReactKeyboardEvent<HTMLElement>) => {
    if (!drawerShown || e.key !== 'Tab' || !asideRef.current) return
    const list = [...asideRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
      (el) => el.offsetParent !== null
    )
    if (list.length === 0) return
    const first = list[0]
    const last = list[list.length - 1]
    if (e.shiftKey && document.activeElement === asideRef.current) {
      e.preventDefault()
      last.focus()
    } else if (e.shiftKey && document.activeElement === first) {
      e.preventDefault()
      last.focus()
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault()
      first.focus()
    }
  }
  const [activeCategory, setActiveCategory] = useState<string>(() => {
    const saved = localStorage.getItem(CATEGORY_KEY)
    if (saved && navCategories.some((c) => c.id === saved)) return saved
    return findCategoryForPath(location.pathname) ?? 'home'
  })

  // Workspace theming (#463): the ACTIVE workspace's color (a column that
  // existed unused) wins over the instance project_color, so switching
  // workspaces re-accents the whole admin. Falls through when unset.
  const { data: themeWorkspaces = [] } = useQuery({
    queryKey: ['workspaces'],
    queryFn: () => api.get<{ data: Workspace[] }>('/workspaces').then((r) => r.data.data),
    staleTime: 5 * 60_000
  })
  const { user: authUserForTheme } = useAuth()
  const workspaceColor = (() => {
    const ws = themeWorkspaces.find((w) => w.id === user?.current_workspace)
    const c = (ws as { color?: string | null } | undefined)?.color
    return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c) ? c : null
  })()

  // Per-user accent (#83): an explicit pick from the instance's approved
  // palette beats the workspace colour and the project colour — the person
  // chose it. Unset/'brand' falls through to the instance chain.
  const accentPick = resolveAccentColor(
    (authUserForTheme?.preferences as { theme_accent?: unknown } | undefined)?.theme_accent,
    parseThemeAccents((settings as { theme_accents?: unknown } | undefined)?.theme_accents)
  )
  useEffect(() => {
    const color = defaultAccentFor(
      hubProduct,
      accentPick ?? workspaceColor ?? settings?.project_color ?? null
    )
    const el = document.documentElement
    el.style.setProperty('--nvr-cyan', color)
    // Standalone Hub: the ink on a solid accent fill (dark on amber; white fails AA there), and
    // an operator's colour carried into primary buttons, focus ring, links and selection.
    if (hubProduct) el.style.setProperty('--nvr-on-accent', readableOn(color))
    else el.style.removeProperty('--nvr-on-accent')
    const opTokens = hubProduct ? operatorAccentTokens(color) : null
    for (const prop of OPERATOR_ACCENT_PROPS) {
      const v = opTokens?.[prop]
      if (v) el.style.setProperty(prop, v)
      else el.style.removeProperty(prop)
    }
    el.style.setProperty('--nvr-cyan-dark', color)
    // The Tailwind token reads the CHANNEL form so `/N` opacity modifiers work,
    // so a white-label colour has to land there too — otherwise solid fills
    // rebrand and every tint stays default cyan.
    const rgb = hexToRgbChannels(color)
    if (rgb) {
      el.style.setProperty('--nvr-cyan-rgb', rgb)
      el.style.setProperty('--nvr-cyan-dark-rgb', rgb)
    }
    // Theme studio (#662): radius + font follow the same settings effect.
    applyThemeSettings(settings as Record<string, unknown> | undefined)
  }, [settings?.project_color, workspaceColor, settings, accentPick, hubProduct])

  // #3225 — the per-tab navigation trail behind PageTrail breadcrumbs. A layout
  // effect, so the entry exists before any page's own effects name it.
  const navigationType = useNavigationType()
  const mainRef = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    const path = location.pathname + location.search + location.hash
    recordNavigation({ action: navigationType, key: location.key, idx, path })
    // Back / forward onto an entry with a remembered scroll — or a "return to the list"
    // push (#21) onto a page visited before — puts the scroll back.
    const scroll = scrollToRestore(getNavTrail(), {
      action: navigationType,
      idx,
      path,
      returning: arrivedByListReturn()
    })
    if (scroll?.length && mainRef.current) return restoreTrailScroll(mainRef.current, scroll)
  }, [location.key, location.pathname, location.search, location.hash, navigationType])
  // Remember where the page was scrolled (the outlet and the inner list the
  // person scrolled), so a crumb or Back returns to the same spot.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reset per history entry
  useEffect(() => {
    const root = mainRef.current
    if (!root) return
    const seen = new Map<string, number>()
    let timer: ReturnType<typeof setTimeout> | null = null
    const onScroll = (e: Event) => {
      const el = e.target instanceof Element ? e.target : null
      if (!el || !root.contains(el)) return
      const path = scrollPathOf(root, el)
      if (path === null) return
      seen.delete(path)
      seen.set(path, (el as HTMLElement).scrollTop)
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        setTrailScroll([...seen].slice(-4).map(([p, top]) => ({ path: p, top })))
      }, 200)
    }
    root.addEventListener('scroll', onScroll, { capture: true, passive: true })
    return () => {
      if (timer) clearTimeout(timer)
      root.removeEventListener('scroll', onScroll, { capture: true })
    }
  }, [location.key])

  useEffect(() => {
    // Following a favorite keeps you in Favorites. The panel otherwise jumps
    // to whichever category owns the destination, which throws away the list
    // the reader was working from — they chose the shortcut list, so leave
    // them in it until they pick a category themselves.
    setActiveCategory((current) => {
      if (current === 'favorites') return current
      return findCategoryForPath(location.pathname) ?? current
    })
    setFindQuery('')
    setDrawerOpen(false)
  }, [location.pathname])

  function handleCategoryClick(catId: string) {
    if (catId !== 'favorites') setOrganizing(false)
    if (catId !== activeCategory) setCustomizing(false)
    setFindQuery('')
    if (isPhone) {
      // In the drawer the panel never folds away: a category just switches.
      setActiveCategory(catId)
      localStorage.setItem(CATEGORY_KEY, catId)
      return
    }
    if (catId === activeCategory && !collapsed) {
      // clicking active category while panel is open → collapse
      setCollapsed(true)
      localStorage.setItem(SIDEBAR_KEY, 'true')
    } else if (collapsed) {
      // panel is hidden → expand and switch
      setActiveCategory(catId)
      localStorage.setItem(CATEGORY_KEY, catId)
      setCollapsed(false)
      localStorage.setItem(SIDEBAR_KEY, 'false')
    } else {
      setActiveCategory(catId)
      localStorage.setItem(CATEGORY_KEY, catId)
    }
  }

  function togglePanel() {
    if (isPhone) {
      setDrawerOpen(false)
      return
    }
    setCollapsed((prev) => {
      const next = !prev
      localStorage.setItem(SIDEBAR_KEY, String(next))
      return next
    })
  }

  const disabledPaths = useUiPermissions()
  // Special permissions (lib/permission-pages.ts): a holder is offered the admin pages their
  // permission opens; on those pages the guard waits for the list rather than send a holder away.
  const { access: pageAccess, state: pageAccessState } = usePageAccess()
  const serverFeatures = useServerFeatures()
  // A hub's tabs are one page: switching tabs keeps the hub mounted (no
  // page-enter replay, focus stays on the tab strip) and swaps only its body.
  const pageKey = hubForPath(location.pathname)?.hub.base ?? location.pathname

  // The reader's own shortcuts get their own place in the rail rather than
  // sitting on top of one category's nav — they cut across categories, so
  // living inside one of them was always the wrong shape. One instance for the
  // star and the panel, so an optimistic reorder never snaps back.
  const favoritesApi = useNavFavorites()
  const [organizing, setOrganizing] = useState(false)
  const [findQuery, setFindQuery] = useState('')

  const favoritesCategory: NavCategory = {
    id: 'favorites',
    icon: Star,
    label: 'Favorites',
    hint: 'Your pinned pages, in your order',
    items: favoritesApi.favorites.items.map((f) => ({
      icon: iconForPath(f.path) ?? Star,
      label: f.label,
      to: f.path,
      section: f.group ?? undefined
    }))
  }

  const openOrganize = () => {
    setActiveCategory('favorites')
    localStorage.setItem(CATEGORY_KEY, 'favorites')
    setCollapsed(false)
    localStorage.setItem(SIDEBAR_KEY, 'false')
    setFindQuery('')
    setOrganizing(true)
  }

  // A hub entry shows while any of its tabs is allowed, and opens the first
  // allowed one (a role's ui_permissions key hub tabs by their old paths).
  // Then the person's own sidebar layout (#3227: pin / hide / order), else their
  // role's starter — applied AFTER the permission cut, so it only ever
  // rearranges what the role may open.
  const navLayout = useNavLayout()
  const [customizing, setCustomizing] = useState(false)
  const permitted = permittedCategories(navCategories, disabledPaths, serverFeatures, pageAccess)
  // Main sections: the person's order, minus the ones they hid (never all of them).
  const visibleCategories = applyRail(
    applyNavLayout(permitted, navLayout.effective),
    navLayout.effective
  )

  const railCategories = [favoritesCategory, ...visibleCategories]
  const activeCat =
    railCategories.find((c) => c.id === activeCategory) ?? visibleCategories[0] ?? favoritesCategory

  const panelItems: NavItem[] =
    activeCategory === 'favorites'
      ? favoritesCategory.items
      : activeCategory === 'system'
        ? [
            ...(activeCat?.items ?? []),
            ...extensionNavItems.map((e) => ({
              icon: e.icon,
              label: e.label,
              to: e.href,
              section: 'Extensions'
            })),
            ...cloudNavItems.map((e) => ({
              icon: e.icon,
              label: e.label,
              to: e.href,
              section: 'Account'
            }))
          ]
        : activeCat.items

  const customizeCategory =
    activeCategory === 'favorites' ? null : (permitted.find((c) => c.id === activeCat.id) ?? null)

  const displayName = cleanRecording
    ? DEMO_USER.name
    : [user?.first_name, user?.last_name].filter(Boolean).join(' ') || user?.email || '?'
  const initials = cleanRecording
    ? DEMO_USER.initials
    : [user?.first_name?.[0], user?.last_name?.[0]].filter(Boolean).join('').toUpperCase() ||
      user?.email?.[0]?.toUpperCase() ||
      '?'
  const displayEmail = cleanRecording ? DEMO_USER.email : user?.email

  return (
    <RealtimeContext.Provider value={adminRealtime}>
      {/* Hub pages re-read on every Hub write (the `hub` ops topic). A child of the provider: a
          hook in this component's own body runs above it and never gets the socket. The
          standalone Hub's fleet strip shows on every page, so there it is always on. */}
      <HubLiveSync enabled={hubProduct || location.pathname.startsWith('/hub')} />
      <TooltipProvider delayDuration={150}>
        {/* User extension app-components */}
        {extensionPlugins
          .flatMap((p) => (p.slots?.['app-component'] ? [p.slots['app-component'].component] : []))
          .map((Comp, i) => (
            <Comp key={`ext-${i}`} />
          ))}
        {/* Cloud extension app-components — rendered separately, always present */}
        {cloudPlugins
          .flatMap((p) => (p.slots?.['app-component'] ? [p.slots['app-component'].component] : []))
          .map((Comp, i) => (
            <Comp key={`cloud-${i}`} />
          ))}
        {/* relative (here and on the page outlet): absolute descendants — every sr-only label —
            need a containing block inside the app, or they anchor to the page, escape the
            overflow-hidden shell and stretch the document past its end (profile, layout editor). */}
        <div className='relative flex h-screen flex-col overflow-hidden bg-secondary'>
          {/* API redeploy notice — clears itself once this tab reloads onto the
            new build (see the shared api-version watcher). */}
          <ApiUpdateBanner
            appName='Nivaro'
            releaseNotesUrl={(u) =>
              `/docs/releases?since=${encodeURIComponent(u.from ?? '')}&to=${encodeURIComponent(u.version)}`
            }
          />
          <ViewAsBar />
          {popout && <PopoutBar />}
          <DevStaleBanner />
          <RecorderBadge />
          <FloatingReplaySlot />
          <SessionExpiryWatcher />
          <OfflineBanner />
          {/* #2840 / #2856 — browser chaos mode: the panel + the "on" pill (portals to body). */}
          <ClientChaosToolbar user={authUser} />
          <RealtimeStatusBanner />
          {/* Right after the reconnect strip: the two stack, never overlay (review r-1116b). */}
          <SystemBusy />
          <DbOutageBanner />
          <NivaroProvider client={announcementsClient}>
            <AnnouncementBanner />
          </NivaroProvider>
          <IncidentBannerHost />
          <DrillBannerHost />
          {/* Hub recovery: a standby or fenced Hub says so on every page (pages/hub/recovery). */}
          <HubDrBanner enabled={serverFeatures.has('hub')} />
          {/* Realtime idea 24 — "Sharing with … · Stop" while a support screen share runs. */}
          <ScreenShareHost runtime={screenShareRuntime} />
          {/* Standalone Hub: a top bar with the Hub sections and the fleet strip replace the
              icon rail + panel (the <aside> below is hidden). */}
          {hubProduct && !popout && (
            <>
              <HubTopBar
                items={[
                  ...permitted.flatMap((c) => c.items),
                  ...extensionNavItems.map((e) => ({ icon: e.icon, label: e.label, to: e.href })),
                  ...cloudNavItems.map((e) => ({ icon: e.icon, label: e.label, to: e.href }))
                ]}
                disabled={disabledPaths}
                user={{ id: user?.id, name: displayName, email: displayEmail, initials }}
                logoUrl={settings?.brand_logo ? `/api/files/${settings.brand_logo}` : null}
                chat={<TeamChatDock />}
                tools={
                  <>
                    <ScreenRefreshButton variant='rail' />
                    <WatchListButton variant='rail' />
                    <InstanceSwitcher collapsed />
                  </>
                }
                accountExtras={
                  <>
                    <NivaroProvider client={announcementsClient}>
                      <DoNotDisturbRow />
                    </NivaroProvider>
                    <ChaosMenuRow user={authUser} />
                  </>
                }
              />
              <HubFleetStrip />
            </>
          )}
          <div className='flex min-h-0 flex-1 overflow-hidden'>
            <a
              href='#main-content'
              className='sr-only focus:not-sr-only focus:absolute focus:z-50 focus:top-2 focus:left-2 focus:rounded focus:bg-nvr-cyan focus:px-3 focus:py-1.5 focus:text-xs focus:font-semibold focus:text-white'
            >
              Skip to main content
            </a>

            {/* ─── Sidebar ──────────────────────────────────────────────── */}
            {/* Phone shell: a backdrop behind the open drawer; a tap on it closes the drawer. */}
            {drawerShown && !popout && (
              <div
                aria-hidden
                data-nav-drawer-backdrop
                onClick={() => setDrawerOpen(false)}
                className='fixed inset-0 z-40 bg-black/45 md:hidden'
              />
            )}
            <aside
              ref={asideRef}
              id='app-nav-drawer'
              data-nav-drawer={isPhone ? (drawerOpen ? 'open' : 'closed') : undefined}
              aria-label='Navigation'
              role={isPhone ? 'dialog' : undefined}
              tabIndex={isPhone ? -1 : undefined}
              inert={isPhone && !drawerOpen ? true : undefined}
              onKeyDown={trapDrawerFocus}
              className={cn(
                'flex h-screen shrink-0 overflow-hidden bg-nvr-navy outline-none dark:bg-[#090c10]',
                // Below md: off-canvas drawer over the page, closed unless opened.
                'max-md:fixed max-md:inset-y-0 max-md:left-0 max-md:z-50 max-md:h-[100dvh] max-md:max-w-[88vw] max-md:shadow-2xl max-md:transition-transform max-md:duration-200 max-md:ease-out motion-reduce:max-md:transition-none',
                isPhone && !drawerOpen && 'max-md:invisible max-md:-translate-x-full',
                (popout || hubProduct) && 'hidden'
              )}
            >
              {/* Icon rail — always 52px */}
              <div className='flex w-[52px] shrink-0 flex-col items-center border-r border-white/[0.07]'>
                {/* Logo mark */}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <div className='flex h-14 w-full shrink-0 cursor-default items-center justify-center border-b border-white/[0.07]'>
                      {settings?.brand_logo ? (
                        <img
                          src={`/api/files/${settings.brand_logo}`}
                          alt={projectName}
                          className='max-h-8 max-w-[40px] object-contain'
                        />
                      ) : (
                        <div className='flex h-7 w-7 items-center justify-center rounded-md bg-nvr-cyan'>
                          <NivaroMark size={16} color='#172940' />
                        </div>
                      )}
                    </div>
                  </TooltipTrigger>
                  <TooltipContent side='right' sideOffset={8}>
                    {projectName}
                  </TooltipContent>
                </Tooltip>

                {/* Workspace dot */}
                <div className='flex w-full shrink-0 justify-center border-b border-white/[0.07] px-1.5 py-2 h-12'>
                  <WorkspaceSwitcher />
                </div>

                {/* Category buttons */}
                <nav
                  className='flex min-h-0 w-full flex-1 flex-col gap-0.5 overflow-y-auto pb-3'
                  aria-label='Navigation categories'
                >
                  {railCategories.map((cat, ci) => {
                    // A rule between the day-to-day categories and the ones
                    // for running the instance itself.
                    const startsPlatform =
                      cat.zone === 'platform' && railCategories[ci - 1]?.zone !== 'platform'
                    const hasActive = cat.items.some((item) =>
                      isActiveRoute(item.to, location.pathname)
                    )
                    const isSelected = activeCategory === cat.id
                    const panelOpen = isSelected && !collapsed
                    return (
                      <Fragment key={cat.id}>
                        {startsPlatform && (
                          <div
                            className='mx-auto my-1.5 h-px w-6 shrink-0 bg-white/[0.12]'
                            aria-hidden
                          />
                        )}
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <button
                              type='button'
                              onClick={() => handleCategoryClick(cat.id)}
                              aria-pressed={panelOpen}
                              aria-label={cat.label}
                              className={cn(
                                // Full-bleed rows — active background spans the entire rail width
                                'relative flex h-9 w-full items-center justify-center transition-colors duration-100',
                                panelOpen
                                  ? 'bg-nvr-cyan/[0.15] text-nvr-cyan'
                                  : 'text-slate-400 hover:bg-white/[0.05] hover:text-slate-200'
                              )}
                            >
                              <cat.icon className='h-[15px] w-[15px]' />
                              {hasActive && !panelOpen && (
                                <span className='absolute bottom-1.5 left-1/2 h-1 w-1 -translate-x-1/2 rounded-full bg-nvr-cyan/70' />
                              )}
                            </button>
                          </TooltipTrigger>
                          <TooltipContent side='right' sideOffset={8} className='max-w-[220px]'>
                            <span className='font-semibold'>
                              {t(`nav.${cat.label}`, cat.label)}
                            </span>
                            {cat.hint && (
                              <span className='mt-0.5 block text-[11px] font-normal opacity-75'>
                                {cat.hint}
                              </span>
                            )}
                          </TooltipContent>
                        </Tooltip>
                      </Fragment>
                    )
                  })}
                </nav>

                {/* Footer utilities */}
                <div className='flex shrink-0 flex-col items-center gap-0.5 border-t border-white/[0.07] px-1.5 py-2'>
                  <TeamChatDock />
                  {/* Realtime idea 12: refresh this page's data in place (never the page). */}
                  <ScreenRefreshButton variant='rail' />
                  {serverFeatures.has('hub_switcher') && <HubSwitcher variant='rail' />}
                  <NotificationBell collapsed compact />
                  {/* rt5: the watch list (dot = a pinned record changed while it was closed). */}
                  <WatchListButton variant='rail' />
                  {/* Beside chat and the bell rather than buried in System: "what
                  changed" is something people reach for from anywhere, not a
                  configuration screen they navigate to. */}
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Link
                        to='/docs/releases'
                        aria-label='Changelog'
                        className={cn(
                          'flex h-8 w-8 items-center justify-center rounded-md transition-colors hover:bg-white/[0.05] hover:text-white',
                          location.pathname === '/docs/releases'
                            ? 'bg-white/[0.08] text-white'
                            : 'text-slate-400'
                        )}
                      >
                        <ScrollText className='h-[15px] w-[15px]' />
                      </Link>
                    </TooltipTrigger>
                    <TooltipContent side='right'>Changelog</TooltipContent>
                  </Tooltip>
                  <InstanceSwitcher collapsed />
                  <ThemeSwitcher collapsed />
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type='button'
                        onClick={togglePanel}
                        aria-label={
                          isPhone
                            ? 'Close navigation'
                            : collapsed
                              ? 'Expand sidebar'
                              : 'Collapse sidebar'
                        }
                        className='flex h-8 w-8 items-center justify-center rounded-md text-slate-400 transition-colors hover:bg-white/[0.05] hover:text-white'
                      >
                        {collapsed ? (
                          <PanelLeftOpen className='h-[15px] w-[15px]' />
                        ) : (
                          <PanelLeftClose className='h-[15px] w-[15px]' />
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side='right' sideOffset={8}>
                      {isPhone
                        ? 'Close navigation'
                        : collapsed
                          ? 'Expand sidebar'
                          : 'Collapse sidebar'}
                    </TooltipContent>
                  </Tooltip>
                </div>

                {/* User avatar */}
                <div className='flex w-full shrink-0 justify-center border-t border-white/[0.07] px-1.5 py-2.5'>
                  <Popover>
                    <PopoverTrigger asChild>
                      <button
                        type='button'
                        aria-label={`Account menu: ${displayName}`}
                        className='relative inline-flex cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan'
                      >
                        {dndOn && <DndMark className='absolute -right-1 -top-1 z-10' />}
                        <UserAvatar
                          userId={user?.id}
                          alt={displayName}
                          className='h-7 w-7'
                          fallback={
                            <Avatar className='h-7 w-7'>
                              <AvatarFallback className='bg-white/[0.15] text-[10px] font-bold text-white'>
                                {initials}
                              </AvatarFallback>
                            </Avatar>
                          }
                        />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent side='right' sideOffset={12} className='w-52 p-3'>
                      <div className='flex items-center gap-2.5'>
                        <UserAvatar
                          userId={user?.id}
                          alt={displayName}
                          className='h-8 w-8'
                          fallback={
                            <Avatar className='h-8 w-8 shrink-0'>
                              <AvatarFallback className='bg-nvr-cyan/[0.15] text-[11px] font-bold text-nvr-navy dark:bg-nvr-cyan/20 dark:text-nvr-cyan'>
                                {initials}
                              </AvatarFallback>
                            </Avatar>
                          }
                        />
                        <div className='min-w-0'>
                          <p className='truncate text-[13px] font-medium text-slate-900'>
                            {displayName}
                          </p>
                          <p className='truncate text-[11px] text-slate-500'>{displayEmail}</p>
                        </div>
                      </div>
                      <div className='my-2.5 border-t border-slate-100' />
                      <NivaroProvider client={announcementsClient}>
                        <DoNotDisturbRow />
                      </NivaroProvider>
                      <Link
                        to='/profile'
                        className='flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900'
                      >
                        <UserRound className='h-3.5 w-3.5' />
                        My Profile
                      </Link>
                      <ChaosMenuRow user={authUser} />
                      <button
                        type='button'
                        onClick={logout}
                        className='flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900'
                      >
                        <LogOut className='h-3.5 w-3.5' />
                        Sign out
                      </button>
                    </PopoverContent>
                  </Popover>
                </div>
              </div>

              {/* Category panel — slides in/out */}
              <div
                className={cn(
                  'overflow-hidden border-r border-white/[0.07] transition-[width] duration-200 ease-out motion-reduce:transition-none',
                  collapsed ? 'w-0' : 'w-[192px]'
                )}
              >
                <div className='flex h-full w-[192px] flex-col'>
                  {/* Panel header */}
                  <div className='flex h-14 shrink-0 items-center justify-between gap-1.5 border-b border-white/[0.07] pl-4 pr-2.5'>
                    <div className='min-w-0'>
                      <p className='truncate text-[11px] font-medium leading-tight text-slate-400'>
                        {projectName}
                      </p>
                      <p className='truncate text-[13.5px] font-semibold leading-tight tracking-[-0.01em] text-white'>
                        {t(`nav.${activeCat.label}`, activeCat.label)}
                      </p>
                    </div>
                    <div className='flex shrink-0 items-center gap-0.5'>
                      {activeCategory === 'favorites' &&
                        (favoritesApi.favorites.items.length > 0 ||
                          favoritesApi.favorites.groups.length > 0) &&
                        !organizing && (
                          <button
                            type='button'
                            onClick={() => setOrganizing(true)}
                            className='rounded px-1.5 py-0.5 text-[11px] font-medium text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60'
                          >
                            Organize
                          </button>
                        )}
                      {customizeCategory && !customizing && (
                        <button
                          type='button'
                          onClick={() => {
                            setFindQuery('')
                            setCustomizing(true)
                          }}
                          aria-label='Customize this panel'
                          data-tip='Customize this panel'
                          data-nav-customize-open
                          className='flex h-6 w-6 items-center justify-center rounded text-slate-400 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60'
                        >
                          <SlidersHorizontal className='h-3.5 w-3.5' />
                        </button>
                      )}
                      <FavoritePinButton {...favoritesApi} onOrganize={openOrganize} />
                    </div>
                  </div>

                  {customizing && customizeCategory && (
                    <NavCustomizePanel
                      category={customizeCategory}
                      sections={permitted}
                      layoutApi={navLayout}
                      onDone={() => setCustomizing(false)}
                    />
                  )}

                  {!organizing && !(customizing && customizeCategory) && (
                    <NavFind
                      query={findQuery}
                      onQuery={setFindQuery}
                      categories={railCategories.map((c) =>
                        c.id === activeCat.id ? { ...c, items: panelItems } : c
                      )}
                    />
                  )}

                  {/* Nav items — no horizontal padding so active rows span full width */}
                  {!findQuery.trim() && !(customizing && customizeCategory) && (
                    <nav
                      className='min-h-0 flex-1 overflow-y-auto pb-4 pt-1'
                      aria-label={`${activeCat.label} navigation`}
                    >
                      {activeCategory === 'favorites' ? (
                        <FavoritesPanel
                          {...favoritesApi}
                          organizing={organizing}
                          setOrganizing={setOrganizing}
                        />
                      ) : (
                        <div className='space-y-0.5'>
                          {panelItems.map((item, idx) => (
                            <div key={item.to}>
                              {item.section && item.section !== panelItems[idx - 1]?.section && (
                                <p
                                  className={cn(
                                    'px-4 pb-1 text-[11px] font-semibold text-slate-400',
                                    idx > 0 ? 'mt-3.5' : 'mt-0.5'
                                  )}
                                >
                                  {item.section}
                                </p>
                              )}
                              <PanelLink icon={item.icon} label={item.label} to={item.to} />
                            </div>
                          ))}
                          {panelItems.length === 0 && (
                            <p className='px-4 py-2 text-[12px] leading-snug text-slate-500'>
                              Everything here is hidden. Use Customize to bring pages back.
                            </p>
                          )}
                        </div>
                      )}
                      {!organizing && <RecentNav />}
                    </nav>
                  )}
                </div>
              </div>
            </aside>

            {/* ─── Main area ───────────────────────────────────────────── */}
            <main
              id='main-content'
              ref={mainRef}
              className='flex min-w-0 flex-1 flex-col overflow-hidden bg-secondary'
            >
              {/* Phone shell: a slim top bar with the menu button that opens the drawer. */}
              {!popout && !hubProduct && (
                <div
                  data-phone-topbar
                  className='flex h-12 shrink-0 items-center gap-2 border-b border-white/[0.07] bg-nvr-navy px-2 dark:bg-[#090c10] md:hidden'
                >
                  <button
                    ref={menuButtonRef}
                    type='button'
                    onClick={() => setDrawerOpen((o) => !o)}
                    aria-label={drawerOpen ? 'Close navigation' : 'Open navigation'}
                    aria-expanded={drawerOpen}
                    aria-controls='app-nav-drawer'
                    data-phone-menu
                    className='flex h-10 w-10 items-center justify-center rounded-md text-slate-300 transition-colors hover:bg-white/[0.06] hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-nvr-cyan/60'
                  >
                    {drawerOpen ? <X className='h-5 w-5' /> : <Menu className='h-5 w-5' />}
                  </button>
                  {settings?.brand_logo ? (
                    <img
                      src={`/api/files/${settings.brand_logo}`}
                      alt=''
                      className='max-h-6 max-w-[32px] object-contain'
                    />
                  ) : (
                    <div className='flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-nvr-cyan'>
                      <NivaroMark size={14} color='#172940' />
                    </div>
                  )}
                  <p className='min-w-0 truncate text-[14px] font-semibold tracking-[-0.01em] text-white'>
                    {projectName}
                  </p>
                </div>
              )}
              <HelpVideoHost>
                {/* Before the page outlet on purpose: see RouteTitle. */}
                <RouteTitle
                  pathname={location.pathname}
                  projectName={settings?.project_name}
                  hub={hubProduct}
                />
                {/* #18: the screen's best help video ("Watch: … (2:10)") when a
                    strong match is unwatched; renders nothing otherwise. */}
                <HelpVideoMatchChip
                  path={location.pathname}
                  className='flex shrink-0 justify-end px-4 pt-2'
                />
                <PageErrorBoundary key={pageKey}>
                  <Suspense fallback={null}>
                    {pageAccessState === 'loading' &&
                    permissionPageFor(location.pathname) ? null : isPageHidden(
                        location.pathname,
                        disabledPaths,
                        pageAccess
                      ) ? (
                      <Navigate to='/' replace />
                    ) : (
                      <div
                        key={pageKey}
                        className='animate-page-enter relative flex-1 min-h-0 overflow-auto flex flex-col'
                      >
                        <Outlet />
                      </div>
                    )}
                  </Suspense>
                </PageErrorBoundary>
                {/* An error's Get help opens its dialog here, over the page — not Support in a new tab. */}
                <SupportDialogHost />
              </HelpVideoHost>
            </main>
            {/* rt5: the watch list dock — its own column beside the page, never over it. */}
            <PeekSheetProviders>
              <WatchDock />
            </PeekSheetProviders>
          </div>
        </div>
        {/* Outside the animated page wrapper on purpose — see bug-reporter.tsx. */}
        <BugReporter />
        {/* Instant `data-tip` tooltips on every page (profile, people pages, Traffic Map…).
            Pages that mount their own stay fine: one live instance owns the listener. */}
        <TipLayer />
        <CommandPalette />
        <KeyboardShortcuts />
        <ForceRefreshBanner />
        <LiveQueryBridge />
        {/* Realtime round 2: the waiting-on-you count in the tab title + icon (#20) and one
            polite screen-reader region for live changes (#22). Both honour Profile → Display. */}
        <TabCountHost />
        <LiveAnnouncer />
        <AutofillChips />
        <JobsTrayHost />
        <IntentPrefetchHost />
        <UserSyncHost />
        <OutboxHost userId={authUser?.id ?? null} />
        <HuddleCallHost />
        <SentViewHost />
        {/* Realtime #17: one record sheet for the whole app (My Work, the bell, notifications,
            search, record links in comments open records in it). */}
        <RecordPeekHost wrapSheet={(sheet) => <PeekSheetProviders>{sheet}</PeekSheetProviders>} />
      </TooltipProvider>
    </RealtimeContext.Provider>
  )
}

/** What the app record sheet's form needs (realtime #17): the pages provide these lower down. */
function PeekSheetProviders({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  const { user } = useAuth()
  return (
    <NivaroProvider client={announcementsClient}>
      <NavigationContext.Provider value={{ navigate, itemUrl: defaultItemUrl }}>
        <ItemEditAuthContext.Provider
          value={{ isAdmin: !!user?.is_admin, userId: String(user?.id ?? '') }}
        >
          {children}
        </ItemEditAuthContext.Provider>
      </NavigationContext.Provider>
    </NivaroProvider>
  )
}

/**
 * Remote client refresh (#285): an admin fired POST /realtime/force-refresh —
 * every connected client shows a countdown, then reloads. The listener side
 * lives in lib/socket.ts (window event), so this renders for followers too.
 * Also handles catchup:full (#266): the event journal couldn't cover a
 * reconnect gap, so every cached query refetches.
 */
/**
 * Session auto-extend (#386): the session cookie is `rolling`, so ANY request
 * refreshes it — this quietly guarantees one request per 10 minutes of real
 * user activity, so someone reading a long record never gets logged out
 * mid-thought. /api/version is the cheapest same-origin endpoint (no DB).
 */
function useSessionKeepalive() {
  useEffect(() => {
    let last = 0
    const onActivity = () => {
      const now = Date.now()
      if (now - last < 10 * 60_000) return
      last = now
      void fetch('/api/version', { credentials: 'include', cache: 'no-store' }).catch(() => {})
    }
    window.addEventListener('pointerdown', onActivity, { passive: true })
    window.addEventListener('keydown', onActivity, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', onActivity)
      window.removeEventListener('keydown', onActivity)
    }
  }, [])
}

/**
 * DB outage banner (#329): shown when any API call returns the fast
 * DB_UNAVAILABLE 503; clears itself by probing /api/health until the
 * database answers again.
 */
function DbOutageBanner() {
  const [down, setDown] = useState(false)
  useEffect(() => {
    const onDown = () => setDown(true)
    window.addEventListener('nvr:db-down', onDown)
    return () => window.removeEventListener('nvr:db-down', onDown)
  }, [])
  useEffect(() => {
    if (!down) return
    const t = setInterval(() => {
      void fetch('/api/health', { cache: 'no-store' })
        .then((r) => r.json())
        .then((d) => {
          if (d?.db?.status === 'connected') setDown(false)
        })
        .catch(() => {})
    }, 5000)
    return () => clearInterval(t)
  }, [down])
  if (!down) return null
  return (
    <div className='flex items-center justify-center gap-2 border-b border-red-300 bg-red-50 px-4 py-1.5 text-[12px] text-red-800 dark:border-red-500/40 dark:bg-red-500/10 dark:text-red-300'>
      <span className='h-1.5 w-1.5 animate-pulse rounded-full bg-red-500' />
      The database is unreachable — changes can't be saved right now. This clears automatically when
      it recovers.
    </div>
  )
}

/** #2450 — socket events refresh the queries that say what they read (`meta.live`). */
function LiveQueryBridge() {
  // ForceRefreshBanner below already refetches every query on nvr:catchup-full.
  useLiveQueryBridge({ reconcileOnCatchupFull: false })
  return null
}

function ForceRefreshBanner() {
  const qc = useQueryClient()
  useEffect(() => {
    const onCatchupFull = () => void qc.invalidateQueries()
    window.addEventListener('nvr:catchup-full', onCatchupFull)
    // #1720 — a permission change took live rooms away: re-read what is on screen.
    window.addEventListener('nvr:access-changed', onCatchupFull)
    return () => {
      window.removeEventListener('nvr:catchup-full', onCatchupFull)
      window.removeEventListener('nvr:access-changed', onCatchupFull)
    }
  }, [qc])
  return (
    <>
      <ForceReloadBanner />
      <SignOutNoteAfterSignIn />
      <EnvironmentEdge />
    </>
  )
}

// ─── Session-expiry warning (#199) ───────────────────────────────────────────
// Sessions are ROLLING, so any request refreshes them — including a TTL poll,
// which would keep an idle tab alive forever. Instead: read the TTL ONCE at
// mount (that single refresh is fine), then count down locally from the last
// real user interaction; a toast at <5 min offers Extend (one fetch resets
// the server clock, and we restart the local one).
function SessionExpiryWatcher() {
  const warnedRef = useRef(false)
  useEffect(() => {
    let ttlSeconds: number | null = null
    let lastActivity = Date.now()
    const onActivity = () => {
      lastActivity = Date.now()
      warnedRef.current = false
    }
    for (const ev of ['pointerdown', 'keydown'])
      window.addEventListener(ev, onActivity, { passive: true })
    void api
      .get<{ data: { ttl_seconds: number | null } }>('/security/my/session-ttl')
      .then((r) => {
        ttlSeconds = r.data.data.ttl_seconds
      })
      .catch(() => {})
    const timer = setInterval(() => {
      if (!ttlSeconds || warnedRef.current) return
      const remaining = ttlSeconds * 1000 - (Date.now() - lastActivity)
      if (remaining > 0 && remaining < 5 * 60_000) {
        warnedRef.current = true
        toast.warning('Your session expires in about 5 minutes.', {
          duration: 30_000,
          action: {
            label: 'Extend',
            onClick: () => {
              void api.get('/auth/me').then(() => {
                lastActivity = Date.now()
                warnedRef.current = false
                toast.success('Session extended')
              })
            }
          }
        })
      }
    }, 30_000)
    return () => {
      clearInterval(timer)
      for (const ev of ['pointerdown', 'keydown']) window.removeEventListener(ev, onActivity)
    }
  }, [])
  return null
}

/**
 * Golden-path recorder badge (#73): while a recording is on, a fixed pill
 * says so on every route and links back to the recorder — the recorder lives
 * in a module-level singleton, so leaving its page does not stop it.
 */
function RecorderBadge() {
  const rec = useSyncExternalStore(subscribeRecorder, getRecorderState, getRecorderState)
  if (!rec.recording) return null
  return (
    <Link
      to='/dev-tools'
      data-nvr-dock-aware
      className='fixed bottom-4 right-4 z-[120] inline-flex items-center gap-2 rounded-full border border-red-200 bg-white px-3 py-1.5 text-[11.5px] font-medium text-red-600 shadow-lg hover:bg-red-50 dark:border-red-500/30 dark:bg-card dark:text-red-300'
      data-e2e-recorder
      data-e2e-badge={rec.steps.length}
      data-nvr-recording-hide
    >
      <span className='h-2 w-2 animate-pulse rounded-full bg-red-500' />
      Recording · {rec.steps.length} step{rec.steps.length === 1 ? '' : 's'}
    </Link>
  )
}

/** One help-video recorder for the whole app, above the page outlet, so a
 *  recording survives navigating between pages. */
/**
 * Per-page browser title, "Users — <project> | Nivaro" (a11y A11Y-10). Rendered as an
 * earlier sibling of the page outlet so its effect runs BEFORE the page's own: pages that
 * title themselves (hub tabs, records) read the " — <app>" / " · " tail and build on it.
 */
function RouteTitle({
  pathname,
  projectName,
  hub = false
}: {
  pathname: string
  projectName: string | null | undefined
  /** Standalone Hub: "<label> — Nivaro Hub" (the "Hub · " lead comes from lib/hub-product). */
  hub?: boolean
}) {
  useEffect(() => {
    if (!projectName && !hub) return
    // A name nobody chose ("Nivaro", the database default "Nivaro CMS") is no name on a Hub.
    const app = hub
      ? isStockProjectName(projectName)
        ? 'Nivaro Hub'
        : `${projectName} | Nivaro Hub`
      : `${projectName} | Nivaro`
    const label = pageLabelForPath(pathname)
    document.title = label ? `${label} — ${app}` : app
  }, [pathname, projectName, hub])
  return null
}

function HelpVideoHost({ children }: { children: ReactNode }) {
  const navigate = useNavigate()
  return (
    <NivaroProvider client={announcementsClient}>
      <NavigationContext.Provider
        value={{
          navigate: (path) => navigate(path),
          itemUrl: defaultItemUrl,
          helpVideosPath: '/help-videos'
        }}
      >
        <HelpVideoRecordingProvider>
          <AskPanelHost>{children}</AskPanelHost>
        </HelpVideoRecordingProvider>
      </NavigationContext.Provider>
    </NivaroProvider>
  )
}

/**
 * One person, many tabs (#2383 #2434 #2435): reading a notification or chat room, or saving a
 * preference, in one tab or device applies in the others at once; and only the most recently
 * used tab plays a sound. A "View as" tab is someone else, so it keeps its own channels.
 */
function UserSyncHost() {
  const { user, refetch } = useAuth()
  // Keyed by the signed-in person (plus View-as): after a user switch a stale tab of the
  // previous person can never share a channel with this one.
  const scope = `${user?.id ?? ''}${readMasquerade() ? ':as' : ''}`
  configureUserSync(scope)
  configureTabSound(scope)
  return (
    <NivaroProvider client={announcementsClient}>
      <UserSyncInner onPrefsChanged={() => void refetch()} />
      {/* Realtime round 3 #24 — Profile → Display → Live updates (Normal / Calm / Off). */}
      <LivePreferenceHost />
    </NivaroProvider>
  )
}

/** #2846 — the "Drill running" strip while a chaos fault is armed (Stop link for admins → /chaos). */
/** rrweb, loaded only when a screen share starts or a support person opens one. */
const screenShareRuntime: ScreenShareRuntime = {
  loadRecord: async () => (await import('rrweb')).record as never,
  loadReplayer: async () => (await import('rrweb')).Replayer as never
}

function DrillBannerHost() {
  const navigate = useNavigate()
  const { user } = useAuth()
  return (
    <NivaroProvider client={announcementsClient}>
      <NavigationContext.Provider
        value={{ navigate: (path) => navigate(path), itemUrl: defaultItemUrl }}
      >
        <DrillBanner stopHref='/chaos' canStop={!!user?.is_admin} />
      </NavigationContext.Provider>
    </NivaroProvider>
  )
}

/** Incident mode banner (#2016): administrators only; in the banner stack, above the outlet. */
function IncidentBannerHost() {
  const navigate = useNavigate()
  const { user } = useAuth()
  return (
    <NivaroProvider client={announcementsClient}>
      <NavigationContext.Provider
        value={{ navigate: (path) => navigate(path), itemUrl: defaultItemUrl }}
      >
        <IncidentBanner enabled={!!user?.is_admin} />
      </NavigationContext.Provider>
    </NivaroProvider>
  )
}

function UserSyncInner({ onPrefsChanged }: { onPrefsChanged: () => void }) {
  useUserSync({ onPrefsChanged })
  return null
}

/** Prefetch on intent (#2448, #3230): resting on a link loads its screen's code; a record link
 *  also warms the record and its layout, a list link the list's metadata (capped per minute,
 *  at most two in flight, see @nivaro/shared lib/prefetch). */
function IntentPrefetchHost() {
  const qc = useQueryClient()
  useIntentPrefetch({
    qc,
    client: announcementsClient,
    matchRecord: adminRecordTarget,
    matchList: adminListTarget,
    preloadRoute
  })
  return null
}

/** Incoming huddle calls (#2843): one layer for the whole app, above every page,
 *  inside the realtime adapter; the chat dock's room opener takes Accept to the room. */
function HuddleCallHost() {
  return (
    <NivaroProvider client={announcementsClient}>
      <HuddleCallLayer />
    </NivaroProvider>
  )
}

/** Send my view: a colleague's view arrives as a quiet card while this app is open. */
function SentViewHost() {
  const navigate = useNavigate()
  if (readMasquerade()) return null
  return (
    <NivaroProvider client={announcementsClient}>
      <SentViewCards routes={NOTIF_ROUTES} onNavigate={(p) => navigate(p)} />
    </NivaroProvider>
  )
}

/** The Jobs tray (#1724): long things the person started, on every page. */
function JobsTrayHost() {
  const navigate = useNavigate()
  return (
    <NivaroProvider client={announcementsClient}>
      <NavigationContext.Provider
        value={{ navigate: (path) => navigate(path), itemUrl: defaultItemUrl }}
      >
        <JobsTray />
      </NavigationContext.Provider>
    </NivaroProvider>
  )
}

/** Document-autofill runs follow the person across pages; a click opens the
 *  new-record form on the run (the form takes the dialog from there). */
function AutofillChips() {
  const navigate = useNavigate()
  return (
    <AutofillRunsChip
      onOpen={(run) => navigate(`/collections/${run.collection}/new?autofill=${run.id}`)}
    />
  )
}

/** Offline record saves (#1678) replay from any page; a conflict's Review opens the record. */
function OutboxHost({ userId }: { userId: string | null }) {
  const navigate = useNavigate()
  const onOpenRecord = useCallback(
    (collection: string, itemId: string) => navigate(defaultItemUrl({ collection, itemId })),
    [navigate]
  )
  return (
    <NivaroProvider client={announcementsClient}>
      <RecordOutboxHost userId={userId} onOpenRecord={onOpenRecord} />
    </NivaroProvider>
  )
}

/** The slim strip of a popped-out record window (#2131). */
function PopoutBar() {
  return (
    <div
      data-record-popout-bar
      data-nvr-recording-hide='always'
      className='flex shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-4 py-1 text-[11.5px] text-slate-500 dark:border-border dark:bg-card dark:text-slate-400'
    >
      <span>Popped-out record — stays live and in step with your main window.</span>
      <button
        type='button'
        onClick={() => {
          if (!focusPopoutOpener()) window.open('/', '_blank')
        }}
        className='ml-auto h-6 rounded-md px-2 font-medium text-slate-600 hover:bg-muted dark:text-slate-300'
      >
        Main window
      </button>
    </div>
  )
}

/** User menu → Browser chaos (#2856): only where the chaos gate lets this person use it. */
function ChaosMenuRow({ user }: { user: Parameters<typeof useClientChaosGate>[0] }) {
  const gate = useClientChaosGate(user)
  if (!gate.allowed) return null
  return (
    <button
      type='button'
      onClick={openClientChaosToolbar}
      className='flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-[13px] text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900'
    >
      <Unplug className='h-3.5 w-3.5' />
      <span className='flex-1 text-left'>Browser chaos</span>
      <kbd className='font-mono text-[10.5px] text-slate-400'>{CLIENT_CHAOS_SHORTCUT}</kbd>
    </button>
  )
}
