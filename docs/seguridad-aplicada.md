# Seguridad aplicada

Registro vivo de los controles de seguridad que **ya están aplicados** en `fuenteai.com`, para no repetir la auditoría cada vez que alguien pregunte «¿qué tenemos?». Se consulta aquí primero; solo se va a Cloudflare o al código para confirmar un dato dudoso.

- **Referencia:** OWASP ASVS 5.0. Los capítulos se citan de forma orientativa; todavía no hay una matriz formal requisito por requisito.
- **Alcance:** este repo (sitio Astro y Worker `fuenteai`) y la zona `fuenteai.com` de Cloudflare.
- **Regla de mantenimiento:** quien cambie un control (en el repo o en la zona) actualiza la tabla y la fecha en la misma tarea. Lo no comprobado va en «Sin verificar», nunca en las tablas de arriba.
- **Última revisión completa:** 2026-11-28. Origen: lectura del código y de la API de Cloudflare ese día.
- **Documentos relacionados:** el trabajo de cabeceras y CSP del issue #88 está en [`mejora/blockers/F6-security-headers-csp.md`](mejora/blockers/F6-security-headers-csp.md) y [`mejora/decisiones.md`](mejora/decisiones.md). Este registro lo resume y no lo sustituye; ante una contradicción, manda el registro de decisiones.

## 1. Zona de Cloudflare (`fuenteai.com`)

Se cambia en el panel o por la API, no en el repo. Valores leídos de la API el 2026-11-28.

| Control | Estado | ASVS (orientativo) |
| --- | --- | --- |
| Modo SSL/TLS | Full (strict). Estaba en Full; cambiado el 2026-11-28 | Comunicaciones |
| Always Use HTTPS | Activado el 2026-11-28. Estaba apagado: `http://fuenteai.com` respondía 200 sin redirigir | Comunicaciones |
| TLS mínimo | 1.2. Estaba en 1.0; cambiado el 2026-11-28. TLS 1.3 activo | Comunicaciones |
| Automatic HTTPS Rewrites | Activado | Comunicaciones |
| Encrypted Client Hello | Activado | Comunicaciones |
| HSTS | **Solo en la zona** (decisión del dueño, 2026-08-28): `max-age=15552000; includeSubDomains`, sin `preload`. No se añade a `public/_headers` | Comunicaciones |
| DNSSEC | Activo (ya lo estaba) | Configuración |
| Reglas gestionadas del WAF (conjunto gratuito) | Activas | Configuración |
| Protección DDoS de capa 7 | Activa | Disponibilidad |
| Normalización de peticiones | Activa | Validación |
| Browser Integrity Check | Activado | Configuración |
| Nivel de seguridad | Medio | Configuración |
| Dominio del Worker | `fuenteai.com` apunta al Worker `fuenteai` (dominio personalizado). `www` es un CNAME con proxy y redirige con 301 | Configuración |
| Registros de descubrimiento para agentes | SVCB `_mcp._agents` y `_a2a._agents`, TXT `_catalog._agents` y `_index._agents` | Configuración |
| Correo | Sin MX, SPF ni DMARC: el dominio no envía ni recibe correo | Configuración |
| Reglas personalizadas y de límite de peticiones en la zona | Ninguna | Disponibilidad |

## 2. Worker y despliegue (en el repo)

