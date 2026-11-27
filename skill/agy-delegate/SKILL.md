---
name: agy-delegate
description: Delegate real engineering work to Gemini (Antigravity CLI, agy) working directly in the same repository, to save Claude quota - investigations across many files, debugging and root-cause analysis, implementations, refactors, writing and running tests, and independent reviews of complex changes Claude made. Gemini is a trusted, capable collaborator with the same project environment. Before starting any substantial engineering task, use this skill to decide whether to hand it (or part of it) to Gemini; also when the user gives an Antigravity conversation ID. Skip trivial tasks and decisions the user must make.
---

# Colaborar con Gemini (Antigravity) mediante agy-delegate

`agy-delegate` (abreviado `$B`; en un checkout de desarrollo sin `npm link`: `node <ruta>/bin/agy-delegate.mjs`) lanza Gemini con la suscripción de Antigravity
**en el mismo repositorio en el que trabajas**: mismas dependencias, `.env`, configuración y pruebas. Gemini es
un colaborador de confianza y competente. Investiga, edita, refactoriza, depura y ejecuta pruebas con los
permisos nativos de Antigravity (Auto). Tú recibes un resumen compacto con evidencias comprobadas y el diff
exacto de lo que cambió en ese turno.

## Cuándo delegar (especialización por rol, no "todo o nada")
La cuota semanal de Claude Pro es el recurso escaso y la de `agy` (Google AI Pro) sobra: **prioriza ahorrar cuota
de Claude aunque Gemini tarde 2–5 min más**. No te quedes una tarea solo porque puedas terminarla más rápido.

Reparte por fortaleza real:
- **Tú (Claude):** diseño y arquitectura, aclarar requisitos con el usuario, ediciones pequeñas o muy acopladas a
  esta conversación (1–2 archivos evidentes), revisión de diffs y retoques menores (<20 líneas) sobre entregas de
  Gemini.
- **Delega por defecto en Gemini (`agy`):**
  - localizar la causa de un bug, entender un módulo o trazar un flujo por varios archivos (≥4 archivos);
  - implementar un plan o spec clara que tú ya definiste (≥2–3 archivos o módulo + sus pruebas);
  - escribir o ampliar pruebas, migraciones mecánicas o refactors repetitivos;
  - ciclos de ejecutar, leer el error y corregir;
  - **revisión independiente** de un cambio complejo que hiciste tú, antes de darlo por terminado (`--kind review`,
    modo lectura, examinando `git diff` buscando errores reales, casos límite y pruebas faltantes; segunda opinión
    cruzada que detecta puntos ciegos).

Puedes repartir: tú diseñas la interfaz o el plan en 15–20 líneas y Gemini implementa los módulos y las pruebas.

No delegues:
- lo que resuelves con 1–2 lecturas o ediciones evidentes;
- decisiones de diseño o de producto que corresponden al usuario;
- despliegues o acciones irreversibles;
- cuando el usuario pide que lo hagas tú.

Consulta `$B stats` de vez en cuando. Agrupa por tipo de tarea, modo y modelo confirmado, con el veredicto, el
resultado (aceptado/retrabajo/rechazado), la duración y la cuota medianas. Si un tipo acumula retrabajo o
consume mucha cuota para lo que aporta, encárgalo de otra forma, cambia de tier o hazlo tú.

## Coordinación: trabajo secuencial
- Mientras Gemini trabaja en un repo, **no edites archivos de ese repo**. El puente impide dos turnos de agy a la
  vez en el mismo repo, pero no puede impedir tus ediciones; si las haces, se mezclarían con el diff del turno.
- Puedes leer, pensar o trabajar en otro repo mientras tanto.
- Tus cambios entre turnos no se atribuyen a Gemini, y en el siguiente `continue` Gemini recibe la lista de
  archivos que tocaste.

## Cómo encargar
Gemini **no ve esta conversación**. Un buen brief evita vueltas y retrabajo; estructúralo siempre en 4 puntos breves:
1. **Objetivo:** qué problema resolver o qué implementar/revisar.
2. **Alcance:** archivos, módulos o ramas exactas a mirar/tocar (si revisa otra rama con `git diff`/`git show`,
   recuérdale rellenar `ref` en las citas).
3. **Restricciones / invariantes:** decisiones ya tomadas, convenciones, qué NO tocar.
4. **Criterio de terminado:** pruebas a pasar o preguntas concretas a responder (en `review`, pide reportar solo
   defectos reales con `severity` honesta y `findings: []` si no hay bugs).
```bash
B="agy-delegate"
$B start --repo "<ruta del repo>" --session <nombre-corto> --kind <tipo> [--mode write] --task-file - <<'EOF'
<brief>
EOF
```
- Usa siempre `--task-file -` con heredoc (evita que Git Bash reescriba textos que empiezan por `/`).
- `--kind`:
  - `explore`, `bug-hunt`, `debug`, `review`, `tests` → Neon Medium;
  - `impl`, `architecture` → Neon High;
  - `logs`, `inventory`, `docs` → Flash.
