# agy-delegate (V1.1)

Colaboración **Claude Code ↔ Antigravity CLI (`agy`)** en el mismo repositorio para ahorrar cuota de Claude.
Node ≥ 22, sin dependencias. Usa tu sesión OAuth y tu perfil habitual de `agy` (suscripción Google AI Pro).

## Arquitectura

```
Claude ──(Bash)──> bin/agy-delegate.mjs ──> agy -p … --settings <sesión> (cwd = el repo real; --isolation copy: copia)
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
| CLI (`start`, `continue`, `verify`, `revert`, `show`, `outcome`, `stats`, `quota`, `sessions`, `cancel`, `drop`, `doctor`, `skill`) | `bin/agy-delegate.mjs` |
| Turno de delegación (bloqueos, prechequeos, clasificación, registro) | `src/delegate.mjs` |
| Proceso agy, timeout/cancelación (taskkill /T /F), parser de log y stream, ocultación de credenciales | `src/agy.mjs` |
| Modo directo: árboles git con índice temporal, diff y reversión por turno | `src/tree.mjs` |
| Modo copia: copia del repo, huellas del original | `src/snapshot.mjs` |
| Prompt, extracción del informe, verificación, resumen compacto | `src/report.mjs` |
| Settings de sesión (modos nativos + deny de credenciales) | `src/permissions.mjs`, `config/profiles.json` |
| Modelos y cuota | `src/models.mjs`, `config/models.json` |
| Sesiones, bloqueos, ledger | `src/store.mjs` |
| Skill para Claude (no instalada) | `skill/agy-delegate/SKILL.md` |

## Decisiones

- **Modo directo (por defecto): mismo repo, mismo entorno.** Gemini trabaja en la raíz git del proyecto con sus
  dependencias, `.env`, configuración local y servicios, como en tu Antigravity habitual. Corre en **Auto mode**
  con `toolPermission: request-review` y el sandbox de terminal:
  - edita y ejecuta pruebas o scripts sin preguntar;
  - lo destructivo o fuera del proyecto pide confirmación, que en headless se deniega y termina el turno;
  - el sandbox deja `.git` en solo lectura, así que Gemini no puede commitear ni mover HEAD.
- **Trabajo secuencial.** Un bloqueo por repo impide dos turnos de agy (o `verify`/`revert`) a la vez sobre el
  mismo repo, también entre sesiones distintas. Claude no edita ese repo mientras Gemini trabaja (regla de la
  skill). Los cambios que Claude o tú hagáis entre turnos no se atribuyen a Gemini, y en el siguiente `continue`
  Gemini recibe la lista de archivos tocados.
- **Registro de cada turno sin tocar tu git.** Antes y después del turno se toma una instantánea del árbol de
  trabajo: copia de `.git/index` → índice temporal → `git add -A` → `git write-tree`.
  - Qué capta: archivos seguidos y nuevos no ignorados, y los borrados.
  - Qué no toca: tu índice (ni lo preparado), HEAD, ramas, stash ni tus cambios sin commit. Solo se añaden
    objetos sueltos a `.git/objects`, que `git gc` limpia.
  - Qué se obtiene: el diff entre las dos instantáneas, que es exactamente lo que cambió en el turno aunque ya
    tuvieras cambios sin commit.
  - Comprobado con un repo sin commits, merge en conflicto en curso, HEAD separado, nombres con espacios y
    acentos, archivos preparados a medias y `autocrlf=true`.
- **Reversión segura.** `revert RUN_ID` devuelve los archivos del turno a su estado previo solo si siguen
  exactamente como los dejó ese turno. Si alguno cambió después, no toca nada e informa del conflicto. Restaura
  los bytes exactos cuando el índice permite saber la forma original (finales de línea); si no, lo mismo que haría
  `git checkout`.
- **Modo copia (`--isolation copy`), alternativa.** Copia desechable sin secretos ni ignorados; los cambios llegan
  al original como parche (`applyHint`). Sirve para trabajo en paralelo o repos sin git. No hay worktrees: la
  copia ya cubre el paralelismo y un worktree tendría los mismos problemas de dependencias.
- **Única regla propia:** `deny` de *lectura* de credenciales de **tu perfil de usuario** (`.ssh`, `.aws`, `.npmrc`,
  `oauth_creds.json`, `AppData\Roaming`…), porque Auto lee fuera del workspace sin preguntar. **No** se bloquea
  `.env` ni la configuración del proyecto. Más `trustedWorkspaces` = el repo y `useG1Credits:false` (sin créditos
  de pago).
- **Credenciales fuera de los registros.** Gemini puede leer `.env`, pero el prompt le pide no copiar valores en su
  informe. El puente oculta valores de claves sensibles (`*_API_KEY=`, `*TOKEN*`, `*PASSWORD*`…) y tokens
  reconocibles en `stream.jsonl`, `run.json`, el resumen y el stderr guardado.
- **Tu perfil habitual de agy**, sin perfiles paralelos: las conversaciones del puente aparecen en tu historial, y
  `start --conversation <ID>` continúa cualquier conversación existente (también creada fuera del puente) **en el
  mismo directorio**. Una conversación pertenece a una sola sesión del puente.
- **Conversaciones exactas.** `continue` reanuda solo el ID de la sesión, tras comprobar que su `.db` existe, y el
  log debe confirmar que agy envió el mensaje a ese ID; nunca se sustituye en silencio.
- **Solo Gemini del grupo esperado** (ver §Modelos). Se aborta si el log muestra otro modelo/grupo o el endpoint de
  la API de Gemini; se eliminan del entorno `GEMINI_API_KEY`, `AGY_ADC_AUTH`, etc.
- **Afirmación ≠ evidencia.** Hallazgos: cita literal comprobada en el archivo. Cambios: git diff real. Comandos y
  pruebas: cruzados con las herramientas que agy ejecutó. Solo cuenta lo **terminado**, con el exit code real
  (`observed`, `exit_mismatch`, `no_exit`, `started_only`, `failed_in_agy`, `not_observed`). `verify` ejecuta
  pruebas sobre el árbol exacto que dejó el turno; su resultado solo vuelve a Gemini si el código no cambió antes
  del siguiente turno.
- **Modelo confirmado.** Sin evidencia en el log de Gemini del grupo esperado por la ruta de suscripción, la
  ejecución queda `model_unverified` (exit 8). La variante real ("Gemini 4 Neon (Low)" frente a `neon-high`) se
  registra, se avisa si difiere y `stats` agrupa por ella. `outcome` cierra el ciclo en el ledger.

### Simplificado o descartado (y por qué)
- **Lista propia de comandos permitidos y `--allow-cmd`** (36 reglas): sustituidas por Auto nativo. Restringían
  a Gemini a leer; Auto le deja ejecutar pruebas y scripts dentro del sandbox.
- **Perfil ligero (`USERPROFILE` alternativo):** ahorraba ~7K tokens en la primera llamada, pero separaba el
  historial e impedía reanudar tus conversaciones. Además, la ejecución real mostró que las llamadas siguientes
  de un turno leen ese contexto de caché (`cache_read_tokens`), así que el ahorro real era menor.
- **`strict`:** en headless cancela el turno ante cualquier comando no listado (verificado en la 1.ª prueba real).
- **Copia como modo por defecto (V1.1):** obligaba a reinstalar o enlazar dependencias, perdía `.env` y la
  configuración local, rompía la continuidad de rutas con tus conversaciones y añadía un paso de aplicar parches
  (con conflictos y finales de línea). Sustituida por el modo directo; se conserva como `--isolation copy`.
- **`git worktree --detach` para paralelismo:** no se implementó. Tiene los mismos problemas de dependencias que
  la copia, y esta ya cubre el caso.
- Plugins comunitarios, servidor MCP/ACP y subagentes de Claude (no ahorran cuota).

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
  `AGY_DELEGATE_SANDBOX=0` para una sesión). El log de agy confirma si se activó y el resumen avisa si no.
- **Pruebas pesadas en nativo.** En modo directo Claude puede ejecutar las pruebas en el propio repo. `agy-delegate
  verify --session N --cmd "CMD"` hace lo mismo y, si fallan, envía la salida a Gemini en el siguiente `continue`.
  - Solo se ejecuta sobre el árbol exacto que dejó el último turno.
  - El comando lo escribe Claude o tú; nunca se toma del informe de Gemini.
  - El turno no ejecuta nada por su cuenta: `--verify` en start/continue se rechaza.
  - Si la verificación modifica archivos (snapshots, artefactos), se avisa.
- **El sandbox parece impedir escribir en rutas ignoradas por git** (`node_modules`, `dist`, cachés). Indicios: el
  `EPERM` en la 4.ª ejecución y un [hilo del foro de Google](https://discuss.ai.google.dev/t/sandboxed-terminal-looses-ability-to-use-venv-node-modules-or-anything-in-gitignore/125981).
  Builds e instalaciones conviene que los ejecute Claude o `verify`; el prompt pide a Gemini que informe del
  bloqueo en vez de insistir.
- **Qué pierdes con `enabled: false`** (más rápido, como tu Antigravity habitual): los comandos de Gemini corren
  como tú, también fuera del repo, y usan la red sin el proxy. Siguen activos:
  - Auto con `request-review` (lo destructivo se deniega en headless);
  - el revisor de seguridad de agy;
  - el diff por turno y `revert`.
- **Limitación comprobada (2026-11-22):** con `enabled: false`, agy acepta `agentMode: auto` +
  `enableTerminalSandbox: false` (`/config`, 0 tokens) y el log de arranque no activa el sandbox de sesión, pero la
  [documentación oficial](https://antigravity.google/docs/agent-settings.md) indica que **Auto activa el sandbox
  automáticamente**. Sin una ejecución real no se sabe cuál prevalece, así que `enabled: false` **no garantiza**
  ni velocidad ni ausencia de aislamiento. Desactivarlo de verdad exigiría salir de Auto, y en headless eso hace
  que se denieguen los comandos. Por eso el interruptor se mantiene en `true` y el aviso del resumen lo explica.
- Sobrecoste propio del puente: dos instantáneas de árbol por turno, más una consulta `/usage` (≈4,8 s) cuya
  respuesta posterior se reutiliza como previa de la siguiente durante 10 min. Las instantáneas aprovechan la
  caché de stat del índice: git solo vuelve a leer lo modificado. Medido: 0,4-0,6 s por instantánea en un repo de
  5 000 archivos y 100 MB, con `node_modules` ignorado y cambios sin commit (≈1 s por turno).

## Skill de Claude Code (V1)

```powershell
node bin/agy-delegate.mjs skill install     # unión ~/.claude/skills/agy-delegate + 1 línea @import en ~/.claude/CLAUDE.md
node bin/agy-delegate.mjs skill status
node bin/agy-delegate.mjs skill uninstall   # quita la unión y esa línea exacta; no toca nada ajeno
```
**Instrucción persistente.** La línea `@<ruta del paquete>/skill/claude-md-agy.md` en `~/.claude/CLAUDE.md` añade
un punto de control: antes de la primera edición, o de una investigación amplia, Claude invoca la skill y decide
si delega. Se probó con sesiones nuevas de `claude -p`:
- solo con la skill y una instrucción genérica, Claude se puso a editar directamente;
- con el punto de control explícito, invocó la skill antes de editar.
Tras instalar, abre una sesión nueva de Claude Code. La skill trata a Gemini como un colaborador competente.
- **Cuándo delega:** Claude decide sin umbrales rígidos. Delega investigaciones, implementaciones, refactors,
  depuración y pruebas cuando entregarlas le ahorre esfuerzo sustancial. Nada trivial ni dependiente de decisiones
  tuyas.
- **Mientras Gemini trabaja:** Claude lo anuncia en una línea y no edita ese repo.
- **Después:** revisa el diff en proporción al riesgo, ejecuta las pruebas, usa como mucho uno o dos `continue` y
  registra `outcome`.
- **Desactivar:** para una sesión, basta con decir «no delegues»; del todo, `skill uninstall`.

## Modelos y cuota

Cuota: `agy -p "/usage" --output-format json` (0 tokens, sin conversación): `remaining_fraction` y `reset_time`
por grupo. Grupos de tu cuenta Pro:

| Grupo | Modelos | Ventanas | Política |
|---|---|---|---|
| Gemini Models | Neon, Hydrogen, Orchestrator (Neon), 3.8 Flash | semanal + 5 h | por defecto |
| Gemini 4 Argon | Argon | semanal | solo `--tier argon`/`--model`, o `--allow-fallback` si el principal está bajo umbral; aviso si se gasta más rápido que el ritmo semanal |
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
crear nada. Si `/usage` falla o no informa del grupo del modelo elegido, también se bloquea (exit 9;
`quota.check=false` lo omite a sabiendas). Nunca se cambia de grupo en silencio. Después se vuelve a consultar y el ledger guarda el **consumo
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
node bin/agy-delegate.mjs doctor                      # agy, modelos, permisos efectivos y cuota (0 tokens)
node bin/agy-delegate.mjs quota
node bin/agy-delegate.mjs start --repo D:\proyecto --session auth-bug --kind bug-hunt --task "…"
node bin/agy-delegate.mjs start --repo D:\proyecto --session retoma --conversation <ID-de-agy> --task "…"
node bin/agy-delegate.mjs continue --session auth-bug --task "Profundiza en F2"
node bin/agy-delegate.mjs start --repo D:\proyecto --session fix --mode write --kind impl --task "…"
node bin/agy-delegate.mjs show <RUN_ID> --section patch      # diff del turno (ya está aplicado en el repo)
node bin/agy-delegate.mjs verify --session fix --cmd "npm test"   # opcional: si falla, vuelve a Gemini en continue
node bin/agy-delegate.mjs revert <RUN_ID>                    # deshacer el turno si nadie tocó esos archivos después
node bin/agy-delegate.mjs show <RUN_ID> --section findings   # summary|findings|changes|commands|uncertainties|next|patch|prompt|raw
node bin/agy-delegate.mjs outcome <RUN_ID> --result accepted --note "…" [--close]  # --close limpia sesión y .db creado por el puente
node bin/agy-delegate.mjs sessions [--repo D:\proyecto]      # lista sesiones con tamaño .db y última actividad
node bin/agy-delegate.mjs stats
node bin/agy-delegate.mjs prune [--keep 20] [--dry-run]      # limpia runs antiguos y copias huérfanas (conserva ledger.jsonl)
node bin/agy-delegate.mjs drop --session fix [--delete-conv] # --delete-conv borra .db solo si lo creó el puente
node bin/agy-delegate.mjs start --repo D:\proyecto --isolation copy --session paralelo --task "…"   # copia desechable
```
Modo copia: el parche se aplica con el `applyHint` de `show --section changes`. Con `--link node_modules`, la
unión es escribible y apunta al original, así que queda fuera de la protección de la copia (el resumen lo avisa).

