/**
 * Worker que sirve la app "¿qué modelos de IA puedo correr?" (F6 + F7).
 *
 * Enruta `/api/hw/*` a la capa de IA y delega TODO lo demás a `env.ASSETS`,
 * que sirve el sitio estático de Astro exactamente igual que antes. Ningún
 * cambio de esta fase puede romper las 86 fichas ni la navegación: si el
 * pathname no empieza por `/api/`, la petición va directa a los assets.
 *
 * Los tres endpoints son degradables: ante cualquier fallo devuelven
 * `{ ok: false, reason }` y el cliente continúa con el resolver local. La IA
 * nunca es camino crítico.
 *
 * F7 añade: límite por IP, validación de entrada, cabeceras de seguridad,
 * caché de `explain` en KV, métricas agregadas sin PII y un interruptor para
 * apagar la IA sin romper la app.
 *
 * Además delega en `worker/agents/` todo lo que el sitio expone a agentes de
 * IA: MCP en `/mcp`, A2A en `/a2a` y la negociación `Accept: text/markdown`.
 * Esa capa es independiente de esta —no comparte estado, bindings ni rutas— y
 * se resuelve antes que nada porque devuelve `null` en cuanto la petición no
 * es suya. Ver `docs/agent-readiness.md`.
 */

import {
  parseSpecs,
  lookupGpu,
  explainVerdict,
  normalizeGpuKey
} from './ai.ts';
import { checkRateLimit, TOO_MANY_REQUESTS, SERVICE_UNAVAILABLE } from './ratelimit.ts';
import { HwError, errorCode, validateExplainInput, explainCacheKey } from './hw-input.ts';
import { validateRequest, withSecurityHeaders } from './security.ts';
import { tryAgentRoutes, variesByAccept } from './agents/index.ts';
import { handleCspReport } from './csp-report.ts';
import { withCspReportOnly } from './csp.ts';
import type { SystemSpecs } from '../src/lib/hardware/types.ts';

// `Env` no se declara aqui: es el tipo global que genera `wrangler types` en
// `worker-configuration.d.ts` a partir de los bindings de `wrangler.jsonc`. Se
// escribia a mano y podia mentir —un binding nuevo en la config no aparecia en
// el tipo, y `tsc` lo daba por bueno—; ahora CI lo comprueba con
// `wrangler types --check`. El fichero se genera con `--strict-vars=false`
// a proposito: con las banderas por defecto `AI_ENABLED` sale con el tipo
// literal `"true"` (lo que hay hoy en la config) y la comparacion contra
// `'false'` de mas abajo pasa a ser un error de tipos, cuando es justo el
// interruptor que se voltea en runtime sin tocar el codigo.

/**
 * Métrica agregada. Nunca lleva el texto libre del usuario: solo el nombre del
 * evento y contadores numéricos. Es lo que permite saber la tasa de uso sin
 * registrar nada personal.
 */
function logMetric(name: string, fields: Record<string, number> = {}): void {
  console.log(JSON.stringify({ metric: name, ...fields }));
}

const MAX_BODY_BYTES = 4 * 1024;

/**
 * Lee el cuerpo como objeto JSON. Solo lanza `HwError` con un código de la lista
 * cerrada: el mensaje de `JSON.parse` u otro error interno nunca sale.
 */
async function readJson(request: Request, maxBytes: number): Promise<Record<string, unknown>> {
  const length = Number(request.headers.get('content-length') ?? 0);
  if (length > maxBytes) throw new HwError('payload_too_large');
  const text = await request.text();
  if (text.length > maxBytes) throw new HwError('payload_too_large');
  if (!text) throw new HwError('empty_body');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HwError('invalid_json');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HwError('invalid_body');
  }
  return parsed as Record<string, unknown>;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' }
  });
}

function fail(reason: string): Response {
  return json({ ok: false, reason }, 200);
}

async function handleParse(env: Env, request: Request): Promise<Response> {
  const body = (await readJson(request, 1024)) as { text?: unknown };
  const text = typeof body.text === 'string' ? body.text.slice(0, 1024) : '';
  if (!text.trim()) return fail('empty_text');
  const result = await parseSpecs(env.AI, text);
  logMetric('hw_parse', { resolver_hit: result.specs.gpu?.source === 'db' ? 1 : 0 });
  return json({ ok: true, ...result });
}

async function handleGpuLookup(env: Env, request: Request): Promise<Response> {
  const body = (await readJson(request, 1024)) as { name?: unknown };
  const name = typeof body.name === 'string' ? body.name.slice(0, 200).trim() : '';
  if (!name) return fail('empty_name');

  // lookupGpu reconcilia contra la base completa (gpus.json + Apple Silicon):
  // si la GPU es conocida devuelve datos reales sin consultar la IA; si no,
  // estima y cachea en KV 30 días.
  const result = await lookupGpu(env.AI, name, env.HW_CACHE);
  if (!result.known) {
    // Métrica agregada: cuántas veces se pidió una GPU que falta en la base.
    // Guardamos el contador en KV por nombre normalizado, nunca en un log.
    await recordUnmatchedGpu(env.HW_CACHE, name);
  }
  logMetric('hw_gpu_lookup', { known: result.known ? 1 : 0 });
  return json({ ok: true, ...result });
}

