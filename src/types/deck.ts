import type { CompactCard, FunctionalRole, ManaColor } from './card.js';
import type { DeckVisibility, SyncStatus } from './cloud.js';

export type ViewMode = 'standard' | 'compact' | 'detailed';
export type WorkspaceTab = 'home' | 'search' | 'deck' | 'collections';
export type DeckGroupMode = 'role' | 'type' | 'cmc' | 'color';
export type RoleTargetKey = FunctionalRole | 'lands';
export type DeckRoleTargetOverrides = Partial<Record<RoleTargetKey, number>>;

export interface DeckCardEntry {
  card: CompactCard;
  quantity: number;
}

export interface DeckDraft {
  id: string;
  name: string;
  description?: string;
  commanders: CompactCard[];
  mainboard: Record<string, DeckCardEntry>;
  sideboard: Record<string, DeckCardEntry>;
  lockSearchToCommanderIdentity: boolean;
  roleTargets?: DeckRoleTargetOverrides;
  visibility?: DeckVisibility;
  sharedWithUids?: string[];
  ownerUid?: string | null;
  ownerHandle?: string;
  revision?: number;
  syncStatus?: SyncStatus;
  cloudUpdatedAt?: string;
  deletedAt?: string | null;
  synergyThemes?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface SavedDeckSummary {
  id: string;
  name: string;
  commanderIds: string[];
  commanderNames: string[];
  colorIdentity: ManaColor[];
  mainboardCount: number;
  sideboardCount: number;
  totalCards: number;
  createdAt: string;
  updatedAt: string;
}