| Control | Dónde | Estado |
| --- | --- | --- |
| Un solo Worker delante de los assets; solo las rutas listadas en `run_worker_first` lo invocan (`/api/hw/*`, `/api/csp-report`, `/mcp`, `/a2a` y las páginas HTML) | `wrangler.jsonc` | Aplicado |
| Registro de peticiones del Worker | `wrangler.jsonc` (`observability`) | Activado |
| La capa de IA se apaga con `AI_ENABLED=false` y el límite nunca rompe la experiencia local | `wrangler.jsonc`, `worker/index.ts` | Aplicado |
| Durable Object `HwRateLimiter` (migración `v1-hw-rate-limiter`, `new_sqlite_classes`) para el tope sostenido de `/api/hw/*`. `wrangler deploy` aplica la migración sin pasos manuales; no renombrar ni borrar la clase sin una migración nueva | `wrangler.jsonc`, `worker/ratelimit.ts` | **Pendiente de auditoría, sin desplegar** |
| Despliegue desde `main` con GitHub Actions (`deploy.yml`) y cola de despliegue sin solapes (`concurrency`) | `.github/workflows/deploy.yml` | Aplicado |
| CI con auditoría del catálogo, del hardware, pruebas y auditoría de enlaces dentro de `npm run build` | `package.json`, `ci.yml` | Aplicado |
| Alias `fuenteai.g1721m.workers.dev` | `wrangler.jsonc` no lo desactiva: **responde 200** (comprobado el 2026-11-28) | **Pendiente** (ver §7) |

## 3. Cabeceras de seguridad

| Cabecera | Valor | Dónde |
| --- | --- | --- |
| `Strict-Transport-Security` | `max-age=15552000; includeSubDomains` | Zona de Cloudflare |
| `X-Content-Type-Options` | `nosniff` | `public/_headers` y `worker/security.ts` |
| `X-Frame-Options` | `SAMEORIGIN` en páginas; `DENY` en respuestas de la API | `public/_headers` y `worker/security.ts` |
| `Referrer-Policy` | `strict-origin-when-cross-origin` en páginas; `same-origin` en la API | ídem |
| `Permissions-Policy` | Geolocalización, micrófono y cámara desactivados | ídem |
| `Content-Security-Policy-Report-Only` | `default-src 'self'`; `object-src 'none'`; `base-uri 'self'`; `form-action 'self'`; `frame-ancestors 'self'`; `script-src` con tres orígenes (red publicitaria y Cloudflare Insights); `report-uri /api/csp-report` | `worker/csp.ts`, solo en HTML |
| `Content-Security-Policy` (que bloquea) | **No definida.** Está en observación a propósito: los creativos publicitarios encadenan orígenes que no aparecen en el repo | Decisión #88 |
| API (`/api/hw/*`) | `cache-control: no-store` y las anteriores | `worker/security.ts` |

Comprobado con `curl -I` el 2026-11-28 en la página principal: aparecen HSTS, `nosniff`, `X-Frame-Options`, `Referrer-Policy`, `Permissions-Policy` y la CSP en modo solo informe.

## 4. Endpoints y capa de agentes

