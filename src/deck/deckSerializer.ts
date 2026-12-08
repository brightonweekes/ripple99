import { generateDeckId } from '../db/deckDb.js';
import type { CompactCard } from '../types/card.js';
import type { DeckCardEntry, DeckDraft } from '../types/deck.js';

export type DeckSection = 'commander' | 'mainboard' | 'sideboard';

export interface ParsedDeckLine {
  name: string;
  quantity: number;
  section: DeckSection;
}

export interface ParsedDeckList {
  name?: string;
  lines: ParsedDeckLine[];
}

export interface ResolveCardsFn {
  (req: {
    ids?: string[];
    names?: string[];
  }): Promise<{ byId: Record<string, CompactCard>; byName: Record<string, CompactCard> }>;
}

export interface ResolvedDeckTextResult {
  draft: DeckDraft;
  importedCount: number;
  missingNames: string[];
}

const RE_SECTION_HEADER =
  /^(?:\/\/\s*)?(commander|commanders|command zone|mainboard|main deck|main|deck|sideboard|maybeboard|considering)\s*:?\s*$/i;
const RE_NAME_COMMENT = /^\/\/\s*Name\s*:\s*(.+)$/i;
const RE_LEADING_QTY = /^(?:(SB):\s*)?(\d+)x?\s+(.+)$/i;
const RE_CMDR_TAG = /\*CMDR\*|\[(?:commander|cmdr)\]/gi;
const RE_TRAIL_CATEGORY = /\s+(?:#|\^)[^*\n]*$/;
const RE_TRAIL_FOIL_OR_SET =
  /\s*(?:\*[FEACfeac]+\*|\([A-Za-z0-9]{2,6}\)(?:\s+[A-Za-z0-9★-]+)?|\[[A-Za-z0-9]{2,6}\](?:\s+[A-Za-z0-9★-]+)?)\s*$/;

function normalizeSectionHeader(headerWord: string): DeckSection {
  const lower = headerWord.toLowerCase();
  if (lower.startsWith('commander') || lower === 'command zone') return 'commander';
  if (lower === 'sideboard' || lower === 'maybeboard' || lower === 'considering') {
    return 'sideboard';
  }
  return 'mainboard';
}

function stripExportAnnotations(rawName: string): string {
  let clean = rawName.trim();
  clean = clean.replace(RE_TRAIL_CATEGORY, '').trim();
  for (let i = 0; i < 4; i++) {
    const next = clean.replace(RE_TRAIL_FOIL_OR_SET, '').trim();
    if (next === clean) break;
    clean = next;
  }
  return clean;
}

/**
 * Parses standard Commander decklist formats (Moxfield, Archidekt, MTGO) into structured lines.
 */
export function parseDeckListText(rawText: string): ParsedDeckList {
  const result: ParsedDeckList = { lines: [] };
  let activeSection: DeckSection = 'mainboard';

  const rawLines = rawText.split(/\r?\n/);
  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const nameMatch = RE_NAME_COMMENT.exec(trimmed);
    if (nameMatch?.[1]) {
      result.name = nameMatch[1].trim();
      continue;
    }

    const sectionMatch = RE_SECTION_HEADER.exec(trimmed);
    if (sectionMatch?.[1]) {
      activeSection = normalizeSectionHeader(sectionMatch[1]);
      continue;
    }

    if (trimmed.startsWith('//') || trimmed.startsWith('#')) continue;

    let section: DeckSection = activeSection;
    let quantity = 1;
    let body = trimmed;

    const qtyMatch = RE_LEADING_QTY.exec(trimmed);
    if (qtyMatch) {
      if (qtyMatch[1]?.toUpperCase() === 'SB') {
        section = 'sideboard';
      }
      quantity = Math.max(1, Number.parseInt(qtyMatch[2]!, 10));
      body = qtyMatch[3]!;
    } else if (/^SB:\s*/i.test(body)) {
      section = 'sideboard';
      body = body.replace(/^SB:\s*/i, '');
    }

    RE_CMDR_TAG.lastIndex = 0;
    if (RE_CMDR_TAG.test(body)) {
      section = 'commander';
      body = body.replace(RE_CMDR_TAG, ' ');
    }

    const cardName = stripExportAnnotations(body);
    if (!cardName) continue;

    result.lines.push({
      name: cardName,
      quantity,
      section,
    });
  }

  return result;
}

function formatSortedEntries(entries: DeckCardEntry[]): string[] {
  return [...entries]
    .filter((e) => e.quantity > 0)
    .sort((a, b) => a.card.name.localeCompare(b.card.name))
    .map((e) => `${e.quantity} ${e.card.name}`);
}

/**
 * Serializes a DeckDraft into standard Moxfield/MTGO-compatible plain text.
 */
export function exportDeckToText(deck: DeckDraft, includeSideboard = true): string {
  const sections: string[] = [];
  sections.push(`// Name: ${deck.name}`);

  if (deck.commanders.length > 0) {
    sections.push('');
    sections.push('COMMANDER:');
    for (const cmd of deck.commanders) {
      sections.push(`1 ${cmd.name}`);
    }
  }

  const mainLines = formatSortedEntries(Object.values(deck.mainboard));
  if (mainLines.length > 0) {
    sections.push('');
    sections.push('MAINBOARD:');
    sections.push(...mainLines);
  }

  if (includeSideboard) {
    const sbLines = formatSortedEntries(Object.values(deck.sideboard));
    if (sbLines.length > 0) {
      sections.push('');
      sections.push('SIDEBOARD:');
      sections.push(...sbLines);
    }
  }

  return sections.join('\n');
}

/**
 * Parses a plain-text / Moxfield / Archidekt / MTGO decklist and resolves cards via the catalog.
 */
export async function resolveDeckDraftFromText(
  rawText: string,
  resolveCards: ResolveCardsFn,
  fallbackName = 'Imported Commander Deck',
): Promise<ResolvedDeckTextResult | null> {
  const parsed = parseDeckListText(rawText);
  if (parsed.lines.length === 0) return null;

  const uniqueNames = Array.from(new Set(parsed.lines.map((line) => line.name)));
  const { byName } = await resolveCards({ names: uniqueNames });

  const commanders: CompactCard[] = [];
  const mainboard: Record<string, DeckCardEntry> = {};
  const sideboard: Record<string, DeckCardEntry> = {};
  const missingNames: string[] = [];
  let importedCount = 0;

  for (const line of parsed.lines) {
    const card = byName[line.name.trim().toLowerCase()];
    if (!card) {
      if (!missingNames.includes(line.name)) {
        missingNames.push(line.name);
      }
      continue;
    }

    if (line.section === 'commander' && card.isCommanderEligible && commanders.length < 2) {
      if (!commanders.some((c) => c.id === card.id)) {
        commanders.push(card);
        importedCount += 1;
      }
      continue;
    }

    const targetBoard = line.section === 'sideboard' ? sideboard : mainboard;
    const existing = targetBoard[card.id];
    targetBoard[card.id] = {
      card,
      quantity: (existing?.quantity ?? 0) + line.quantity,
    };
    importedCount += line.quantity;
  }

  const now = new Date().toISOString();
  const draft: DeckDraft = {
    id: generateDeckId(),
    name: parsed.name || fallbackName,
    commanders,
    mainboard,
    sideboard,
    lockSearchToCommanderIdentity: true,
    visibility: 'private',
    revision: 0,
    syncStatus: 'local',
    createdAt: now,
    updatedAt: now,
  };

  return { draft, importedCount, missingNames };
}