Códigos de salida: 0 ok · 2 uso · 3 agy (incl. `permission_denied`) · 4 timeout · 5 cancelado · 6 sesión o repo ocupados ·
7 salida inválida · 8 integridad · 9 cuota. Turnos: tope de seguridad 12; 2 turnos seguidos fallidos o sin
respaldo bloquean el siguiente (`rework_loop`); `--force-turn` lo salta.

## Riesgos y límites abiertos
- Auto puede leer fuera del workspace (salvo las rutas denegadas), p. ej. otros proyectos; el puente **señala**
  toda ruta externa usada. El sandbox de comandos bloquea `AppData\Roaming` y `.git-credentials`.
- Lo que el revisor de Auto retiene termina el turno (`permission_denied`); se ve en el resumen con el stderr.
- Una conversación pertenece a una sola sesión del puente (adoptarla desde otra da `conversation_in_use`). El
  puente no puede detectar si la tienes abierta a la vez en tu Antigravity: no lo hagas en paralelo.
- **Modo directo:**
  - Si Claude o tú editáis el repo *mientras* Gemini trabaja, esos cambios aparecen en el diff del turno. La
    coordinación depende de la regla de la skill; el puente solo serializa los turnos de agy.
  - No se registran los cambios en archivos ignorados por git (`.env`, `dist`…) ni dentro de submódulos.
  - `revert` restaura contenido de git: no recupera archivos ignorados que Gemini hubiera borrado.
  - Archivos grandes no ignorados se vuelven a hashear al cambiar: coste proporcional a lo modificado.
- La ocultación de credenciales cubre nombres y formatos habituales, no cualquier secreto posible. `agy.log`
  (log interno de agy) no se reescribe: contiene tu correo y no debe compartirse.
- Modo copia: no incluye historial git ni archivos ignorados; copiar repos grandes cuesta segundos.

## Pendiente
1. Validado en la 3.ª ejecución (modo copia): Auto edita en headless sin denegaciones. Falta la primera
   implementación real en **modo directo**; se hará con el primer uso cotidiano (revisión del diff y `outcome`).
2. Sandbox desactivado: ver la limitación en «Rendimiento y sandbox». Antes de usar `enabled: false` hay que hacer
   una ejecución real para saber si Auto lo reactiva.
3. Con ~20-30 ejecuciones registradas, ajustar `config/models.json` por kind con `stats`.