| Endpoint | Control |
| --- | --- |
| `/api/hw/*` (modelos de IA que se pueden correr) | **Pendiente de auditoría, sin desplegar** (rama `seguridad/descargasia-limite`). Cuerpo máximo de 4 KB (413); JSON obligatorio; límite por IP en **dos capas**, ambas con clave = SHA-256(IP + sal fija), nunca la IP en claro: (1) límite NATIVO de Cloudflare (`HW_LIMITER`), 10 peticiones / 10 s, solo freno barato de ráfagas; (2) tope SOSTENIDO exacto en un Durable Object por clave (`HW_RATE_LIMITER`, clase `HwRateLimiter`), ventana deslizante: máximo 6 peticiones / 60 s y 30 / 10 min. Rechazo: 429 `{ok:false,reason:"rate_limited"}` con `Retry-After` (10 s si frena la capa nativa; el tiempo exacto hasta que caduque la marca más antigua si frena el DO). **Falla cerrado**: si cualquiera de las dos capas falla o no está enlazada, 503 `{ok:false,reason:"unavailable"}` con `Retry-After: 60` y no se llama a Workers AI (la app sigue en local). No se registra el texto libre del usuario. Métrica agregada `hw_rate_limited` con la capa que frenó (`native`, `burst` o `sustained`) y `hw_limiter_unavailable`. Errores de procesamiento con status 200 y `{ok:false,reason}` de una lista cerrada (`payload_too_large`, `empty_body`, `invalid_json`, `invalid_body`, `invalid_input`, `unknown_error`), nunca `err.message`. `explain`: `verdict` ≤ 64 caracteres, `lang` en es/sv/it/en, `specs` reducido a claves y tipos esperados con valores acotados; clave de caché KV (7 días) = SHA-256 del JSON canónico |
| Equivalencia y cifras del límite | **Corrección (2026-12-02):** la versión anterior de esta fila afirmaba que el límite nativo de 3/60 s conservaba el ritmo sostenido de las 30 / 10 min del KV. Era **falso**: el límite nativo es aproximado por diseño (contadores locales por ubicación, permisivo) y medido en producción dejó pasar 55 de 60 peticiones repartidas en 40 s (18 de 25 en ráfaga concurrente). Ahora el tope lo pone el Durable Object: 30 / 10 min (lo documentado desde F7) y 6 / 60 s de ráfaga, que cubre dos consultas completas de la app por minuto (cada una son hasta 3 llamadas: parse, gpu-lookup, explain); lo que sobre degrada a modo local. El DO es exacto porque procesa sus peticiones de una en una (la lectura, la decisión y la escritura son atómicas) y una rechazada no se anota, así que no alarga el bloqueo. El nativo se subió a 10 / 10 s para que su imprecisión nunca dé un 429 a un uso legítimo; su única función es cortar inundaciones antes de llegar al DO. Subir o bajar estos valores es decisión del dueño frente al coste de Workers AI. Coste añadido: una invocación de DO por petición que supere la capa nativa, y almacenamiento de hasta 30 marcas de tiempo por IP, que una alarma borra a los 10 min de inactividad |
| `/api/csp-report` | Cuerpo máximo de 16 KB; 30 reportes por IP por minuto; texto saneado (caracteres de control, longitud y listas de directivas); guarda solo ruta, directiva, origen bloqueado y familia del navegador, con retención de 30 días. Respondió 400 a un POST vacío |
| `/mcp`, `/a2a` | Solo lectura del catálogo público; `GET` responde 405 |
| `/auth.md` | Declara que no hay autenticación: todo es público, anónimo y de solo lectura |
| `/.well-known/*`, `/llms.txt`, `/api/openapi.json` | Datos públicos con CORS abierto |
| Cuentas, sesiones, contraseñas | No existen: no hay inicio de sesión |

## 5. Cadena de suministro y publicidad

| Control | Estado |
| --- | --- |
| Pruebas y auditorías (`catalog:audit`, `hw:audit`, `test:build`, `links:audit`) como parte de `npm run build` | Aplicado |
| `package-lock.json` versionado | Aplicado |
| Scripts de terceros: dos orígenes publicitarios y Cloudflare Insights, declarados en la CSP en observación | Aplicado (observación de 30 días en curso) |
| Dependabot (`.github/dependabot.yml`) | **No existe** |
| `npm audit` en el CI | **No encontrado** |

## 6. Cambios de esta revisión (2026-11-28)

- SSL de Full a Full (strict). Comprobado antes: el único origen es el Worker `fuenteai`.
- TLS mínimo de 1.0 a 1.2.
- Always Use HTTPS activado.
- Comprobado después: `http://fuenteai.com` y `www` redirigen con 301, el sitio responde 200, `/llms.txt` y `/.well-known/ai-catalog.json` responden 200, `/mcp` por GET responde 405 y `/es/` redirige con 301 a `/` (comportamiento ya documentado en `wrangler.jsonc`).
- Sin cambios en DNSSEC (ya estaba activo) ni en HSTS.

## 7. Pendientes

Ordenados por valor frente a esfuerzo. Al resolver uno, se mueve a la tabla que corresponda con su fecha.

