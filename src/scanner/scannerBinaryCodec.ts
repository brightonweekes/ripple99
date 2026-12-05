/**
 * Compact binary codecs shared between the offline scanner index builder
 * (`scripts/build-scanner-index.ts`) and the browser recognition Web Worker
 * (`src/workers/scannerWorker.ts`).
 *
 * Uses strictly Web-Standard typed arrays (`DataView`, `Uint8Array`, `Int8Array`,
 * `TextEncoder`, `TextDecoder`) so encoding and decoding are bit-for-bit identical
 * in Node.js and every browser.
 */

export const SCANNER_BINARY_SCHEMA_VERSION = 1;

export const MAGIC_PRINTINGS = 'R99P';
export const MAGIC_ART_VECTORS = 'R99V';
export const MAGIC_SET_SYMBOLS = 'R99S';

/** Sentinel value in `price*Cents` arrays indicating a missing/unknown price. */
export const PRICE_CENTS_UNKNOWN = 0xffffffff;

/** Default embedding dimension for artwork vectors (64 full-card + 64 art-box). */
export const DEFAULT_ART_VECTOR_DIM = 128;

/** Default shape descriptor dimension for monochrome set symbols. */
export const DEFAULT_SET_SYMBOL_DIM = 64;

export const ORACLE_FLAG = {
  COMMANDER_LEGAL: 1 << 0,
  MULTI_FACE: 1 << 1,
} as const;

export const PRINTING_FLAG = {
  HAS_NONFOIL: 1 << 0,
  HAS_FOIL: 1 << 1,
  HAS_ETCHED: 1 << 2,
  SHOWCASE: 1 << 3,
  BORDERLESS: 1 << 4,
  EXTENDED_ART: 1 << 5,
  RETRO: 1 << 6,
  FULL_ART: 1 << 7,
  THE_LIST: 1 << 8,
  PROMO: 1 << 9,
  TEXTLESS: 1 << 10,
  SERIALIZED: 1 << 11,
} as const;

export const BORDER_CODE = {
  black: 0,
  white: 1,
  borderless: 2,
  silver: 3,
  gold: 4,
} as const;

export type BorderColorName = keyof typeof BORDER_CODE;

export const FRAME_ERA = {
  '1993': 0,
  '1997': 1,
  '2003': 2,
  '2015': 3,
  future: 4,
} as const;

export type FrameEraName = keyof typeof FRAME_ERA;

export const SET_TYPE_CODE = {
  other: 0,
  core: 1,
  expansion: 2,
  masters: 3,
  commander: 4,
  draft_innovation: 5,
  promo: 6,
  box: 7,
  starter: 8,
  funny: 9,
} as const;

export type SetTypeName = keyof typeof SET_TYPE_CODE;

export interface ScannerSetEntry {
  setCode: string;
  setName: string;
  releaseYear: number;
  setTypeCode: number;
}

export interface ScannerOracleEntry {
  oracleId: string;
  name: string;
  flags: number;
}

export interface ScannerPrintingsIndex {
  schemaVersion: number;
  sets: ScannerSetEntry[];
  oracles: ScannerOracleEntry[];
  /** Flat array of `printingCount * 16` raw UUID bytes. */
  scryfallIdBytes: Uint8Array;
  oracleIdx: Uint32Array;
  artIdx: Uint32Array;
  setIdx: Uint16Array;
  releaseYear: Uint16Array;
  borderCode: Uint8Array;
  frameEra: Uint8Array;
  treatmentFlags: Uint16Array;
  priceUsdCents: Uint32Array;
  priceFoilCents: Uint32Array;
  priceEtchedCents: Uint32Array;
  collectorNumbers: string[];
  artworkCount: number;
}

export interface ScannerArtVectorsIndex {
  schemaVersion: number;
  vectorDim: number;
  modelId: string;
  /** Length = `artworkCount`. Maps each visual entry back to its Oracle card index. */
  oracleIdx: Uint32Array;
  /** Length = `artworkCount`. Representative printing index for art previews/treatments. */
  representativePrintingIdx: Uint32Array;
  /** Length = `artworkCount`. `0` = front/single face, `1` = back face (MDFC/Transform). */
  faceIndex: Uint8Array;
  /** Flat `artworkCount * vectorDim` quantized `int8` unit vectors (`[-127, 127]`). */
  vectors: Int8Array;
}

