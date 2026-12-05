import { cardDb, type CollectionEntryRecord, type MtgCardDatabase } from './cardDb.js';
import type { CardFinish, ScanHistoryRecord, ScryfallPrintingInfo } from '../types/scanner.js';
import { selectPriceForFinish } from '../scanner/printingsService.js';

/** Builds a deterministic key for a printing + finish pair in scan history & collection. */
export function buildPrintingFinishKey(scryfallId: string, finish: CardFinish): string {
  return `${scryfallId.toLowerCase()}:${finish}`;
}

/**
 * Records a scanned physical printing into `scanHistory` (incrementing quantity if the
 * exact printing + finish was already scanned in the current session history).
 */
export async function recordScannedPrinting(
  printing: ScryfallPrintingInfo,
  finish: CardFinish,
  options: {
    db?: MtgCardDatabase;
    quantityDelta?: number;
    alsoSaveToCollection?: boolean;
    nowIso?: string;
  } = {},
): Promise<ScanHistoryRecord> {
  const db = options.db ?? cardDb;
  const delta = Math.max(1, Math.floor(options.quantityDelta ?? 1));
  const nowIso = options.nowIso ?? new Date().toISOString();
  const id = buildPrintingFinishKey(printing.scryfallId, finish);
  const priceUsd = selectPriceForFinish(printing.prices, finish);

  const tables = options.alsoSaveToCollection
    ? [db.scanHistory, db.collection]
    : [db.scanHistory];

  return db.transaction('rw', tables, async () => {
    const existing = await db.scanHistory.get(id);
    const nextRecord: ScanHistoryRecord = {
      id,
      scryfallId: printing.scryfallId,
      oracleId: printing.oracleId,
      name: printing.name,
      setCode: printing.setCode,
      setName: printing.setName,
      collectorNumber: printing.collectorNumber,
      finish,
      priceUsd,
      quantity: (existing?.quantity ?? 0) + delta,
      treatmentLabels: [...printing.treatmentLabels],
      imageSmall: printing.imageSmall,
      commanderLegal: printing.commanderLegal,
      scannedAt: nowIso,
    };
    await db.scanHistory.put(nextRecord);

    if (options.alsoSaveToCollection) {
      const existingCol = await db.collection.get(id);
      const isFoilLike = finish === 'foil' || finish === 'etched';
      const nextCol: CollectionEntryRecord = {
        cardId: id,
        oracleId: printing.oracleId,
        scryfallId: printing.scryfallId,
        setCode: printing.setCode,
        collectorNumber: printing.collectorNumber,
        finish,
        lastPriceUsd: priceUsd,
        quantity: (existingCol?.quantity ?? 0) + delta,
        foilQuantity: (existingCol?.foilQuantity ?? 0) + (isFoilLike ? delta : 0),
        forTradeQuantity: existingCol?.forTradeQuantity ?? 0,
        updatedAt: nowIso,
      };
      await db.collection.put(nextCol);
    }

    return nextRecord;
  });
}

/** Updates a scanned item's quantity (or deletes it when quantity <= 0). */
export async function updateScanHistoryQuantity(
  id: string,
  quantity: number,
  db: MtgCardDatabase = cardDb,
): Promise<void> {
  if (quantity <= 0) {
    await db.scanHistory.delete(id);
    return;
  }
  await db.scanHistory.update(id, {
    quantity: Math.floor(quantity),
    scannedAt: new Date().toISOString(),
  });
}

/** Lists scanned printings ordered most-recent first. */
export async function listScanHistory(db: MtgCardDatabase = cardDb): Promise<ScanHistoryRecord[]> {
  const rows = await db.scanHistory.orderBy('scannedAt').reverse().toArray();
  return rows;
}

/** Computes total card count and estimated USD value across a scan history list. */
export function summarizeScanHistory(records: readonly ScanHistoryRecord[]): {
  totalCards: number;
  uniquePrintings: number;
  totalUsd: number;
  unpricedCount: number;
} {
  let totalCards = 0;
  let totalUsd = 0;
  let unpricedCount = 0;

  for (const r of records) {
    const qty = Math.max(0, r.quantity);
    totalCards += qty;
    if (typeof r.priceUsd === 'number' && Number.isFinite(r.priceUsd)) {
      totalUsd += r.priceUsd * qty;
    } else {
      unpricedCount += qty;
    }
  }

  return {
    totalCards,
    uniquePrintings: records.length,
    totalUsd: Math.round(totalUsd * 100) / 100,
    unpricedCount,
  };
}

/** Clears all rows in `scanHistory`. */
export async function clearScanHistory(db: MtgCardDatabase = cardDb): Promise<void> {
  await db.scanHistory.clear();
}