1. **Alias `fuenteai.g1721m.workers.dev` activo:** hay una copia del sitio en otra dirección que no tiene HSTS (anotado en la evidencia de #88). Decidir si se desactiva con `workers_dev: false` y `preview_urls: false`. Es el mismo criterio que ya aplica CR7.
2. **Cerrar el blocker #88:** terminada la observación de 30 días, revisar los reportes de `/api/csp-report` y decidir si la CSP pasa a modo que bloquea. Sigue siendo decisión del dueño.
3. Valorar la ampliación de HSTS de 6 meses a 12 y, aparte, `preload`. Es difícil de revertir.
4. Añadir Dependabot y un paso de revisión de dependencias al CI.
5. Reglas personalizadas en la zona (límite de peticiones adicional sobre `/api/*`). Hoy no hay ninguna. El límite de `/api/hw/*` son dos capas (nativo de Workers + Durable Object exacto; pendiente de auditoría, sin desplegar); falta decidir si además se quiere una regla de zona.
9. **Medir el límite en producción tras desplegar** (ver «Sin verificar»): hasta entonces el tope de `/api/hw/*` solo está probado en local.
8. **Contrato `explain` cliente ↔ Worker:** `src/components/hardware/app.ts` envía `verdict` como array de estimaciones (y `specs` completos), mientras el Worker espera una cadena corta. Con el código actual `explain` responde `invalid_input` o 413 y la explicación con IA no se muestra. Es anterior a este cambio y no se tocó (alcance: solo Worker). Decidir qué contrato es el correcto y alinearlos.
6. Una prueba que vigile las cabeceras de seguridad (`tests/security-headers.test.mjs` existe: revisar qué cubre).
7. Si el dominio llegara a enviar correo: SPF, DKIM y DMARC. Hoy no los necesita; un dominio sin correo suele publicar `v=spf1 -all` y `DMARC p=reject` para evitar suplantación.

## XML y XXE (revisado 2026-11-28)

**Conclusión: no hay superficie de XXE.** Los endpoints (`/api/hw/*`, `/mcp`, `/a2a`, `/api/csp-report`) reciben JSON; `/api/csp-report` acepta el JSON de los navegadores y lo sanea antes de guardar. No hay parsers de XML en el código ni en las dependencias.

| Dónde | Qué hace | Riesgo |
| --- | --- | --- |
| `@resvg/resvg-js` | Renderiza imágenes OG propias en el build | Ninguno |
| `sitemap-index.xml` | Lo genera la integración de Astro | Ninguno |

**Cloudflare:** no hay un ajuste gratuito que configure parsers de XML. XXE se evita en el parser. En este repo no hace falta una regla de zona, porque ningún endpoint acepta XML.

## Regla: HSTS con `includeSubDomains` y subdominios nuevos

Este sitio envía `Strict-Transport-Security` con `includeSubDomains` en la zona de Cloudflare. Los navegadores que lo han visto **obligan a usar HTTPS en el dominio y en todos sus subdominios** durante la duración de `max-age`, y sin opción de «continuar de todos modos» si el certificado falla. No se puede retirar a los visitantes que ya lo guardaron: solo caduca (o se renueva con `max-age=0` cuando vuelven a visitar el sitio por HTTPS).

**Antes de crear cualquier subdominio** (por ejemplo `dev.`, `panel.`, `staging.`): comprobar que sirve HTTPS con un certificado válido. En Cloudflare, el certificado gratuito cubre el dominio y **un solo nivel** de subdominio (`panel.dominio.com` sí; `a.panel.dominio.com` no, saldría con error de certificado y quedaría inaccesible). Un servidor propio solo con HTTP, un panel de una máquina local o un host de un tercero sin HTTPS dejarían de abrirse en los navegadores que ya visitaron el sitio. No añadir `preload` sin una decisión expresa del dueño.

## Sin verificar

No se comprobó en esta revisión; no se debe dar por aplicado ni por ausente:

- Aplicaciones y políticas de Cloudflare Access (el token no mostró ese permiso).
- Reglas del WAF a nivel de cuenta y ajustes de Bot Fight Mode.
- Revisión línea por línea de `worker/agents/` (MCP y A2A) y de `worker/index.ts`: validación de entradas y manejo de errores.
- Comportamiento real del límite de `/api/hw/*` **en producción**. Local se midió con `wrangler dev` (ver Historial), pero el binding nativo local no se comporta como el de producción (allí es aproximado por ubicación) y el Durable Object local no cubre la distribución multi-ubicación de Cloudflare. Solo se mide tras desplegar. **Cómo medirlo (60 peticiones espaciadas):** desde una sola IP, 60 `POST https://fuenteai.com/api/hw/parse` con `{"text":""}` (no llega a Workers AI) y cabecera `Origin: https://fuenteai.com`, una cada ~0,67 s (≈ 40 s en total), contando códigos. Esperado: **6 respuestas 200** y 54 de 429 con `Retry-After`; si pasan bastantes más de 6, la regresión sigue. Repetir con 25 peticiones concurrentes (esperado: 6 pasan). Para el tope sostenido: una petición cada 12 s durante ~10,5 min (52 peticiones): esperado 30 pasan. Si se mide desde fuera, usar una IP propia y no repetir en bucle: cada petición rechazada cuesta una invocación.
- Que el namespace nativo `720417` no choca con otro Worker de la cuenta (al cambiar el valor a 10/10 s se modifica un recurso compartido por `namespace_id`), y que el Durable Object se despliega sin pasos manuales con el flujo real (`deploy.yml` con `wrangler-action`): se espera por documentación de `wrangler deploy`, no se ha desplegado.
- Que el fallo cerrado (503) se comporta como se espera si el binding falla en producción.
- Qué hacen los scripts de la red publicitaria una vez cargados (no están en el repo).
- Qué cubre exactamente `tests/security-headers.test.mjs`.
- Protección de la rama `main` y accesos al repositorio en GitHub.
- Escaneo completo (ASVS por requisito, pruebas de intrusión o análisis de dependencias). Está por decidir si se hace.

## Historial

| Fecha | Cambio |
| --- | --- |
| 2026-11-28 | Primera versión. SSL a strict, TLS mínimo 1.2 y HTTPS forzado en la zona. |
| 2026-11-28 | Añadida la revisión de XML y XXE. |
| 2026-12-01 | `/api/hw/*`: límite nativo de Cloudflare (3/60 s, falla cerrado) en lugar de KV; clave de caché de `explain` SHA-256 con validación de entrada; errores genéricos de lista cerrada. **Pendiente de auditoría, sin desplegar** (rama `seguridad/descargasia-worker`). |
| 2026-12-02 | **Regresión corregida: el límite de `/api/hw/*` era mucho más débil de lo documentado.** Medido en producción tras pasar de KV (30 / 10 min) al límite nativo (3 / 60 s): 60 peticiones a `/api/hw/parse` con `{"text":""}` desde una IP en 40 s → **55 pasaron y 5 recibieron 429**; en ráfaga de 25 seguidas pasaron 18. La afirmación de que el ritmo sostenido era equivalente era falsa (el nativo es aproximado por diseño). Nuevo diseño en dos capas: nativo 10 / 10 s como freno de ráfagas + Durable Object con ventana deslizante exacta (6 / 60 s y 30 / 10 min por IP hasheada), fallo cerrado, métrica por capa. Medición local con `wrangler dev` (misma prueba): 60 en 40 s → **6 pasan, 54 de 429**; ráfaga concurrente de 25 → **6 pasan**, 19 de 429, con el nativo muy permisivo para aislar el DO ; sostenida (una petición cada 12 s, 52 en 10,4 min): 30 pasan en los primeros 360 s, 429 con `Retry-After` hasta que la ventana se desliza y pasan 2 más (32 en total, coherente con 30 por cualquier ventana de 10 min). Con la capa nativa local activa (10 / 10 s) el resultado fue el mismo: 6 de 60. **Pendiente de auditoría, sin desplegar** (rama `seguridad/descargasia-limite`); la medición en producción está por hacer. |