/** Cuenta, agregado por GPU normalizada, cuántas veces se pidió fuera de la base. */
async function recordUnmatchedGpu(cache: Env['HW_CACHE'], name: string): Promise<void> {
  const key = 'metrics:gpu:' + normalizeGpuKey(name);
  try {
    const prev = (await cache.get(key, 'json')) as { count?: number } | null;
    const count = (prev && typeof prev.count === 'number' ? prev.count : 0) + 1;
    await cache.put(key, JSON.stringify({ count }), { expirationTtl: 180 * 24 * 3600 });
  } catch {
    // Métrica best-effort.
  }
}

async function handleExplain(env: Env, request: Request): Promise<Response> {
  const body = await readJson(request, 4 * 1024);
  // Entrada validada y normalizada: solo claves y tipos esperados, valores
  // acotados. Lo que no cumple no llega ni al prompt ni a la clave de caché.
  const input = validateExplainInput(body);
  if (!input) return fail('invalid_input');

  // Caché KV 7 días: la misma consulta no vuelve a golpear a Workers AI.
  // Clave = SHA-256 del JSON canónico (orden de claves fijado por el código).
  const cacheKey = await explainCacheKey(input);
  try {
    const cached = (await env.HW_CACHE.get(cacheKey, 'json')) as { sentences?: string[]; tips?: string[] } | null;
    if (cached && Array.isArray(cached.sentences) && Array.isArray(cached.tips)) {
      logMetric('hw_explain_cache_hit');
      return json({ ok: true, sentences: cached.sentences, tips: cached.tips });
    }
  } catch {
    // Caché best-effort.
  }

  const result = await explainVerdict(env.AI, input);

  try {
    await env.HW_CACHE.put(cacheKey, JSON.stringify(result), { expirationTtl: 7 * 24 * 3600 });
  } catch {
    // Caché best-effort.
  }
  logMetric('hw_explain');
  return json({ ok: true, ...result });
}

// Clase del Durable Object del limitador sostenido: wrangler la busca en el
// módulo principal (migración en wrangler.jsonc).
export { HwRateLimiter } from './ratelimit.ts';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Capa de agentes primero: devuelve null salvo en /mcp, /a2a y en un GET
    // que pida `Accept: text/markdown`, asi que no puede interferir con nada de
    // lo de abajo. Nunca lanza: contiene sus propios errores (ver worker/agents/index.ts).
    const agent = await tryAgentRoutes(request, env);
    if (agent) return agent;

    // Solo /api/hw/*, NO todo /api/. El sitio publica ademas /api/catalog.json
    // y /api/openapi.json, que son assets estaticos: capturarlos aqui los
    // convertiria en un 405 en cuanto alguien los pidiera por GET.
    if (url.pathname.startsWith('/api/hw/')) {
      // Interruptor de la IA (F7): apagada, los tres endpoints devuelven
      // "disabled" y la app sigue funcionando entera en local.
      if (env.AI_ENABLED === 'false') {
        logMetric('hw_disabled');
        return withSecurityHeaders(json({ ok: false, reason: 'disabled' }));
      }

      if (request.method !== 'POST') {
        return withSecurityHeaders(new Response('Method Not Allowed', { status: 405 }));
      }

      const validation = validateRequest(request);
      if (!validation.ok) {
        logMetric('hw_rejected', { status: validation.status });
        return withSecurityHeaders(json({ ok: false, reason: validation.reason }, validation.status));
      }

      // Dos capas (ver worker/ratelimit.ts): freno nativo de ráfagas y tope
      // sostenido exacto en un Durable Object. Falla cerrado: si cualquiera no
      // responde, 503 genérico y NO se llama a Workers AI (la app sigue en local).
      const limit = await checkRateLimit({ native: env.HW_LIMITER, sustained: env.HW_RATE_LIMITER }, request);
      if (limit.limited) {
        // Métrica agregada: cuántas peticiones frena cada capa. Sin IP ni texto.
        if (limit.unavailable) logMetric('hw_limiter_unavailable');
        else logMetric('hw_rate_limited', { [limit.layer ?? 'unknown']: 1, retry_after: limit.retryAfter });
        const response = limit.unavailable
          ? json({ ok: false, reason: 'unavailable' }, SERVICE_UNAVAILABLE)
          : json({ ok: false, reason: 'rate_limited' }, TOO_MANY_REQUESTS);
        response.headers.set('retry-after', String(limit.retryAfter));
        return withSecurityHeaders(response);
      }

      try {
        if (url.pathname === '/api/hw/parse') return withSecurityHeaders(await handleParse(env, request));
        if (url.pathname === '/api/hw/gpu-lookup') return withSecurityHeaders(await handleGpuLookup(env, request));
        if (url.pathname === '/api/hw/explain') return withSecurityHeaders(await handleExplain(env, request));
        return withSecurityHeaders(new Response('Not Found', { status: 404 }));
      } catch (err) {
        // Código de una lista cerrada; nunca `err.message` ni texto del usuario.
        return withSecurityHeaders(fail(errorCode(err)));
      }
    }

    if (url.pathname === '/api/csp-report') {
      return handleCspReport(env.HW_CACHE, request);
    }

    // Todo lo demás se sirve como estaba: el sitio estático intacto.
    const response = withCspReportOnly(await env.ASSETS.fetch(request));

    // La misma URL puede devolver HTML o Markdown según `Accept`: sin este Vary
    // una caché intermedia podría servirle Markdown a un navegador.
    if (variesByAccept(request)) {
      const headers = new Headers(response.headers);
      headers.append('Vary', 'Accept');
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers
      });
    }
    return response;
  }
};
