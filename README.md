# claude-agy-bridge (V0)

Delegación verificable de **Claude Code → Antigravity CLI (`agy`)** para ahorrar cuota de Claude.
Node ≥ 22, sin dependencias. Usa tu sesión OAuth y tu perfil habitual de `agy` (suscripción Google AI Pro).

## Arquitectura

```
Claude ──(Bash)──> bin/agy-bridge.mjs ──> agy -p … --settings <sesión> (cwd = copia desechable del repo)
                        │                      │
                        │  log de agy ─> guardas en vivo: permiso efectivo, modelo y grupo de cuota,
                        │                ruta de suscripción, conversación, workspace
                        │  stream-json ─> informe (structured_output) + herramientas ejecutadas
                        ▼
   verificación determinista (citas en archivos, git diff, comandos observados, `verify` tras revisar)
                        ▼
   resumen compacto (stdout) + detalles bajo demanda (.state/runs/<id>/) + ledger.jsonl
```

| Pieza | Archivo |
|---|---|
| CLI (`start`, `continue`, `show`, `outcome`, `stats`, `quota`, `sessions`, `cancel`, `drop`, `doctor`) | `bin/agy-bridge.mjs` |
| Turno de delegación (bloqueo, prechequeos, clasificación, registro) | `src/delegate.mjs` |
| Proceso agy, timeout/cancelación (taskkill /T /F), parser de log y stream | `src/agy.mjs` |
| Copia del repo, huellas del original, diff por turno | `src/snapshot.mjs` |
| Prompt, extracción del informe, verificación, resumen compacto | `src/report.mjs` |
| Settings de sesión (modos nativos + deny de credenciales) | `src/permissions.mjs`, `config/profiles.json` |
| Modelos y cuota | `src/models.mjs`, `config/models.json` |
| Sesiones, bloqueos, ledger | `src/store.mjs` |
| Skill para Claude (no instalada) | `skill/agy-delegate/SKILL.md` |

## Decisiones

- **Copia desechable + modos nativos de agy.** agy trabaja sobre `.state/ws/<sesión>` (archivos rastreados y no
  ignorados, sin secretos ni >1 MB, con `git` propio) en **Auto mode** con `toolPermission: request-review` y el
  sandbox de terminal. Auto (Windows 11 24H2+, cuentas personales) edita dentro del workspace, ejecuta comandos en
  el sandbox, un revisor evalúa los que salen de él, y lo destructivo pide confirmación — que en headless se
  deniega y termina el turno (falla cerrado). Así Gemini puede **investigar, ejecutar pruebas e implementar**; lo
  que escriba solo llega al original como **parche** que Claude revisa. La copia protege el repo; **no** es un
  aislamiento del sistema: eso lo aportan el sandbox de agy y los permisos.
- **Copia ≠ aislamiento.** La copia protege el repo original de las herramientas de archivo y de los comandos que
  trabajan en el directorio actual. El **aislamiento del proceso** (que un comando no escriba fuera de la copia ni
  lea credenciales por la shell) solo lo da el sandbox de terminal de agy. Ver §Rendimiento y sandbox.
- **Única regla propia:** `deny` de *lectura* de credenciales de tu perfil (`.ssh`, `.aws`, `.npmrc`,
  `oauth_creds.json`, `AppData\Roaming`…), porque Auto lee fuera del workspace sin preguntar. Escribir fuera ya pide
  confirmación en Auto. No se deniegan carpetas enteras (`AppData`, `.gemini`): ahí están el temporal y el
  scratch que Auto necesita. Más `trustedWorkspaces` = copia y `useG1Credits:false` (sin créditos de pago).
- **Tu perfil habitual de agy**, sin perfiles paralelos: las conversaciones del puente aparecen en tu historial y
  `start --conversation <ID>` **adopta** cualquier conversación existente (también creada fuera del puente),
  reanudándola sobre la copia del repo indicado.
- **Conversaciones exactas.** `continue` reanuda solo el ID de la sesión, tras comprobar que su `.db` existe, y el
  log debe confirmar que agy envió el mensaje a ese ID; nunca se sustituye en silencio. Si el original cambió desde
  la copia, se niega (o `--refresh` sincroniza y se lo dice al agente).
- **Solo Gemini del grupo esperado** (ver §Modelos). Se aborta si el log muestra otro modelo/grupo o el endpoint de
  la API de Gemini; se eliminan del entorno `GEMINI_API_KEY`, `AGY_ADC_AUTH`, etc.