export interface ScannerSetSymbolsIndex {
  schemaVersion: number;
  descriptorDim: number;
  setCodes: string[];
  /** Flat `setCount * descriptorDim` quantized `int8` shape descriptors. */
  descriptors: Int8Array;
}

export interface ScannerManifestFileEntry {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ScannerManifest {
  schemaVersion: number;
  version: string;
  generatedAt: string;
  scryfallUpdatedAt: string;
  embedderModelId: string;
  vectorDim: number;
  setSymbolDim: number;
  counts: {
    oracles: number;
    printings: number;
    artworks: number;
    setSymbols: number;
  };
  files: {
    printings: ScannerManifestFileEntry;
    artVectors: ScannerManifestFileEntry;
    setSymbols: ScannerManifestFileEntry;
  };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

const BORDER_NAMES: readonly BorderColorName[] = [
  'black',
  'white',
  'borderless',
  'silver',
  'gold',
];

const FRAME_ERA_NAMES: readonly FrameEraName[] = [
  '1993',
  '1997',
  '2003',
  '2015',
  'future',
];

/** Maps a Scryfall `border_color` string to its compact numeric code. */
export function encodeBorderColor(border?: string | null): number {
  if (!border) return BORDER_CODE.black;
  const key = border.toLowerCase() as BorderColorName;
  return BORDER_CODE[key] ?? BORDER_CODE.black;
}

export function decodeBorderColor(code: number): BorderColorName {
  return BORDER_NAMES[code] ?? 'black';
}

/** Maps a Scryfall `frame` string to its compact era code. */
export function encodeFrameEra(frame?: string | null): number {
  if (!frame) return FRAME_ERA['2015'];
  const key = frame.toLowerCase() as FrameEraName;
  return FRAME_ERA[key] ?? FRAME_ERA['2015'];
}

export function decodeFrameEra(code: number): FrameEraName {
  return FRAME_ERA_NAMES[code] ?? '2015';
}

/** Maps a Scryfall `set_type` string to a compact category code. */
export function encodeSetType(setType?: string | null): number {
  if (!setType) return SET_TYPE_CODE.other;
  const key = setType.toLowerCase() as SetTypeName;
  return SET_TYPE_CODE[key] ?? SET_TYPE_CODE.other;
}

/** Extracts human-readable art/frame treatment badges from a printing's bitmask. */
export function decodeTreatmentLabels(flags: number): string[] {
  const labels: string[] = [];
  if (flags & PRINTING_FLAG.BORDERLESS) labels.push('Borderless');
  if (flags & PRINTING_FLAG.SHOWCASE) labels.push('Showcase');
  if (flags & PRINTING_FLAG.EXTENDED_ART) labels.push('Extended Art');
  if (flags & PRINTING_FLAG.RETRO) labels.push('Retro Frame');
  if (flags & PRINTING_FLAG.FULL_ART) labels.push('Full Art');
  if (flags & PRINTING_FLAG.TEXTLESS) labels.push('Textless');
  if (flags & PRINTING_FLAG.THE_LIST) labels.push('The List');
  if (flags & PRINTING_FLAG.SERIALIZED) labels.push('Serialized');
  if (flags & PRINTING_FLAG.PROMO) labels.push('Promo');
  return labels;
}

/** Converts a nullable USD dollar price to integer cents (`PRICE_CENTS_UNKNOWN` if null). */
export function usdToPriceCents(usd: number | null | undefined): number {
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) {
    return PRICE_CENTS_UNKNOWN;
  }
  const cents = Math.round(usd * 100);
  return cents >= PRICE_CENTS_UNKNOWN ? PRICE_CENTS_UNKNOWN - 1 : cents;
}

/** Converts integer cents back to USD dollars (or `null` when unknown). */
export function priceCentsToUsd(cents: number): number | null {
  if (cents === PRICE_CENTS_UNKNOWN || cents < 0 || !Number.isFinite(cents)) {
    return null;
  }
  return cents / 100;
}

/**
 * Encodes a canonical 36-character UUID string (`xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx`)
 * into 16 raw bytes inside `dest` at `offset`.
 */
export function writeUuidBytes(uuid: string, dest: Uint8Array, offset: number): void {
  const hex = uuid.replace(/-/g, '');
  if (hex.length !== 32) {
    throw new Error(`Invalid UUID string (expected 32 hex chars): "${uuid}"`);
  }
  for (let i = 0; i < 16; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`Invalid hex characters in UUID: "${uuid}"`);
    }
    dest[offset + i] = byte;
  }
}

