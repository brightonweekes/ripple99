import type { UpsertCollectionItemInput } from '../db/collectionDb.js';
import {
  MIN_SCRYFALL_REQUEST_INTERVAL_MS,
  normalizeScryfallApiPrinting,
  selectPriceForFinish,
} from '../scanner/printingsService.js';
import type { CompactCard } from '../types/card.js';
import type { CollectionItemRecord, CollectionRecord } from '../types/collection.js';
import type { CardFinish, ScryfallPrintingInfo } from '../types/scanner.js';
import { SCRYFALL_COLLECTION_BATCH_SIZE } from './pricingService.js';

export type CollectionImportFormat = 'csv' | 'text';

export interface ParsedCollectionImportRow {
  name: string;
  quantity: number;
  finish: CardFinish;
  setCode?: string;
  setName?: string;
  collectorNumber?: string;
  scryfallId?: string;
  note?: string;
}

export interface ParsedCollectionImport {
  format: CollectionImportFormat;
  detectedSource?: 'manabox' | 'moxfield' | 'archidekt' | 'dragon-shield' | 'csv' | 'text';
  name?: string;
  description?: string;
  rows: ParsedCollectionImportRow[];
}

export interface ResolvedCollectionImport {
  format: CollectionImportFormat;
  detectedSource?: ParsedCollectionImport['detectedSource'];
  name?: string;
  description?: string;
  items: UpsertCollectionItemInput[];
  totalCards: number;
  printingMatchedCount: number;
  oracleFallbackCount: number;
  missingNames: string[];
}

const RE_NAME_COMMENT = /^\/\/\s*Name\s*:\s*(.+)$/i;
const RE_DESC_COMMENT = /^\/\/\s*Description\s*:\s*(.+)$/i;
const RE_SECTION_HEADER = /^(?:\/\/\s*)?(collection|binder|trade|wishlist|cards|mainboard|sideboard)\s*:?\s*$/i;
const RE_LEADING_QTY = /^(\d+)x?\s+(.+)$/i;
const RE_INLINE_NOTE = /\s+\/\/\s*note:\s*(.+)$/i;
const RE_SET_AND_COLLECTOR = /\s*(?:\(([A-Za-z0-9]{2,6})\)|\[([A-Za-z0-9]{2,6})\])(?:\s+([A-Za-z0-9★-]+))?\s*$/;
const RE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeFinishToken(raw: string | undefined): CardFinish {
  if (!raw) return 'nonfoil';
  const lower = raw.trim().toLowerCase();
  if (!lower || lower === 'normal' || lower === 'nonfoil' || lower === 'non-foil' || lower === 'false' || lower === '0' || lower === 'no') {
    return 'nonfoil';
  }
  if (lower.includes('etched') || lower === 'e') {
    return 'etched';
  }
  if (lower.includes('foil') || lower === 'f' || lower === 'true' || lower === '1' || lower === 'yes') {
    return 'foil';
  }
  return 'nonfoil';
}

/** RFC 4180-compatible CSV parser supporting quoted commas, escaped quotes, and CRLF/LF. */
export function parseCsvRows(rawText: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const text = rawText.replace(/^\uFEFF/, ''); // strip UTF-8 BOM if present
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      if (row.some((c) => c.trim().length > 0)) {
        rows.push(row);
      }
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  row.push(field);
  if (row.some((c) => c.trim().length > 0)) {
    rows.push(row);
  }
  return rows;
}