- **Afirmación ≠ evidencia.** Hallazgos: cita literal comprobada en el archivo. Cambios: git diff real. Comandos y
  pruebas: cruzados con las herramientas que agy ejecutó (un comando denegado no cuenta). Pruebas aprobadas con
  garantía: `verify`, ejecutado por el puente tras revisar el parche. Sin evidencia en el log de Gemini del grupo
  esperado por la ruta de suscripción, la ejecución queda `model_unverified` (exit 8), no `completed`.
  `outcome` cierra el ciclo en el ledger.

### Simplificado o descartado (y por qué)
- **Lista propia de comandos permitidos y `--allow-cmd`** (36 reglas): sustituidas por Auto nativo. Restringían
  a Gemini a leer; Auto le deja ejecutar pruebas y scripts dentro del sandbox.
- **Perfil ligero (`USERPROFILE` alternativo):** ahorraba ~7K tokens en la primera llamada, pero separaba el
  historial e impedía reanudar tus conversaciones. Además, la ejecución real mostró que las llamadas siguientes
  de un turno leen ese contexto de caché (`cache_read_tokens`), así que el ahorro real era menor.
- **`strict`:** en headless cancela el turno ante cualquier comando no listado (verificado en la 1.ª prueba real).
- Plugins comunitarios, servidor MCP/ACP, subagentes de Claude (no ahorran cuota) y `git worktree` (toca el repo
  original y no excluye secretos), como en la versión anterior.

## Rendimiento y sandbox

Medido con los mismos comandos y la misma copia (2.ª ejecución real frente a local, sin cuota):

| Comando | En el sandbox de agy | Local sin sandbox |
|---|---|---|
| `Get-ChildItem -Recurse -File \| Select-Object …` | 8,74 s | 0,44 s |
| `node src/index.js; node --test` | 5,76 s | 0,71 s |

≈5-8 s fijos por comando, de los que 1-1,5 s son del monitor de seguridad de agy (Flash Lite), que actúa con o sin
sandbox. En una investigación típica (2-5 comandos) son 10-40 s sobre ~1 min de modelo; en ciclos largos de
compilar-probar el coste crece con cada comando, que es lo que notas en tu uso habitual.

Decisión V1:
- **Sandbox activado por defecto, como interruptor único** (`config/profiles.json` → `sandbox.enabled`, o
  `AGY_BRIDGE_SANDBOX=0` para una sesión). El log de agy confirma si se activó y el resumen avisa si no.
- **Verificación pesada fuera del agente, después de revisar:** `agy-bridge verify --session N --cmd "CMD"`.
  El puente la ejecuta a velocidad nativa, sin sandbox, solo si el workspace coincide exactamente con el último
  parche capturado (`git status` limpio), es decir, con lo que se revisó. Su resultado entra en el prompt del
  siguiente `continue` (una sola vez). El comando lo escribe Claude o tú; nunca se toma del informe de Gemini.
  Lo que ejecuta (tests, scripts de `package.json`…) es código que Gemini pudo modificar: por eso el turno ya no
  ejecuta nada por su cuenta (`--verify` en start/continue se rechaza) y revisar el parche va primero.
  Si la verificación deja archivos nuevos en el workspace, se avisa: no forman parte del parche.
- **Qué pierdes con `enabled: false`** (más rápido, como tu Antigravity habitual): los comandos de Gemini corren
  como tú y pueden escribir fuera de la copia (incluido el repo original o lo enlazado con `--link`), leer
  credenciales con la shell (las reglas deny solo cubren las herramientas de archivo) y usar la red sin el proxy.
  Siguen: Auto con `request-review` (lo destructivo se deniega en headless), el revisor de seguridad de agy, la
  copia para las herramientas de archivo, el aviso si el original cambia durante la ejecución y la revisión del
  parche. Recomendación: mantenerlo activado hasta tener historial de implementaciones reales; si las pruebas de
  tus repos resultan lentas, desactivarlo es razonable para repos propios.
