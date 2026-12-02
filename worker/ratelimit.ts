/**
 * Límite de peticiones por IP para la capa de IA (F7). Dos capas, ambas por
 * IP hasheada (SHA-256(IP + sal); la IP nunca se guarda ni se registra en claro):
 *
 *  1. Límite NATIVO de Cloudflare (binding `ratelimits` `HW_LIMITER`): freno
 *     barato de ráfagas. 10 peticiones / 10 s por clave. Es APROXIMADO por
 *     diseño (contadores locales por ubicación, permisivo y con caché), por lo
 *     que NO se puede usar como tope: el 2026-12-02 se midió en producción con
 *     3/60 s que 55 de 60 peticiones repartidas en 40 s pasaban. Aquí solo
 *     sirve para cortar inundaciones antes de molestar a la capa 2.
 *
 *     Por qué 10/10 s y no 3/60 s: el tope real lo pone la capa 2; el nativo
 *     debe ser MÁS LAXO que la ráfaga legítima para no dar falsos 429 por su
 *     imprecisión (una consulta completa son 3 llamadas, dos consultas seguidas
 *     6). 10 en 10 s no lo alcanza ninguna persona y sí un bucle de script.
 *
 *  2. Tope SOSTENIDO exacto: un Durable Object por clave de IP hasheada
 *     (`HwRateLimiter`), con ventana deslizante y dos topes a la vez:
 *       - ráfaga:     6 peticiones / 60 s  (2 consultas completas por minuto);
 *       - sostenido: 30 peticiones / 10 min (el tope documentado desde F7).
 *     Un DO procesa sus peticiones de una en una (input gate): la lectura,
 *     la decisión y la escritura son atómicas, a diferencia del contador KV
 *     anterior (leer-modificar-escribir), que una ráfaga concurrente superaba.
 *     Las peticiones rechazadas NO se anotan: no alargan el bloqueo.
 *
 * Fallo cerrado: si cualquiera de las dos capas falla o no está enlazada, NO se
 * llama a la IA (503 genérico). La app sigue entera en local; lo que se protege
 * es el gasto de Workers AI.
 *
 * Privacidad: la clave es el hash; el DO guarda solo marcas de tiempo y se
 * borra solo (alarma) cuando la ventana queda vacía. No se registra nunca el
 * texto libre del usuario.
 */

/** Forma mínima del binding `RateLimit` de Cloudflare. */
export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Forma mínima del namespace del Durable Object (lo que usamos de él). */
export interface SustainedNamespaceLike {
  idFromName(name: string): unknown;
  get(id: never): { fetch(request: Request): Promise<Response> };
}

export interface RateLimiters {
  native: RateLimiterLike | undefined;
  sustained: SustainedNamespaceLike | undefined;
}

/** Periodo del límite nativo, en segundos (debe coincidir con wrangler.jsonc). */
export const NATIVE_PERIOD_SECONDS = 10;

/** Ráfaga máxima por IP: 6 peticiones en 60 s = 2 consultas completas (3 llamadas). */
export const BURST_MAX = 6;
export const BURST_WINDOW_MS = 60 * 1000;
/** Tope sostenido por IP: 30 peticiones en 10 min. */
export const SUSTAINED_MAX = 30;
export const SUSTAINED_WINDOW_MS = 10 * 60 * 1000;

/** Status al superar el límite. */
const TOO_MANY_REQUESTS = 429;
/** Status cuando el limitador no responde (fallo cerrado). */
const SERVICE_UNAVAILABLE = 503;

/**
 * Sal fija del hash de IP. No es un secreto de verdad para este uso: solo evita
 * que alguien reaproveche una rainbow table de SHA-256(ip) ya calculada.
 */
const IP_SALT = 'fuenteai-rate-limit-v1';

/** Hash SHA-256 de la IP + sal: nunca guardamos la dirección en claro. */
async function hashIp(ip: string): Promise<string> {
  const bytes = new TextEncoder().encode(ip + IP_SALT);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Clave por IP hasheada (SHA-256 + sal). */
export async function clientKey(request: Request): Promise<string> {
  const ip =
    request.headers.get('cf-connecting-ip') ??
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ??
    'local';
  return 'rl:' + (await hashIp(ip));
}

// --- Ventana deslizante (función pura, probada sin Cloudflare) ---------------

export interface WindowDecision {
  /** Marcas de tiempo (ms) a conservar; incluye `now` solo si la petición pasa. */
  hits: number[];
  limited: boolean;
  /** Cuál de los dos topes se superó (el que obliga a esperar más). */
  reason: 'burst' | 'sustained' | null;
  /** Segundos hasta que una petición nueva pueda pasar; 0 si no está limitada. */
  retryAfter: number;
}

/**
 * Decide si una petición en `now` (ms) cabe en los dos topes y devuelve la lista
 * de marcas ya podada. `hits` va en orden ascendente (así lo escribe este código).
 */
export function evaluateWindow(hits: number[], now: number): WindowDecision {
  const kept = hits.filter((t) => t > now - SUSTAINED_WINDOW_MS && t <= now);
  const inBurst = kept.filter((t) => t > now - BURST_WINDOW_MS);

  // Espera hasta que caduque la marca que deja el recuento por debajo del tope.
  let waitBurst = 0;
  if (inBurst.length >= BURST_MAX) {
    waitBurst = inBurst[inBurst.length - BURST_MAX] + BURST_WINDOW_MS - now;
  }
  let waitSustained = 0;
  if (kept.length >= SUSTAINED_MAX) {
    waitSustained = kept[kept.length - SUSTAINED_MAX] + SUSTAINED_WINDOW_MS - now;
  }

  if (waitBurst > 0 || waitSustained > 0) {
    const reason = waitSustained >= waitBurst ? 'sustained' : 'burst';
    const retryAfter = Math.max(1, Math.ceil(Math.max(waitBurst, waitSustained) / 1000));
    return { hits: kept, limited: true, reason, retryAfter };
  }
  return { hits: [...kept, now], limited: false, reason: null, retryAfter: 0 };
}

// --- Durable Object ---------------------------------------------------------

/** Parte del `DurableObjectState` que usamos (así se prueba con un doble simple). */
export interface RateLimiterState {
  storage: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
    deleteAll(): Promise<void>;
    setAlarm(time: number): Promise<void>;
  };
}

