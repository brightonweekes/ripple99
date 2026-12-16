import {
  AlertTriangle,
  BookMarked,
  Cloud,
  Crown,
  FolderOpen,
  Home,
  Layers,
  LayoutDashboard,
  LogIn,
  RefreshCw,
  ScanLine,
  Search,
  Users,
  Waves,
  X,
} from 'lucide-react';
import { useEffect, useRef } from 'react';
import { canHaveSecondCommander, getCombinedColorIdentity } from '../search/commanderRules.js';
import type { CompactCard } from '../types/card.js';
import type { CloudUser, SyncStatus, UserProfile } from '../types/cloud.js';
import type { WorkspaceTab } from '../types/deck.js';
import type { SyncStatusPayload } from '../types/search.js';
import { ColorIdentityBadges } from './ManaSymbol.js';
import { Ripple99Logo } from './Ripple99Logo.js';

interface HeaderBarProps {
  query: string;
  onQueryChange: (query: string) => void;
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  commanders: readonly CompactCard[];
  totalDeckCards: number;
  syncStatus: SyncStatusPayload;
  cloudUser?: CloudUser | null;
  cloudProfile?: UserProfile | null;
  cloudSyncStatus?: SyncStatus;
  isCloudSyncing?: boolean;
  conflictCount?: number;
  incomingFriendRequestsCount?: number;
  onOpenDeckDrawer: () => void;
  onOpenDeckManager: () => void;
  onOpenScanner?: () => void;
  onOpenFriends?: () => void;
  onOpenCloudAuthOrAccount?: () => void;
  onMatchCommanderSynergy: () => void;
  onFindPartner: () => void;
  onClearCommanders: () => void;
}