- **Limitación comprobada (2026-11-22):** con `enabled: false`, agy acepta `agentMode: auto` +
  `enableTerminalSandbox: false` (`/config`, 0 tokens) y el log de arranque no activa el sandbox de sesión, pero la
  [documentación oficial](https://antigravity.google/docs/agent-settings.md) indica que **Auto activa el sandbox
  automáticamente**. Sin una ejecución real no se sabe cuál prevalece, así que `enabled: false` **no garantiza**
  ni velocidad ni ausencia de aislamiento. Desactivarlo de verdad exigiría salir de Auto, y en headless eso hace
  que se denieguen los comandos. Por eso el interruptor se mantiene en `true` y el aviso del resumen lo explica.
- Sobrecoste propio del puente: ≈1,4 s por ejecución (copia, git, verificación, registro) en un repo pequeño, más
  una consulta `/usage` (≈4,8 s); la posterior se reutiliza como previa de la siguiente durante 10 min.

## Skill de Claude Code (V1)

```powershell
node bin/agy-bridge.mjs skill install     # unión ~/.claude/skills/agy-delegate → skill/agy-delegate
node bin/agy-bridge.mjs skill status
node bin/agy-bridge.mjs skill uninstall   # quita solo la unión; no toca nada ajeno
```
Tras instalar, abre una sesión nueva de Claude Code. Claude decide cuándo delegar según la skill: trabajo que le
costaría muchas llamadas o lecturas, autocontenido y barato de verificar; nada trivial ni dependiente de
decisiones del usuario. Lo anuncia en una línea, verifica en proporción al riesgo y registra `outcome`. Para una
sesión sin delegación basta con decírselo ("no delegues"); para desactivarla del todo, `skill uninstall`.
Implementaciones: alcance inicial limitado (cambios acotados, revisión completa del parche y después `verify`)
hasta que `stats` muestre implementaciones aceptadas.

## Modelos y cuota

Cuota: `agy -p "/usage" --output-format json` (0 tokens, sin conversación): `remaining_fraction` y `reset_time`
por grupo. Grupos de tu cuenta Pro:

| Grupo | Modelos | Ventanas | Política |
|---|---|---|---|
| Gemini Models | Neon, Hydrogen, Orchestrator (Neon), 3.8 Flash | semanal + 5 h | por defecto |
| Gemini 4 Argon | Argon | semanal | solo `--tier argon`/`--model`, o `--allow-argon` si el principal está bajo umbral; aviso si se gasta más rápido que el ritmo semanal |
| Claude and GPT models | Opus, Sonnet, GPT-OSS | semanal + 5 h | prohibido |

Selección (`config/models.json`, editable): `--model` > `--tier` > tabla `kinds` > modo.

| tier | modelo | kinds | motivo |
|---|---|---|---|
| light | gemini-3.8-flash-high | logs, inventory, docs | mecánico y voluminoso |
| standard | **gemini-4-neon-medium** | explore, bug-hunt, debug, review, tests; modo read | el más capaz del grupo principal (model card: Terminal-bench 65 %, FrontierCode 46 % vs ~55 % y 36 % de Hydrogen); ~2× coste por token de Hydrogen, asumible con la cuota medida |
| deep | gemini-4-neon-high | impl, architecture; modo write | más razonamiento |
| argon | gemini-4-argon-medium | — | cuota aparte, uso selectivo |

Hydrogen sigue disponible con `--model`. Orchestrator excluido (reparte entre modelos; no verificable).
Antes de cada turno se consulta `/usage`: bajo umbral (semanal < 10 %, 5 h < 5 %) se bloquea (exit 9) antes de
crear nada; si `/usage` falla, también se bloquea (exit 9; `quota.check=false` lo omite a sabiendas); nunca se cambia de grupo en silencio. Después se vuelve a consultar y el ledger guarda el **consumo
medido** (aprox.: incluye cualquier uso simultáneo de la cuenta). `stats` agrupa por kind · modo · modelo con
corroboración, `outcome` y cuota: es la base para ajustar la tabla con datos.

## Ejecuciones reales

| | 1.ª (2026-11-21) | 2.ª (2026-11-22) | 3.ª (2026-11-22, escritura) |
|---|---|---|---|
| Configuración | `strict`, Hydrogen Medium | Auto + request-review, Neon Medium | Auto + request-review, Neon High, `--mode write --kind impl --verify "node --test"` |
| Resultado | turno cancelado al denegar `Get-ChildItem`; sin informe | **completed**, 3/3 hallazgos corroborados, `outcome: accepted` | **completed**, 2 bugs corregidos con causa raíz + 3 pruebas de regresión; `--verify` exit 0 (4/4); `accepted` |
| Herramientas | 1 comando denegado, 3 lecturas | 1 listado, 7 lecturas, `node src/index.js; node --test` en el sandbox; 0 denegaciones | 17 herramientas (lecturas, ediciones y `node --test` en la copia); 0 denegaciones, 0 avisos |
| Tokens | 19 952 (1 llamada) | 28 226: entrada 24 483 (+36 358 de caché), salida 3 743, razonamiento 2 121; 3 llamadas | 39 507: entrada 32 781 (+109 858 de caché), salida 6 726, razonamiento 4 155 |
| Tiempo | 11 s agy | 49 s de turno, 54 s agy, 66 s en total con las dos consultas de cuota | 110 s en total |
| Cuota medida | 0,11 pp (5 h) / 0,03 pp (semana) | 0,45 pp (5 h) / 0,13 pp (semana), incluye el revisor Flash Lite | 0,84 pp (5 h) / 0,24 pp (semana) |
| Original | sin cambios | sin cambios (hash y mtime, incluido `.git`) | sin cambios (hash de los 43 archivos); parche aplicado en un clon: 4/4 pruebas, `Total PE: 129.8` |

Verificado en la 2.ª: log `toolPermission=request-review`, `SetCycleMode: auto`, sandbox activado, 14 reglas
deny cargadas, modelo `Gemini 4 Neon (Medium)` por `cloudcode-pa`; el informe llega en `result.structured_output`
(fixtures en `test/fixtures/`). Gemini encontró los dos bugs sembrados, los confirmó ejecutando el código y las
pruebas, y propuso la corrección mínima correcta.

4.ª (2026-11-22, el puente mejorándose a sí mismo): Neon High corrigió la huella por contenido y los estados de
herramientas (`exit_mismatch`, `started_only`, `failed_in_agy`) sobre un clon congelado. Código correcto,
integrado tal cual. Su prueba de huella falló en el sandbox y en Windows y la retoqué (`accepted` con nota).
Coste alto: 186 639 tokens, 471 s, 4,79 pp de la ventana de 5 h y 1,37 pp de la semanal (36 herramientas, muchas
iteraciones por no poder ejecutar su prueba). Conclusión: delegar tareas pequeñas sale caro; reservarlo para
trabajo que a Claude le costaría bastante más.

## Uso

```powershell
node bin/agy-bridge.mjs doctor                      # agy, modelos, permisos efectivos y cuota (0 tokens)
node bin/agy-bridge.mjs quota
node bin/agy-bridge.mjs start --repo D:\proyecto --session auth-bug --kind bug-hunt --task "…"
node bin/agy-bridge.mjs start --repo D:\proyecto --session retoma --conversation <ID-de-agy> --task "…"
node bin/agy-bridge.mjs continue --session auth-bug --task "Profundiza en F2"
node bin/agy-bridge.mjs start --repo D:\proyecto --session fix --mode write --kind impl --task "…"
node bin/agy-bridge.mjs show <RUN_ID> --section patch      # revisar primero
node bin/agy-bridge.mjs verify --session fix --cmd "npm test"
node bin/agy-bridge.mjs show <RUN_ID> --section findings   # summary|findings|changes|commands|uncertainties|next|patch|prompt|raw
node bin/agy-bridge.mjs outcome <RUN_ID> --result accepted --note "…"
node bin/agy-bridge.mjs stats
```
Escritura: el parche se aplica con el `applyHint` de `show --section changes` (`--link node_modules` si las
pruebas necesitan dependencias: la unión es escribible, está dentro del workspace y apunta al original, así que
queda fuera de la protección de la copia y sus cambios no salen en el parche; el resumen lo avisa siempre).

Códigos de salida: 0 ok · 2 uso · 3 agy (incl. `permission_denied`) · 4 timeout · 5 cancelado · 6 sesión ocupada ·
7 salida inválida · 8 integridad · 9 cuota. Turnos: tope de seguridad 12; 2 turnos seguidos fallidos o sin
respaldo bloquean el siguiente (`rework_loop`); `--force-turn` lo salta.

## Riesgos y límites abiertos
- Auto puede leer fuera del workspace (salvo las rutas denegadas), p. ej. otros proyectos; el puente **señala**
  toda ruta externa usada. El sandbox de comandos bloquea `AppData\Roaming` y `.git-credentials`.
- Lo que el revisor de Auto retiene termina el turno (`permission_denied`); se ve en el resumen con el stderr.
- Una conversación pertenece a una sola sesión del puente (adoptarla desde otra da `conversation_in_use`). El
  puente no puede detectar si la tienes abierta a la vez en tu Antigravity: no lo hagas en paralelo.
- La copia no incluye historial git ni archivos ignorados; copiar repos grandes cuesta segundos.
- Los logs de agy (`.state/runs/*/agy.log`) contienen tu correo: no compartirlos.

## Pendiente
1. Validado en la 3.ª ejecución: Auto edita en headless sin denegaciones y el parche aplica (entonces con el antiguo
   `--verify`, hoy `verify` tras revisar).
2. Sandbox desactivado: ver la limitación en «Rendimiento y sandbox». Antes de usar `enabled: false` hay que hacer
   una ejecución real para saber si Auto lo reactiva.
3. Con ~20-30 ejecuciones registradas, ajustar `config/models.json` por kind con `stats`.