const HITS_KEY = 'hits';

/**
 * Un objeto por clave de IP hasheada. Responde a un POST con
 * `{ limited, reason, retryAfter }`. Sin dependencias de `cloudflare:workers`
 * (se usa `fetch`, no RPC) para que las pruebas lo importen desde Node.
 */
export class HwRateLimiter {
  private readonly state: RateLimiterState;

  constructor(state: RateLimiterState, _env?: unknown) {
    this.state = state;
  }

  /** `now` solo se inyecta en pruebas. */
  async fetch(_request: Request, now: number = Date.now()): Promise<Response> {
    const stored = await this.state.storage.get(HITS_KEY);
    const hits = Array.isArray(stored) ? (stored as number[]).filter((t) => typeof t === 'number') : [];
    const decision = evaluateWindow(hits, now);
    // Una petición rechazada no modifica el estado: no alarga el bloqueo.
    if (!decision.limited) {
      await this.state.storage.put(HITS_KEY, decision.hits);
      await this.state.storage.setAlarm(now + SUSTAINED_WINDOW_MS + 1000);
    }
    return new Response(
      JSON.stringify({ limited: decision.limited, reason: decision.reason, retryAfter: decision.retryAfter }),
      { headers: { 'content-type': 'application/json' } }
    );
  }

  /** Limpieza: pasada la ventana, el objeto no deja nada guardado. */
  async alarm(now: number = Date.now()): Promise<void> {
    const stored = await this.state.storage.get(HITS_KEY);
    const hits = Array.isArray(stored) ? (stored as number[]) : [];
    const live = hits.filter((t) => t > now - SUSTAINED_WINDOW_MS);
    if (live.length === 0) {
      await this.state.storage.deleteAll();
    } else {
      await this.state.storage.put(HITS_KEY, live);
      await this.state.storage.setAlarm(live[0] + SUSTAINED_WINDOW_MS + 1000);
    }
  }
}

// --- Orquestación -----------------------------------------------------------

export type LimitLayer = 'native' | 'burst' | 'sustained' | 'unavailable';

export interface RateLimitResult {
  limited: boolean;
  /** true si el limitador falló y se cierra el paso (503), no por exceso de peticiones. */
  unavailable: boolean;
  retryAfter: number;
  /** Qué capa decidió; null si la petición pasa. Solo para la métrica agregada. */
  layer: LimitLayer | null;
}

export async function checkRateLimit(limiters: RateLimiters, request: Request): Promise<RateLimitResult> {
  try {
    if (!limiters.native || !limiters.sustained) throw new Error('limiter_missing');
    const key = await clientKey(request);

    // Capa 1: freno barato de ráfagas.
    const { success } = await limiters.native.limit({ key });
    if (!success) {
      return { limited: true, unavailable: false, retryAfter: NATIVE_PERIOD_SECONDS, layer: 'native' };
    }

    // Capa 2: tope exacto. Cualquier respuesta que no sea la esperada cierra el paso.
    const stub = limiters.sustained.get(limiters.sustained.idFromName(key) as never);
    const res = await stub.fetch(new Request('https://rate-limiter.internal/check', { method: 'POST' }));
    if (!res.ok) throw new Error('limiter_bad_status');
    const body = (await res.json()) as { limited?: unknown; reason?: unknown; retryAfter?: unknown };
    if (typeof body.limited !== 'boolean') throw new Error('limiter_bad_body');
    if (!body.limited) return { limited: false, unavailable: false, retryAfter: 0, layer: null };
    const retryAfter =
      typeof body.retryAfter === 'number' && body.retryAfter >= 1 ? Math.ceil(body.retryAfter) : 60;
    return {
      limited: true,
      unavailable: false,
      retryAfter,
      layer: body.reason === 'sustained' ? 'sustained' : 'burst'
    };
  } catch {
    // Fallo cerrado: sin límite fiable no se gasta IA.
    return { limited: true, unavailable: true, retryAfter: 60, layer: 'unavailable' };
  }
}

export { TOO_MANY_REQUESTS, SERVICE_UNAVAILABLE };