function normalizeHeader(h: string): string {
  return h.trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

function detectCsvHeaderIndices(headerRow: readonly string[]): {
  nameIdx: number;
  qtyIdx: number;
  setCodeIdx: number;
  setNameIdx: number;
  collectorIdx: number;
  finishIdx: number;
  scryfallIdIdx: number;
  noteIdx: number;
  source: ParsedCollectionImport['detectedSource'];
} | null {
  const normalized = headerRow.map(normalizeHeader);
  const findAny = (candidates: readonly string[]): number =>
    normalized.findIndex((h) => candidates.includes(h));

  const nameIdx = findAny(['name', 'card name', 'card']);
  if (nameIdx < 0) return null;

  const qtyIdx = findAny(['quantity', 'count', 'qty', 'amount', 'copies']);
  const setCodeIdx = findAny(['set code', 'edition', 'edition code', 'set', 'expansion code']);
  const setNameIdx = findAny(['set name', 'edition name', 'expansion']);
  const collectorIdx = findAny(['collector number', 'card number', 'number', 'cn', 'collector #']);
  const finishIdx = findAny(['foil', 'finish', 'printing', 'treatment']);
  const scryfallIdIdx = findAny(['scryfall id', 'scryfallid', 'scryfall uuid']);
  const noteIdx = findAny(['note', 'notes', 'comment', 'tags']);

  // Must look like a structured CSV header (at least 2 recognized columns or >=3 comma-separated columns with name)
  const recognizedCount = [qtyIdx, setCodeIdx, setNameIdx, collectorIdx, finishIdx, scryfallIdIdx].filter(
    (i) => i >= 0,
  ).length;
  if (recognizedCount === 0 && headerRow.length < 3) return null;

  let source: ParsedCollectionImport['detectedSource'] = 'csv';
  if (normalized.includes('tradelist count') && normalized.includes('edition')) {
    source = 'moxfield';
  } else if (normalized.includes('set code') && normalized.includes('scryfall id')) {
    source = 'manabox';
  } else if (normalized.includes('edition code') && normalized.includes('finish')) {
    source = 'archidekt';
  } else if (normalized.includes('card name') && normalized.includes('printing')) {
    source = 'dragon-shield';
  }

  return {
    nameIdx,
    qtyIdx,
    setCodeIdx,
    setNameIdx,
    collectorIdx,
    finishIdx,
    scryfallIdIdx,
    noteIdx,
    source,
  };
}

/**
 * Parses either structured MTG collection CSV (ManaBox, Moxfield, Archidekt, Dragon Shield)
 * or plain-text deck/collection lines into normalized rows.
 */
export function parseCollectionImport(rawText: string): ParsedCollectionImport {
  const trimmedAll = rawText.replace(/^\uFEFF/, '').trim();
  if (!trimmedAll) {
    return { format: 'text', detectedSource: 'text', rows: [] };
  }

  const firstLine = trimmedAll.split(/\r?\n/, 1)[0] ?? '';
  if (firstLine.includes(',')) {
    const csvRows = parseCsvRows(trimmedAll);
    if (csvRows.length >= 2) {
      const mapping = detectCsvHeaderIndices(csvRows[0]!);
      if (mapping) {
        const parsedRows: ParsedCollectionImportRow[] = [];
        for (let r = 1; r < csvRows.length; r++) {
          const cols = csvRows[r]!;
          const rawName = (cols[mapping.nameIdx] ?? '').trim();
          if (!rawName) continue;

          const rawQty = mapping.qtyIdx >= 0 ? cols[mapping.qtyIdx] : '1';
          const parsedQty = Number.parseInt((rawQty ?? '1').trim(), 10);
          const quantity = Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1;

          const rawSetCode = mapping.setCodeIdx >= 0 ? (cols[mapping.setCodeIdx] ?? '').trim().toLowerCase() : '';
          const rawSetName = mapping.setNameIdx >= 0 ? (cols[mapping.setNameIdx] ?? '').trim() : '';
          const rawCollector = mapping.collectorIdx >= 0 ? (cols[mapping.collectorIdx] ?? '').trim() : '';
          const rawFinish = mapping.finishIdx >= 0 ? cols[mapping.finishIdx] : undefined;
          const rawScryfallId = mapping.scryfallIdIdx >= 0 ? (cols[mapping.scryfallIdIdx] ?? '').trim().toLowerCase() : '';
          const rawNote = mapping.noteIdx >= 0 ? (cols[mapping.noteIdx] ?? '').trim() : '';

          parsedRows.push({
            name: rawName,
            quantity,
            finish: normalizeFinishToken(rawFinish),
            ...(rawSetCode ? { setCode: rawSetCode } : {}),
            ...(rawSetName ? { setName: rawSetName } : {}),
            ...(rawCollector ? { collectorNumber: rawCollector } : {}),
            ...(rawScryfallId && RE_UUID.test(rawScryfallId) ? { scryfallId: rawScryfallId } : {}),
            ...(rawNote ? { note: rawNote.slice(0, 120) } : {}),
          });
        }

        return {
          format: 'csv',
          detectedSource: mapping.source,
          rows: parsedRows,
        };
      }
    }
  }

  // Plain-text fallback
  const result: ParsedCollectionImport = {
    format: 'text',
    detectedSource: 'text',
    rows: [],
  };

  for (const rawLine of trimmedAll.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const nameMatch = RE_NAME_COMMENT.exec(trimmed);
    if (nameMatch?.[1]) {
      result.name = nameMatch[1].trim();
      continue;
    }
    const descMatch = RE_DESC_COMMENT.exec(trimmed);
    if (descMatch?.[1]) {
      result.description = descMatch[1].trim();
      continue;
    }
    if (RE_SECTION_HEADER.test(trimmed)) continue;
    if (trimmed.startsWith('//') || trimmed.startsWith('#')) continue;

    let body = trimmed;
    let note: string | undefined;
    const noteMatch = RE_INLINE_NOTE.exec(body);
    if (noteMatch?.[1]) {
      note = noteMatch[1].trim().slice(0, 120);
      body = body.slice(0, noteMatch.index).trim();
    }

    let quantity = 1;
    const qtyMatch = RE_LEADING_QTY.exec(body);
    if (qtyMatch) {
      quantity = Math.max(1, Number.parseInt(qtyMatch[1]!, 10));
      body = qtyMatch[2]!.trim();
    }

    let finish: CardFinish = 'nonfoil';
    if (/(?:^|\s)\*[Ee]\*(?=\s|$)/.test(body) || /(?:^|\s)\(etched\)(?=\s|$)/i.test(body)) {
      finish = 'etched';
      body = body.replace(/(?:^|\s)\*[Ee]\*(?=\s|$)/g, ' ').replace(/(?:^|\s)\(etched\)(?=\s|$)/gi, ' ').trim();
    } else if (/(?:^|\s)\*[Ff]\*(?=\s|$)/.test(body) || /(?:^|\s)\(foil\)(?=\s|$)/i.test(body)) {
      finish = 'foil';
      body = body.replace(/(?:^|\s)\*[Ff]\*(?=\s|$)/g, ' ').replace(/(?:^|\s)\(foil\)(?=\s|$)/gi, ' ').trim();
    }

    // Strip any Moxfield/Archidekt inline tags (#tag or ^tag)
    body = body.replace(/\s+(?:#|\^)[^\n]*$/, '').trim();

    let setCode: string | undefined;
    let collectorNumber: string | undefined;
    const setMatch = RE_SET_AND_COLLECTOR.exec(body);
    if (setMatch) {
      setCode = (setMatch[1] ?? setMatch[2])?.toLowerCase();
      collectorNumber = setMatch[3]?.trim() || undefined;
      body = body.slice(0, setMatch.index).trim();
    }

    if (!body) continue;

    result.rows.push({
      name: body,
      quantity,
      finish,
      ...(setCode ? { setCode } : {}),
      ...(collectorNumber ? { collectorNumber } : {}),
      ...(note ? { note } : {}),
    });
  }

  return result;
}

interface ScryfallCollectionApiResponse {
  data?: Array<Parameters<typeof normalizeScryfallApiPrinting>[0]>;
}

async function fetchScryfallPrintingsForImportRows(
  rows: readonly ParsedCollectionImportRow[],
  fetchImpl: typeof fetch,
  minIntervalMs = MIN_SCRYFALL_REQUEST_INTERVAL_MS,
): Promise<{
  byScryfallId: Map<string, ScryfallPrintingInfo>;
  bySetCollector: Map<string, ScryfallPrintingInfo>;
}> {
  const byScryfallId = new Map<string, ScryfallPrintingInfo>();
  const bySetCollector = new Map<string, ScryfallPrintingInfo>();

  type Identifier = { id: string } | { set: string; collector_number: string };
  const identifiers: Identifier[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    if (row.scryfallId) {
      const key = `id:${row.scryfallId.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        identifiers.push({ id: row.scryfallId.toLowerCase() });
      }
    } else if (row.setCode && row.collectorNumber) {
      const key = `sc:${row.setCode.toLowerCase()}:${row.collectorNumber}`;
      if (!seen.has(key)) {
        seen.add(key);
        identifiers.push({ set: row.setCode.toLowerCase(), collector_number: row.collectorNumber });
      }
    }
  }

  if (identifiers.length === 0) {
    return { byScryfallId, bySetCollector };
  }

  const nowIso = new Date().toISOString();
  for (let i = 0; i < identifiers.length; i += SCRYFALL_COLLECTION_BATCH_SIZE) {
    if (i > 0 && minIntervalMs > 0) {
      await new Promise((r) => setTimeout(r, minIntervalMs));
    }
    const batch = identifiers.slice(i, i + SCRYFALL_COLLECTION_BATCH_SIZE);
    try {
      const resp = await fetchImpl('https://api.scryfall.com/cards/collection', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ identifiers: batch }),
      });
      if (!resp.ok) continue;
      const payload = (await resp.json()) as ScryfallCollectionApiResponse;
      for (const raw of payload.data ?? []) {
        const normalized = normalizeScryfallApiPrinting(raw, nowIso);
        if (!normalized) continue;
        byScryfallId.set(normalized.scryfallId.toLowerCase(), normalized);
        bySetCollector.set(
          `${normalized.setCode.toLowerCase()}:${normalized.collectorNumber.toLowerCase()}`,
          normalized,
        );
      }
    } catch {
      // Offline or rate-limited: gracefully fall back to catalog/Oracle matching
      break;
    }
  }

  return { byScryfallId, bySetCollector };
}

/**
 * Resolves parsed import rows into ready-to-save `UpsertCollectionItemInput` records.
 * Uses local catalog first and optionally enriches exact printings via Scryfall batch API when online.
 */
export async function resolveCollectionImport(
  rawText: string,
  options: {
    resolveCardsByNames: (names: string[]) => Promise<Record<string, CompactCard>>;
    resolveOnlinePrintings?: boolean;
    fetchImpl?: typeof fetch;
    minIntervalMs?: number;
  },
): Promise<ResolvedCollectionImport> {
  const parsed = parseCollectionImport(rawText);
  if (parsed.rows.length === 0) {
    return {
      format: parsed.format,
      detectedSource: parsed.detectedSource,
      ...(parsed.name ? { name: parsed.name } : {}),
      ...(parsed.description ? { description: parsed.description } : {}),
      items: [],
      totalCards: 0,
      printingMatchedCount: 0,
      oracleFallbackCount: 0,
      missingNames: [],
    };
  }

  const uniqueNames = Array.from(new Set(parsed.rows.map((r) => r.name)));
  const resolvedByNameRaw = await options.resolveCardsByNames(uniqueNames);

  const lookupByLower = new Map<string, CompactCard>();
  for (const [k, card] of Object.entries(resolvedByNameRaw)) {
    const lk = k.trim().toLowerCase();
    if (lk && !lookupByLower.has(lk)) lookupByLower.set(lk, card);
    const cn = card.name.trim().toLowerCase();
    if (cn && !lookupByLower.has(cn)) lookupByLower.set(cn, card);
    if (cn.includes(' // ')) {
      const front = cn.slice(0, cn.indexOf(' // ')).trim();
      if (front && !lookupByLower.has(front)) lookupByLower.set(front, card);
    }
  }

  const shouldTryOnline =
    options.resolveOnlinePrintings !== false &&
    parsed.rows.some((r) => Boolean(r.scryfallId || (r.setCode && r.collectorNumber))) &&
    (options.fetchImpl !== undefined ||
      (typeof navigator === 'undefined' || navigator.onLine !== false));

  const onlinePrintings = shouldTryOnline
    ? await fetchScryfallPrintingsForImportRows(
        parsed.rows,
        options.fetchImpl ?? globalThis.fetch.bind(globalThis),
        options.minIntervalMs,
      )
    : { byScryfallId: new Map<string, ScryfallPrintingInfo>(), bySetCollector: new Map<string, ScryfallPrintingInfo>() };

  const items: UpsertCollectionItemInput[] = [];
  const missingNames: string[] = [];
  let totalCards = 0;
  let printingMatchedCount = 0;
  let oracleFallbackCount = 0;

  for (const row of parsed.rows) {
    const exactPrinting =
      (row.scryfallId ? onlinePrintings.byScryfallId.get(row.scryfallId.toLowerCase()) : undefined) ??
      (row.setCode && row.collectorNumber
        ? onlinePrintings.bySetCollector.get(
            `${row.setCode.toLowerCase()}:${row.collectorNumber.toLowerCase()}`,
          )
        : undefined);

    if (exactPrinting) {
      items.push({
        oracleId: exactPrinting.oracleId,
        scryfallId: exactPrinting.scryfallId,
        finish: row.finish,
        quantityDelta: row.quantity,
        setCode: exactPrinting.setCode,
        setName: exactPrinting.setName,
        collectorNumber: exactPrinting.collectorNumber,
        treatmentLabels: [...exactPrinting.treatmentLabels],
        name: exactPrinting.name,
        commanderLegal: exactPrinting.commanderLegal,
        priceUsd: selectPriceForFinish(exactPrinting.prices, row.finish),
        priceUpdatedAt: exactPrinting.prices.updatedAt,
        ...(row.note ? { note: row.note } : {}),
      });
      totalCards += row.quantity;
      printingMatchedCount += 1;
      continue;
    }

    const lower = row.name.trim().toLowerCase();
    let catalogCard = resolvedByNameRaw[row.name] ?? lookupByLower.get(lower);
    if (!catalogCard && lower.includes(' // ')) {
      catalogCard = lookupByLower.get(lower.slice(0, lower.indexOf(' // ')).trim());
    }

    if (catalogCard) {
      items.push({
        oracleId: catalogCard.oracleId,
        ...(row.scryfallId ? { scryfallId: row.scryfallId } : {}),
        finish: row.finish,
        quantityDelta: row.quantity,
        ...(row.setCode ? { setCode: row.setCode } : {}),
        ...(row.setName ? { setName: row.setName } : {}),
        ...(row.collectorNumber ? { collectorNumber: row.collectorNumber } : {}),
        name: catalogCard.name,
        commanderLegal: true,
        priceUsd: row.finish === 'nonfoil' ? catalogCard.priceUsd : null,
        ...(row.note ? { note: row.note } : {}),
      });
      totalCards += row.quantity;
      if (row.scryfallId) {
        printingMatchedCount += 1;
      } else {
        oracleFallbackCount += 1;
      }
      continue;
    }

    // Even if not in Commander-legal catalog, if CSV supplied a valid scryfallId, keep it!
    if (row.scryfallId) {
      items.push({
        oracleId: row.scryfallId,
        scryfallId: row.scryfallId,
        finish: row.finish,
        quantityDelta: row.quantity,
        ...(row.setCode ? { setCode: row.setCode } : {}),
        ...(row.setName ? { setName: row.setName } : {}),
        ...(row.collectorNumber ? { collectorNumber: row.collectorNumber } : {}),
        name: row.name,
        commanderLegal: false,
        priceUsd: null,
        ...(row.note ? { note: row.note } : {}),
      });
      totalCards += row.quantity;
      printingMatchedCount += 1;
      continue;
    }

    if (!missingNames.includes(row.name)) {
      missingNames.push(row.name);
    }
  }

  return {
    format: parsed.format,
    detectedSource: parsed.detectedSource,
    ...(parsed.name ? { name: parsed.name } : {}),
    ...(parsed.description ? { description: parsed.description } : {}),
    items,
    totalCards,
    printingMatchedCount,
    oracleFallbackCount,
    missingNames,
  };
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/** Exports collection items to Moxfield / ManaBox compatible CSV preserving printing, finish, and USD price. */
export function exportCollectionToCsv(items: readonly CollectionItemRecord[]): string {
  const header = [
    'Count',
    'Name',
    'Edition',
    'Collector Number',
    'Foil',
    'Scryfall ID',
    'Price USD',
    'Note',
  ];
  const lines = [header.join(',')];

  const sorted = [...items]
    .filter((i) => !i.deletedAt && i.quantity > 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const item of sorted) {
    const foilCol = item.finish === 'foil' ? 'foil' : item.finish === 'etched' ? 'etched' : '';
    const priceCol =
      typeof item.lastPriceUsd === 'number' && Number.isFinite(item.lastPriceUsd)
        ? item.lastPriceUsd.toFixed(2)
        : '';
    lines.push(
      [
        String(item.quantity),
        escapeCsvCell(item.name),
        escapeCsvCell((item.setCode ?? '').toUpperCase()),
        escapeCsvCell(item.collectorNumber ?? ''),
        foilCol,
        escapeCsvCell(item.scryfallId ?? ''),
        priceCol,
        escapeCsvCell(item.note ?? ''),
      ].join(','),
    );
  }

  return lines.join('\n');
}

/** Exports collection items to human-readable plain text with optional set, collector number, finish, and note. */
export function exportCollectionToText(
  items: readonly CollectionItemRecord[],
  collection?: Pick<CollectionRecord, 'name' | 'description'> | null,
): string {
  const lines: string[] = [];
  if (collection?.name) {
    lines.push(`// Name: ${collection.name}`);
  }
  if (collection?.description?.trim()) {
    lines.push(`// Description: ${collection.description.trim()}`);
  }

  const sorted = [...items]
    .filter((i) => !i.deletedAt && i.quantity > 0)
    .sort((a, b) => a.name.localeCompare(b.name));

  if (lines.length > 0 && sorted.length > 0) {
    lines.push('');
  }

  for (const item of sorted) {
    const parts: string[] = [`${item.quantity} ${item.name}`];
    if (item.setCode) {
      parts.push(`(${item.setCode.toUpperCase()})`);
      if (item.collectorNumber) {
        parts.push(item.collectorNumber);
      }
    }
    if (item.finish === 'foil') {
      parts.push('*F*');
    } else if (item.finish === 'etched') {
      parts.push('*E*');
    }
    if (item.note) {
      parts.push(`// note: ${item.note.replace(/\s+/g, ' ').trim()}`);
    }
    lines.push(parts.join(' '));
  }

  return lines.join('\n');
}