/** Decodes 16 raw bytes at `offset` back into a lowercase hyphenated UUID string. */
export function readUuidBytes(src: Uint8Array, offset: number): string {
  let out = '';
  for (let i = 0; i < 16; i++) {
    if (i === 4 || i === 6 || i === 8 || i === 10) {
      out += '-';
    }
    out += src[offset + i]!.toString(16).padStart(2, '0');
  }
  return out;
}

/** L2-normalizes a float vector in-place (returns zeros if norm is 0). */
export function l2NormalizeInPlace(vec: Float32Array): Float32Array {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i]!;
    sumSq += v * v;
  }
  if (sumSq <= 1e-12) {
    vec.fill(0);
    return vec;
  }
  const invNorm = 1 / Math.sqrt(sumSq);
  for (let i = 0; i < vec.length; i++) {
    vec[i] = vec[i]! * invNorm;
  }
  return vec;
}

/**
 * L2-normalizes a float vector and quantizes each component to signed `int8` (`[-127, 127]`).
 */
export function quantizeUnitVectorToInt8(vec: Float32Array | readonly number[]): Int8Array {
  const copy = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    copy[i] = vec[i]!;
  }
  l2NormalizeInPlace(copy);

  const out = new Int8Array(copy.length);
  for (let i = 0; i < copy.length; i++) {
    const scaled = Math.round(copy[i]! * 127);
    out[i] = scaled > 127 ? 127 : scaled < -127 ? -127 : scaled;
  }
  return out;
}

/** Dequantizes a signed `int8` vector back to a unit-scale `Float32Array`. */
export function dequantizeInt8Vector(vec: Int8Array, offset = 0, length = vec.length - offset): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = vec[offset + i]! / 127;
  }
  return out;
}

/**
 * Computes cosine similarity between an L2-normalized `Float32Array` query vector
 * and a quantized `Int8Array` database vector at `offset` (in elements).
 */
export function cosineSimilarityFloatVsInt8(
  unitQuery: Float32Array,
  dbVectors: Int8Array,
  offset: number,
  dim: number,
): number {
  let dot = 0;
  for (let i = 0; i < dim; i++) {
    dot += unitQuery[i]! * dbVectors[offset + i]!;
  }
  return dot / 127;
}

class BinaryWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeMagic(magic: string): void {
    if (magic.length !== 4) throw new Error(`Magic must be 4 ASCII chars, got "${magic}"`);
    this.ensure(4);
    for (let i = 0; i < 4; i++) {
      this.buf[this.pos + i] = magic.charCodeAt(i);
    }
    this.pos += 4;
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU16(v: number): void {
    this.ensure(2);
    this.view.setUint16(this.pos, v, true);
    this.pos += 2;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  writeU16Array(arr: Uint16Array): void {
    this.ensure(arr.length * 2);
    for (let i = 0; i < arr.length; i++) {
      this.view.setUint16(this.pos, arr[i]!, true);
      this.pos += 2;
    }
  }

  writeU32Array(arr: Uint32Array): void {
    this.ensure(arr.length * 4);
    for (let i = 0; i < arr.length; i++) {
      this.view.setUint32(this.pos, arr[i]!, true);
      this.pos += 4;
    }
  }

  writeStringU8(str: string): void {
    const encoded = textEncoder.encode(str);
    if (encoded.byteLength > 255) {
      throw new Error(`String exceeds 255-byte U8 prefix limit: "${str.slice(0, 40)}..."`);
    }
    this.writeU8(encoded.byteLength);
    this.writeBytes(encoded);
  }

  writeStringU16(str: string): void {
    const encoded = textEncoder.encode(str);
    if (encoded.byteLength > 65535) {
      throw new Error(`String exceeds 65535-byte U16 prefix limit`);
    }
    this.writeU16(encoded.byteLength);
    this.writeBytes(encoded);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

class BinaryReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(input: ArrayBuffer | Uint8Array) {
    this.bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    this.view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
  }

  private assertAvailable(count: number): void {
    if (this.pos + count > this.bytes.byteLength) {
      throw new Error(
        `Unexpected EOF reading scanner binary at offset ${this.pos} (need ${count} bytes, length ${this.bytes.byteLength})`,
      );
    }
  }

  readMagic(): string {
    this.assertAvailable(4);
    const out = String.fromCharCode(
      this.bytes[this.pos]!,
      this.bytes[this.pos + 1]!,
      this.bytes[this.pos + 2]!,
      this.bytes[this.pos + 3]!,
    );
    this.pos += 4;
    return out;
  }

  readU8(): number {
    this.assertAvailable(1);
    return this.bytes[this.pos++]!;
  }

  readU16(): number {
    this.assertAvailable(2);
    const v = this.view.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  readU32(): number {
    this.assertAvailable(4);
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readBytes(length: number): Uint8Array {
    this.assertAvailable(length);
    const slice = this.bytes.slice(this.pos, this.pos + length);
    this.pos += length;
    return slice;
  }

  readInt8Array(length: number): Int8Array {
    const raw = this.readBytes(length);
    return new Int8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }

  readU16Array(length: number): Uint16Array {
    this.assertAvailable(length * 2);
    const out = new Uint16Array(length);
    for (let i = 0; i < length; i++) {
      out[i] = this.view.getUint16(this.pos, true);
      this.pos += 2;
    }
    return out;
  }

  readU32Array(length: number): Uint32Array {
    this.assertAvailable(length * 4);
    const out = new Uint32Array(length);
    for (let i = 0; i < length; i++) {
      out[i] = this.view.getUint32(this.pos, true);
      this.pos += 4;
    }
    return out;
  }

  readStringU8(): string {
    const len = this.readU8();
    this.assertAvailable(len);
    const text = textDecoder.decode(this.bytes.subarray(this.pos, this.pos + len));
    this.pos += len;
    return text;
  }

  readStringU16(): string {
    const len = this.readU16();
    this.assertAvailable(len);
    const text = textDecoder.decode(this.bytes.subarray(this.pos, this.pos + len));
    this.pos += len;
    return text;
  }
}

/** Encodes `scanner-printings.bin` (`R99P` v1). */
export function encodePrintingsBinary(index: ScannerPrintingsIndex): Uint8Array {
  const printingCount = index.collectorNumbers.length;
  if (
    index.scryfallIdBytes.byteLength !== printingCount * 16 ||
    index.oracleIdx.length !== printingCount ||
    index.artIdx.length !== printingCount ||
    index.setIdx.length !== printingCount ||
    index.releaseYear.length !== printingCount ||
    index.borderCode.length !== printingCount ||
    index.frameEra.length !== printingCount ||
    index.treatmentFlags.length !== printingCount ||
    index.priceUsdCents.length !== printingCount ||
    index.priceFoilCents.length !== printingCount ||
    index.priceEtchedCents.length !== printingCount
  ) {
    throw new Error('ScannerPrintingsIndex column lengths are inconsistent.');
  }

  const estimatedBytes =
    64 + index.sets.length * 36 + index.oracles.length * 42 + printingCount * 56;
  const w = new BinaryWriter(estimatedBytes);

  w.writeMagic(MAGIC_PRINTINGS);
  w.writeU16(index.schemaVersion || SCANNER_BINARY_SCHEMA_VERSION);
  w.writeU16(0); // reserved flags
  w.writeU32(index.sets.length);
  w.writeU32(index.oracles.length);
  w.writeU32(printingCount);
  w.writeU32(index.artworkCount);

  for (const s of index.sets) {
    w.writeStringU8(s.setCode);
    w.writeStringU16(s.setName);
    w.writeU16(s.releaseYear);
    w.writeU8(s.setTypeCode);
  }

  const uuidTmp = new Uint8Array(16);
  for (const o of index.oracles) {
    writeUuidBytes(o.oracleId, uuidTmp, 0);
    w.writeBytes(uuidTmp);
    w.writeStringU16(o.name);
    w.writeU8(o.flags);
  }

  w.writeBytes(index.scryfallIdBytes);
  w.writeU32Array(index.oracleIdx);
  w.writeU32Array(index.artIdx);
  w.writeU16Array(index.setIdx);
  w.writeU16Array(index.releaseYear);
  w.writeBytes(index.borderCode);
  w.writeBytes(index.frameEra);
  w.writeU16Array(index.treatmentFlags);
  w.writeU32Array(index.priceUsdCents);
  w.writeU32Array(index.priceFoilCents);
  w.writeU32Array(index.priceEtchedCents);

  for (let i = 0; i < printingCount; i++) {
    w.writeStringU8(index.collectorNumbers[i]!);
  }

  return w.finish();
}

/** Decodes `scanner-printings.bin` (`R99P` v1). */
export function decodePrintingsBinary(input: ArrayBuffer | Uint8Array): ScannerPrintingsIndex {
  const r = new BinaryReader(input);
  const magic = r.readMagic();
  if (magic !== MAGIC_PRINTINGS) {
    throw new Error(`Invalid printings binary magic: expected "${MAGIC_PRINTINGS}", got "${magic}"`);
  }
  const schemaVersion = r.readU16();
  if (schemaVersion !== SCANNER_BINARY_SCHEMA_VERSION) {
    throw new Error(`Unsupported printings binary schema version: ${schemaVersion}`);
  }
  r.readU16(); // reserved

  const setCount = r.readU32();
  const oracleCount = r.readU32();
  const printingCount = r.readU32();
  const artworkCount = r.readU32();

  const sets: ScannerSetEntry[] = new Array(setCount);
  for (let i = 0; i < setCount; i++) {
    sets[i] = {
      setCode: r.readStringU8(),
      setName: r.readStringU16(),
      releaseYear: r.readU16(),
      setTypeCode: r.readU8(),
    };
  }

  const oracles: ScannerOracleEntry[] = new Array(oracleCount);
  for (let i = 0; i < oracleCount; i++) {
    const idBytes = r.readBytes(16);
    oracles[i] = {
      oracleId: readUuidBytes(idBytes, 0),
      name: r.readStringU16(),
      flags: r.readU8(),
    };
  }

  const scryfallIdBytes = r.readBytes(printingCount * 16);
  const oracleIdx = r.readU32Array(printingCount);
  const artIdx = r.readU32Array(printingCount);
  const setIdx = r.readU16Array(printingCount);
  const releaseYear = r.readU16Array(printingCount);
  const borderCode = r.readBytes(printingCount);
  const frameEra = r.readBytes(printingCount);
  const treatmentFlags = r.readU16Array(printingCount);
  const priceUsdCents = r.readU32Array(printingCount);
  const priceFoilCents = r.readU32Array(printingCount);
  const priceEtchedCents = r.readU32Array(printingCount);

  const collectorNumbers: string[] = new Array(printingCount);
  for (let i = 0; i < printingCount; i++) {
    collectorNumbers[i] = r.readStringU8();
  }

  return {
    schemaVersion,
    sets,
    oracles,
    scryfallIdBytes,
    oracleIdx,
    artIdx,
    setIdx,
    releaseYear,
    borderCode,
    frameEra,
    treatmentFlags,
    priceUsdCents,
    priceFoilCents,
    priceEtchedCents,
    collectorNumbers,
    artworkCount,
  };
}

/** Encodes `scanner-art-vectors.bin` (`R99V` v1). */
export function encodeArtVectorsBinary(index: ScannerArtVectorsIndex): Uint8Array {
  const artworkCount = index.oracleIdx.length;
  if (
    index.representativePrintingIdx.length !== artworkCount ||
    index.faceIndex.length !== artworkCount ||
    index.vectors.length !== artworkCount * index.vectorDim
  ) {
    throw new Error('ScannerArtVectorsIndex dimensions are inconsistent.');
  }

  const w = new BinaryWriter(64 + artworkCount * (9 + index.vectorDim));
  w.writeMagic(MAGIC_ART_VECTORS);
  w.writeU16(index.schemaVersion || SCANNER_BINARY_SCHEMA_VERSION);
  w.writeU16(index.vectorDim);
  w.writeU32(artworkCount);
  w.writeStringU8(index.modelId);

  w.writeU32Array(index.oracleIdx);
  w.writeU32Array(index.representativePrintingIdx);
  w.writeBytes(index.faceIndex);
  w.writeBytes(
    new Uint8Array(
      index.vectors.buffer,
      index.vectors.byteOffset,
      index.vectors.byteLength,
    ),
  );

  return w.finish();
}

/** Decodes `scanner-art-vectors.bin` (`R99V` v1). */
export function decodeArtVectorsBinary(input: ArrayBuffer | Uint8Array): ScannerArtVectorsIndex {
  const r = new BinaryReader(input);
  const magic = r.readMagic();
  if (magic !== MAGIC_ART_VECTORS) {
    throw new Error(`Invalid art vectors binary magic: expected "${MAGIC_ART_VECTORS}", got "${magic}"`);
  }
  const schemaVersion = r.readU16();
  if (schemaVersion !== SCANNER_BINARY_SCHEMA_VERSION) {
    throw new Error(`Unsupported art vectors binary schema version: ${schemaVersion}`);
  }
  const vectorDim = r.readU16();
  const artworkCount = r.readU32();
  const modelId = r.readStringU8();

  const oracleIdx = r.readU32Array(artworkCount);
  const representativePrintingIdx = r.readU32Array(artworkCount);
  const faceIndex = r.readBytes(artworkCount);
  const vectors = r.readInt8Array(artworkCount * vectorDim);

  return {
    schemaVersion,
    vectorDim,
    modelId,
    oracleIdx,
    representativePrintingIdx,
    faceIndex,
    vectors,
  };
}

/** Encodes `scanner-set-symbols.bin` (`R99S` v1). */
export function encodeSetSymbolsBinary(index: ScannerSetSymbolsIndex): Uint8Array {
  const setCount = index.setCodes.length;
  if (index.descriptors.length !== setCount * index.descriptorDim) {
    throw new Error('ScannerSetSymbolsIndex dimensions are inconsistent.');
  }

  const w = new BinaryWriter(32 + setCount * (8 + index.descriptorDim));
  w.writeMagic(MAGIC_SET_SYMBOLS);
  w.writeU16(index.schemaVersion || SCANNER_BINARY_SCHEMA_VERSION);
  w.writeU16(index.descriptorDim);
  w.writeU32(setCount);

  for (const code of index.setCodes) {
    w.writeStringU8(code);
  }
  w.writeBytes(
    new Uint8Array(
      index.descriptors.buffer,
      index.descriptors.byteOffset,
      index.descriptors.byteLength,
    ),
  );

  return w.finish();
}

/** Decodes `scanner-set-symbols.bin` (`R99S` v1). */
export function decodeSetSymbolsBinary(input: ArrayBuffer | Uint8Array): ScannerSetSymbolsIndex {
  const r = new BinaryReader(input);
  const magic = r.readMagic();
  if (magic !== MAGIC_SET_SYMBOLS) {
    throw new Error(`Invalid set symbols binary magic: expected "${MAGIC_SET_SYMBOLS}", got "${magic}"`);
  }
  const schemaVersion = r.readU16();
  if (schemaVersion !== SCANNER_BINARY_SCHEMA_VERSION) {
    throw new Error(`Unsupported set symbols binary schema version: ${schemaVersion}`);
  }
  const descriptorDim = r.readU16();
  const setCount = r.readU32();

  const setCodes: string[] = new Array(setCount);
  for (let i = 0; i < setCount; i++) {
    setCodes[i] = r.readStringU8();
  }
  const descriptors = r.readInt8Array(setCount * descriptorDim);

  return {
    schemaVersion,
    descriptorDim,
    setCodes,
    descriptors,
  };
}

/** Runtime validator for `scanner-manifest.json`. */
export function isValidScannerManifest(raw: unknown): raw is ScannerManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const m = raw as Partial<ScannerManifest>;
  return (
    m.schemaVersion === SCANNER_BINARY_SCHEMA_VERSION &&
    typeof m.version === 'string' &&
    m.version.length > 0 &&
    typeof m.embedderModelId === 'string' &&
    typeof m.vectorDim === 'number' &&
    m.vectorDim > 0 &&
    typeof m.setSymbolDim === 'number' &&
    m.setSymbolDim > 0 &&
    Boolean(m.counts && typeof m.counts.printings === 'number') &&
    Boolean(
      m.files &&
        m.files.printings?.path &&
        m.files.artVectors?.path &&
        m.files.setSymbols?.path,
    )
  );
}