export function HeaderBar({
  query,
  onQueryChange,
  activeTab,
  onTabChange,
  commanders,
  totalDeckCards,
  syncStatus,
  cloudUser = null,
  cloudProfile = null,
  cloudSyncStatus = 'local',
  isCloudSyncing = false,
  conflictCount = 0,
  incomingFriendRequestsCount = 0,
  onOpenDeckDrawer,
  onOpenDeckManager,
  onOpenScanner,
  onOpenFriends,
  onOpenCloudAuthOrAccount,
  onMatchCommanderSynergy,
  onFindPartner,
  onClearCommanders,
}: HeaderBarProps) {
  const headerRef = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = headerRef.current;
    if (!el || typeof document === 'undefined') return;

    const syncHeaderHeight = () => {
      const height = Math.floor(el.getBoundingClientRect().height);
      if (height > 0) {
        document.documentElement.style.setProperty('--app-header-height', `${height}px`);
      }
    };

    syncHeaderHeight();

    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(syncHeaderHeight);
      observer.observe(el);
      return () => observer.disconnect();
    }

    window.addEventListener('resize', syncHeaderHeight);
    return () => window.removeEventListener('resize', syncHeaderHeight);
  }, []);

  useEffect(() => {
    if (activeTab === 'home') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab]);

  const isHomeView = activeTab === 'home';
  const isReady = syncStatus.stage === 'ready';
  const combinedIdentity = getCombinedColorIdentity(commanders);
  const canPair = commanders.length === 1 && canHaveSecondCommander(commanders[0]!);

  return (
    <header
      ref={headerRef}
      className={`sticky top-0 z-30 border-b border-slate-800/90 ${
        isHomeView ? 'bg-slate-950' : 'bg-slate-950/92 backdrop-blur'
      }`}
    >
      <div className="mx-auto grid max-w-[2400px] grid-cols-[auto_1fr] items-center px-3 sm:px-4 md:grid-cols-[auto_auto_1fr] md:gap-x-3 xl:grid-cols-[auto_auto_minmax(0,1fr)_auto] 2xl:px-6">
        {/* Zone A: Brand (locked left across all tabs) */}
        <div className="col-start-1 row-start-1 flex h-12 shrink-0 items-center gap-2 whitespace-nowrap md:h-14">
          <Ripple99Logo className="h-7 w-7 sm:h-8 sm:w-8" />
          <div className="hidden min-[360px]:block">
            <h1 className="text-sm font-bold leading-tight tracking-tight text-slate-100">
              Ripple99
            </h1>
            <p className="hidden text-[11px] leading-tight text-slate-400 2xl:block">
              Build Decks, Not Piles
            </p>
          </div>
        </div>

        {/* Zone B: Primary 4-Tab Navigation (dedicated locked row on mobile, locked inline on md+) */}
        <nav
          aria-label="Primary"
          className="col-span-2 row-start-2 flex h-10 shrink-0 items-center pb-1.5 md:col-span-1 md:col-start-2 md:row-start-1 md:h-14 md:pb-0"
        >
          <div className="grid h-8 w-full grid-cols-4 items-center rounded-xl border border-slate-800 bg-slate-900 p-0.5 text-[11px] sm:text-xs md:inline-flex md:w-auto">
            <button
              type="button"
              onClick={() => onTabChange('home')}
              aria-current={activeTab === 'home' ? 'page' : undefined}
              className={`inline-flex h-full items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 font-semibold transition sm:px-2.5 ${
                activeTab === 'home'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Home className="hidden h-3 w-3 shrink-0 min-[360px]:inline sm:h-3.5 sm:w-3.5" />
              <span>Home</span>
            </button>
            <button
              type="button"
              onClick={() => onTabChange('search')}
              aria-current={activeTab === 'search' ? 'page' : undefined}
              className={`inline-flex h-full items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 font-semibold transition sm:px-2.5 ${
                activeTab === 'search'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <Search className="hidden h-3 w-3 shrink-0 min-[360px]:inline sm:h-3.5 sm:w-3.5" />
              <span>Catalog</span>
            </button>
            <button
              type="button"
              onClick={() => onTabChange('deck')}
              aria-current={activeTab === 'deck' ? 'page' : undefined}
              className={`inline-flex h-full items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 font-semibold transition sm:px-2.5 ${
                activeTab === 'deck'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <LayoutDashboard className="hidden h-3 w-3 shrink-0 min-[360px]:inline sm:h-3.5 sm:w-3.5" />
              <span>Studio</span>
            </button>
            <button
              type="button"
              onClick={() => onTabChange('collections')}
              data-testid="nav-collections-tab"
              aria-current={activeTab === 'collections' ? 'page' : undefined}
              className={`inline-flex h-full items-center justify-center gap-1 whitespace-nowrap rounded-lg px-1 font-semibold transition sm:px-2.5 ${
                activeTab === 'collections'
                  ? 'bg-amber-500 text-slate-950'
                  : 'text-slate-300 hover:text-white'
              }`}
            >
              <BookMarked className="hidden h-3 w-3 shrink-0 min-[360px]:inline sm:h-3.5 sm:w-3.5" />
              <span>Collections</span>
            </button>
          </div>
        </nav>

        {/* Zone D: Contextual Workspace Controls (hidden on Home; sub-row on < xl, middle track on xl+) */}
        {!isHomeView && (
          <div className="col-span-2 row-start-3 flex min-w-0 flex-wrap items-center gap-2 border-t border-slate-800/70 py-2 md:col-span-3 md:row-start-2 md:h-12 md:flex-nowrap md:py-0 xl:col-span-1 xl:col-start-3 xl:row-start-1 xl:h-14 xl:border-t-0">
            {/* Global Search Box */}
            <div className="relative order-1 min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  onQueryChange(e.target.value);
                  if (activeTab !== 'search' && e.target.value.trim().length > 0) {
                    onTabChange('search');
                  }
                }}
                placeholder='Search name, type, or "exact rules text" (press /)'
                className="h-8 w-full rounded-xl border border-slate-700/80 bg-slate-900 pl-8 pr-8 text-xs text-slate-100 placeholder-slate-500 outline-none transition focus:border-amber-400 sm:text-sm"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => onQueryChange('')}
                  aria-label="Clear search"
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Active Commander Pill */}
            {commanders.length > 0 && (
              <div className="order-3 flex h-8 min-w-0 basis-full items-center gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/10 px-2 text-xs md:order-2 md:ml-auto md:basis-auto md:shrink-0">
                <Crown className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                <span className="min-w-0 flex-1 truncate font-semibold text-amber-100 md:max-w-[140px] md:flex-none xl:max-w-[110px] 2xl:max-w-[160px] 3xl:max-w-[220px] 4xl:max-w-[280px]">
                  {commanders.map((c) => c.name.split(',')[0]).join(' + ')}
                </span>
                <ColorIdentityBadges colors={combinedIdentity} size="xs" />

                <button
                  type="button"
                  onClick={onMatchCommanderSynergy}
                  title="Explore Ripple — Starters, Payoffs & Hidden Gems"
                  className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md bg-violet-500/20 px-1.5 text-[11px] font-medium text-violet-200 ring-1 ring-violet-400/40 transition hover:bg-violet-500/30"
                >
                  <Waves className="h-3 w-3 text-violet-300" />
                  <span className="hidden sm:inline md:hidden 2xl:inline">Ripple</span>
                </button>

                {canPair && (
                  <button
                    type="button"
                    onClick={onFindPartner}
                    title="Find legal Partner or Background"
                    className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md bg-amber-500/20 px-1.5 text-[11px] font-medium text-amber-200 ring-1 ring-amber-400/40 transition hover:bg-amber-500/30"
                  >
                    <Users className="h-3 w-3" />
                    <span className="hidden sm:inline md:hidden 2xl:inline">Partner</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={onClearCommanders}
                  aria-label="Clear commander"
                  className="shrink-0 rounded p-0.5 text-amber-300/70 hover:bg-amber-500/20 hover:text-amber-100"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {/* Quick Deck Drawer Button */}
            <button
              type="button"
              onClick={onOpenDeckDrawer}
              className={`order-2 inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-700 bg-slate-900 px-2.5 text-xs font-semibold text-slate-100 transition hover:border-amber-400/60 hover:text-amber-200 md:order-3 ${
                commanders.length === 0 ? 'md:ml-auto' : ''
              }`}
            >
              <Layers className="h-3.5 w-3.5 text-amber-400" />
              <span>Deck</span>
              <span
                className={`rounded-md px-1.5 py-0.5 font-mono text-[11px] leading-none ${
                  totalDeckCards === 100
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : totalDeckCards > 100
                      ? 'bg-rose-500/20 text-rose-300'
                      : 'bg-slate-800 text-slate-300'
                }`}
              >
                {totalDeckCards}/100
              </span>
            </button>
          </div>
        )}

        {/* Zone C: Persistent Global Actions (locked right edge across all tabs) */}
        <div className="col-start-2 row-start-1 flex h-12 shrink-0 items-center justify-self-end gap-1.5 whitespace-nowrap sm:gap-2 md:col-start-3 md:row-start-1 md:h-14 xl:col-start-4 xl:row-start-1">
          {onOpenScanner && (
            <button
              type="button"
              onClick={onOpenScanner}
              data-testid="header-scan-button"
              title="Scan physical MTG cards with your camera or a photo"
              className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 px-2 text-xs font-semibold text-amber-200 transition hover:border-amber-400 hover:bg-amber-500/20 hover:text-amber-100 sm:px-2.5"
            >
              <ScanLine className="h-3.5 w-3.5 text-amber-400" />
              <span>Scan</span>
            </button>
          )}

          <button
            type="button"
            onClick={onOpenDeckManager}
            title="My Decks, Import/Export, & Share URL"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 text-xs font-semibold text-slate-200 transition hover:border-sky-400/60 hover:text-sky-200 sm:w-auto sm:px-2.5"
          >
            <FolderOpen className="h-3.5 w-3.5 text-sky-400" />
            <span className="hidden sm:inline">Decks</span>
          </button>

          {onOpenFriends && (
            <button
              type="button"
              onClick={onOpenFriends}
              title="Friends & Shared Decks"
              className="inline-flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-2 text-xs font-semibold text-slate-200 transition hover:border-indigo-400/60 hover:text-indigo-200 lg:px-2.5"
            >
              <Users className="h-3.5 w-3.5 text-indigo-400" />
              <span className="hidden lg:inline">Friends</span>
              {incomingFriendRequestsCount > 0 && (
                <span
                  data-testid="friends-request-badge"
                  className="inline-flex min-w-[18px] items-center justify-center rounded-full bg-amber-500 px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none text-slate-950"
                >
                  {incomingFriendRequestsCount}
                </span>
              )}
            </button>
          )}

          {onOpenCloudAuthOrAccount && (() => {
            if (!cloudUser) {
              return (
                <button
                  type="button"
                  onClick={onOpenCloudAuthOrAccount}
                  title="Sign in for cloud deck sync & friends"
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-2 text-xs font-semibold text-slate-200 transition hover:border-amber-400/60 hover:text-amber-200 sm:px-2.5"
                >
                  <LogIn className="h-3.5 w-3.5 text-amber-400" />
                  <span>Sign In</span>
                </button>
              );
            }

            const needsVerification = !cloudUser.emailVerified;
            const hasConflict = conflictCount > 0 || cloudSyncStatus === 'conflict';
            const handleLabel = cloudProfile?.handle
              ? `@${cloudProfile.handle}`
              : cloudUser.displayName || 'Account';

            if (needsVerification) {
              return (
                <button
                  type="button"
                  onClick={onOpenCloudAuthOrAccount}
                  title="Verify your email to enable cloud sync"
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-amber-500/50 bg-amber-500/15 px-2 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/25 sm:px-2.5"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
                  {cloudProfile?.handle && (
                    <span className="hidden max-w-[84px] truncate sm:inline">{handleLabel}</span>
                  )}
                  <span className="rounded bg-amber-500/30 px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wide text-amber-100">
                    Verify
                  </span>
                </button>
              );
            }

            if (hasConflict) {
              return (
                <button
                  type="button"
                  onClick={onOpenCloudAuthOrAccount}
                  title="Resolve cloud sync conflict"
                  className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-amber-500/60 bg-amber-500/20 px-2 text-xs font-semibold text-amber-100 transition hover:bg-amber-500/30 sm:px-2.5"
                >
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-300" />
                  <span className="hidden max-w-[84px] truncate sm:inline">{handleLabel}</span>
                  <span className="rounded bg-amber-500/35 px-1.5 py-0.5 text-[10px] font-bold uppercase leading-none tracking-wide text-amber-50">
                    Conflict{conflictCount > 1 ? ` (${conflictCount})` : ''}
                  </span>
                </button>
              );
            }

            const dotClass =
              cloudSyncStatus === 'error'
                ? 'bg-rose-400'
                : cloudSyncStatus === 'pending'
                  ? 'bg-amber-400'
                  : cloudSyncStatus === 'synced'
                    ? 'bg-emerald-400'
                    : 'bg-slate-400';

            const statusTitle = isCloudSyncing
              ? 'Syncing decks with cloud...'
              : cloudSyncStatus === 'synced'
                ? 'Cloud synced'
                : cloudSyncStatus === 'pending'
                  ? 'Local changes waiting to sync'
                  : cloudSyncStatus === 'error'
                    ? 'Cloud sync error — click to inspect'
                    : 'Signed in';

            return (
              <button
                type="button"
                onClick={onOpenCloudAuthOrAccount}
                title={statusTitle}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-2 text-xs font-semibold text-slate-200 transition hover:border-emerald-400/50 hover:text-white sm:px-2.5"
              >
                {isCloudSyncing ? (
                  <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
                ) : (
                  <Cloud className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                )}
                <span className="max-w-[56px] truncate min-[400px]:max-w-[84px] sm:max-w-[116px]">
                  {handleLabel}
                </span>
                <span
                  aria-label={statusTitle}
                  className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`}
                />
              </button>
            );
          })()}
        </div>
      </div>

      {/* Sync Progress Bar */}
      {!isReady && (
        <div className="border-t border-slate-800/80 bg-slate-900/80 px-4 py-1.5 2xl:px-6">
          <div className="mx-auto flex max-w-[2400px] items-center gap-3 text-xs">
            <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
              <div
                className="h-full bg-amber-400 transition-all duration-200"
                style={{ width: `${syncStatus.progressPercent}%` }}
              />
            </div>
            <span className="shrink-0 font-mono text-[11px] text-slate-300">
              {syncStatus.progressPercent}% · {syncStatus.message}
            </span>
          </div>
        </div>
      )}
    </header>
  );
}
