/**
 * Validación de entrada y errores genéricos de `/api/hw/*`.
 *
 * Funciones puras, sin dependencias del runtime de Workers, para poder
 * probarlas con node:test. Nada de aquí registra ni devuelve texto del usuario.
 */

import type { SystemSpecs } from '../src/lib/hardware/types.ts';

/** Códigos de error que puede ver el cliente. Lista cerrada: nunca `err.message`. */
export const ERROR_CODES = [
  'payload_too_large',
  'empty_body',
  'invalid_json',
  'invalid_body',
  'invalid_input',
  'unknown_error'
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Error interno con un código de la lista cerrada. */
export class HwError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Traduce cualquier excepción a un código de la lista cerrada. */
export function errorCode(err: unknown): ErrorCode {
  return err instanceof HwError ? err.code : 'unknown_error';
}

export const SUPPORTED_LANGS = ['es', 'sv', 'it', 'en'] as const;
export const MAX_VERDICT_LENGTH = 64;

const OS_VALUES = ['windows', 'macos', 'linux', 'unknown'] as const;
const VENDORS = ['nvidia', 'amd', 'intel', 'apple', 'other'] as const;
const SOURCES = ['user', 'detected', 'db', 'ai-estimate'] as const;

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Quita caracteres de control y acota: lo que acaba en el prompt es texto plano corto. */
function cleanString(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (!s || s.length > max) return null;
  return s;
}

function boundedNumber(v: unknown, min: number, max: number): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null;
}

function oneOf<T extends string>(v: unknown, allowed: readonly T[]): T | null {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : null;
}

/**
 * Normaliza `specs` a SystemSpecs con SOLO las claves esperadas y valores
 * acotados. Las claves desconocidas se descartan; un tipo erróneo en una clave
 * conocida invalida toda la entrada (devuelve null).
 */
export function sanitizeSpecs(raw: unknown): SystemSpecs | null {
  if (!isRec(raw)) return null;
  const specs: SystemSpecs = { os: oneOf(raw.os, OS_VALUES) ?? 'unknown' };
  if (raw.os !== undefined && oneOf(raw.os, OS_VALUES) === null) return null;

  if (raw.gpu !== undefined) {
    const g = raw.gpu;
    if (!isRec(g)) return null;
    const rawName = cleanString(g.rawName, 200);
    const source = oneOf(g.source, SOURCES);
    if (!rawName || !source) return null;
    const gpu: NonNullable<SystemSpecs['gpu']> = { rawName, source };
    if (g.id !== undefined) {
      const id = cleanString(g.id, 64);
      if (!id || !/^[A-Za-z0-9._-]+$/.test(id)) return null;
      gpu.id = id;
    }
    if (g.vramGb !== undefined) {
      const n = boundedNumber(g.vramGb, 0, 4096);
      if (n === null) return null;
      gpu.vramGb = n;
    }
    if (g.bandwidthGbs !== undefined) {
      const n = boundedNumber(g.bandwidthGbs, 0, 100000);
      if (n === null) return null;
      gpu.bandwidthGbs = n;
    }
    if (g.vendor !== undefined) {
      const vendor = oneOf(g.vendor, VENDORS);
      if (!vendor) return null;
      gpu.vendor = vendor;
    }
    if (g.unifiedMemory !== undefined) {
      if (typeof g.unifiedMemory !== 'boolean') return null;
      gpu.unifiedMemory = g.unifiedMemory;
    }
    specs.gpu = gpu;
  }

  if (raw.ram !== undefined) {
    const r = raw.ram;
    if (!isRec(r)) return null;
    const totalGb = boundedNumber(r.totalGb, 0, 65536);
    const source = oneOf(r.source, SOURCES);
    if (totalGb === null || !source) return null;
    specs.ram = { totalGb, source };
  }

  if (raw.cpu !== undefined) {
    const c = raw.cpu;
    if (!isRec(c)) return null;
    const rawName = cleanString(c.rawName, 200);
    const source = oneOf(c.source, SOURCES);
    if (!rawName || !source) return null;
    const cpu: NonNullable<SystemSpecs['cpu']> = { rawName, source };
    if (c.cores !== undefined) {
      const n = boundedNumber(c.cores, 0, 1024);
      if (n === null) return null;
      cpu.cores = n;
    }
    specs.cpu = cpu;
  }

  return specs;
}

export interface ExplainInput {
  verdict: string;
  specs: SystemSpecs;
  lang: string;
}

/** Valida el cuerpo de `/api/hw/explain`. Null si algo no cumple. */
export function validateExplainInput(body: unknown): ExplainInput | null {
  if (!isRec(body)) return null;
  const verdict = cleanString(body.verdict, MAX_VERDICT_LENGTH);
  if (!verdict || !/^[A-Za-z0-9_-]+$/.test(verdict)) return null;
  const lang = body.lang === undefined ? 'es' : oneOf(body.lang, SUPPORTED_LANGS);
  if (!lang) return null;
  const specs = sanitizeSpecs(body.specs);
  if (!specs) return null;
  return { verdict, specs, lang };
}

/**
 * JSON canónico: el orden de claves lo fija el código, no el cliente, así que
 * dos entradas equivalentes producen la misma cadena.
 */
export function canonicalExplainJson(input: ExplainInput): string {
  const { verdict, specs, lang } = input;
  const g = specs.gpu;
  const canonical = {
    v: 1,
    verdict,
    lang,
    specs: {
      os: specs.os,
      gpu: g
        ? {
            id: g.id ?? null,
            rawName: g.rawName,
            vramGb: g.vramGb ?? null,
            bandwidthGbs: g.bandwidthGbs ?? null,
            vendor: g.vendor ?? null,
            unifiedMemory: g.unifiedMemory ?? null,
            source: g.source
          }
        : null,
      ram: specs.ram ? { totalGb: specs.ram.totalGb, source: specs.ram.source } : null,
      cpu: specs.cpu
        ? { rawName: specs.cpu.rawName, cores: specs.cpu.cores ?? null, source: specs.cpu.source }
        : null
    }
  };
  return JSON.stringify(canonical);
}

/** Clave de caché de `explain`: SHA-256 (hex) del JSON canónico. */
export async function explainCacheKey(input: ExplainInput): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalExplainJson(input));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return 'explain:v1:' + hex;
}
