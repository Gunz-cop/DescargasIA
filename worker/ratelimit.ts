/**
 * Límite de peticiones por IP para la capa de IA (F7).
 *
 * Usa el límite NATIVO de Cloudflare (binding `ratelimits`, ver
 * `wrangler.jsonc`), que cuenta de forma atómica en la ubicación. El sistema
 * anterior leía y escribía una lista en KV (leer-modificar-escribir), que no es
 * atómico: una ráfaga concurrente superaba el límite y, con él, el gasto en
 * Workers AI.
 *
 * Equivalencia: antes 30 peticiones / 10 min (3 por minuto sostenido). Los
 * periodos nativos solo pueden ser 10 s o 60 s, así que se fija 3 peticiones /
 * 60 s: mismo ritmo sostenido, sin ser más permisivo. Contra el diseño
 * anterior cambia la forma: no hay ráfaga de 30 de golpe (máximo 3 por minuto)
 * y la ventana es fija, no deslizante, de modo que en el cruce entre dos
 * ventanas pueden pasar hasta 6 seguidas; el consumo sostenido sigue siendo 3
 * por minuto. Una consulta completa de la app son hasta 3 peticiones
 * (parse + gpu-lookup + explain): lo que sobre degrada a modo local.
 *
 * Fallo cerrado: si el limitador falla o no está enlazado, NO se llama a la IA
 * (responde 503 genérico). La app sigue entera en local; el coste de Workers AI
 * es lo que se protege.
 *
 * Privacidad: la clave es SHA-256(IP + sal); la IP no se guarda en claro ni se
 * registra. No se registra nunca el texto libre del usuario.
 */

/** Forma mínima del binding `RateLimit` de Cloudflare. */
export interface RateLimiterLike {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Periodo del límite nativo, en segundos (debe coincidir con wrangler.jsonc). */
export const RATE_LIMIT_PERIOD_SECONDS = 60;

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

export interface RateLimitResult {
  limited: boolean;
  /** true si el limitador falló y se cierra el paso (503), no por exceso de peticiones. */
  unavailable: boolean;
  retryAfter: number;
}

export async function checkRateLimit(
  limiter: RateLimiterLike | undefined,
  request: Request
): Promise<RateLimitResult> {
  try {
    if (!limiter) throw new Error('limiter_missing');
    const { success } = await limiter.limit({ key: await clientKey(request) });
    if (success) return { limited: false, unavailable: false, retryAfter: 0 };
    return { limited: true, unavailable: false, retryAfter: RATE_LIMIT_PERIOD_SECONDS };
  } catch {
    // Fallo cerrado: sin límite fiable no se gasta IA.
    return { limited: true, unavailable: true, retryAfter: RATE_LIMIT_PERIOD_SECONDS };
  }
}

export { TOO_MANY_REQUESTS, SERVICE_UNAVAILABLE };