- `--tier deep` si la dificultad lo pide. Argon solo con `--tier argon` justificado o `--allow-fallback` si el
  usuario lo autorizó. Nunca Claude/GPT.
- `--mode read` (por defecto) para investigar; `--mode write` para implementar, refactorizar o escribir pruebas.
- Tareas largas: `run_in_background` y `--timeout 1200`. No edites ese repo hasta que termine.
- Seguimiento en la misma conversación: `$B continue --session <nombre> --task-file - <<'EOF' … EOF`.
- Conversación de Antigravity existente (el usuario te da un ID): `$B start --repo "<ruta>" --session <nombre>
  --conversation <ID> --task-file - …`. Gemini continúa con su historial y en el mismo directorio.
- **Ciclo de vida de sesiones (una tarea/PR = una sesión nueva):** empieza limpio con `start` para cada tarea o
  PR independiente, y usa `continue` dentro de esa misma tarea/PR (consulta `$B sessions --repo "<ruta>"` para ver
  si ya existe una sesión abierta para ese PR). No adoptes chats antiguos por tu cuenta (solo si el usuario te da un
  UUID explícito; >15 MB avisa y >50 MB se bloquea salvo `--force-turn`). Al dar la tarea/PR por terminada, ciérrala
  con `outcome <RUN_ID> --result … --close` (borra la sesión del puente y el `.db` desechable creado por el puente,
  conservando `ledger.jsonl` y respetando siempre chats adoptados).
- Di al usuario en una línea que delegas y por qué; al terminar, resume el resultado con tus palabras.

## Revisar (proporcional al riesgo y al alcance)
- No repitas la investigación de Gemini. `[✓]` significa que la cita existe en el archivo; `[✗]` es una afirmación
  sin respaldo, así que compruébala antes de usarla.
- Estados de comandos y pruebas:
  - `observed`: el comando se ejecutó y su exit code coincide con lo declarado;
  - `exit_mismatch`: el exit code real contradice lo declarado;
  - `no_exit`: no se pudo confirmar el resultado.
- Investigación: lee las 1-3 citas en las que vas a apoyarte.
- Implementación: los cambios **ya están en el repo**. Revisa el diff del turno
  (`$B show <RUN_ID> --section patch`): entero si es pequeño o toca lógica delicada; en cambios grandes y
  mecánicos, por muestreo, centrándote en lo arriesgado.
- Después ejecuta tú las pruebas del proyecto. `$B verify --session <nombre> --cmd "<pruebas>"` hace lo mismo y,
  si fallan, envía la salida a Gemini en el siguiente `continue`. Solo se ejecuta sobre el código exacto que dejó
  el turno.
- ¿No te convence o hay errores?
  - Para un retoque pequeño o localizado (<15–20 líneas, causa clara en el diff), **corrígelo tú directamente** (es
    más barato que lanzar otro turno).
  - Para un fallo de enfoque, casos faltantes o pruebas rotas complejas, usa `verify` + `continue` **como máximo 1–2
    veces**. Si al 2.º no converge, usa `$B revert <RUN_ID>` o continúa tú.
  - `$B revert <RUN_ID>` solo revierte si nadie tocó esos archivos después; si no, informa del conflicto sin tocar nada.
- Si Gemini informa de bloqueos repetidos (herramientas, sandbox, pruebas), no insistas: sigue tú desde donde lo
  dejó.

## Fallos
- Exit ≠ 0: la delegación falló; sigue tú. No reintentes más de una vez.
- Exit 3 `permission_denied`: agy denegó algo destructivo o fuera del proyecto. Replantea o hazlo tú.
- Exit 6: el repo o la sesión están ocupados por otro turno; espera, o usa `continue` si es `conversation_in_use`.
- Exit 8 (integridad: conversación o modelo no confirmados, `model_unverified`, código distinto del verificado):
  no uses el resultado como válido; informa al usuario.
- Exit 9 (cuota agotada o no consultable): no cambies de modelo ni grupo por tu cuenta; hazlo tú o informa.

## Cerrar el ciclo (obligatorio)
`$B outcome <RUN_ID> --result accepted|rework|rejected --note "<por qué>" [--close]`.
- `accepted`: lo usaste tal cual o con retoques menores.
- `rework`: tuviste que corregir o rehacer una parte importante.
- `rejected`: no sirvió.
- Añade `--close` cuando la tarea/PR ya terminó y no harás más `continue`: limpia la sesión y su `.db` desechable
  (si lo creó el puente; los chats adoptados nunca se borran) dejando intactos `ledger.jsonl` y `runs/`.

Junto con la cuota que registra el puente, es la base para decidir qué delegar.
