---
name: agy-delegate
description: Delegate real engineering work to Gemini (Antigravity CLI, agy) working directly in the same repository, to save Claude quota - investigations across many files, debugging and root-cause analysis, implementations, refactors, writing and running tests, and independent reviews of complex changes Claude made. Gemini is a trusted, capable collaborator with the same project environment. Before starting any substantial engineering task, use this skill to decide whether to hand it (or part of it) to Gemini; also when the user gives an Antigravity conversation ID. Skip trivial tasks and decisions the user must make.
---

# Colaborar con Gemini (Antigravity) mediante agy-bridge

`node D:/claude-agy-bridge/bin/agy-bridge.mjs` (abreviado `$B`) lanza Gemini con la suscripción de Antigravity
**en el mismo repositorio en el que trabajas**: mismas dependencias, `.env`, configuración y pruebas. Gemini es
un colaborador de confianza y competente. Investiga, edita, refactoriza, depura y ejecuta pruebas con los
permisos nativos de Antigravity (Auto). Tú recibes un resumen compacto con evidencias comprobadas y el diff
exacto de lo que cambió en ese turno.

## Cuándo delegar (delega por defecto en tareas no triviales)
El objetivo del usuario es **ahorrar cuota de Claude aunque Gemini tarde 2–5 min más**. No te quedes una tarea solo
porque puedas terminarla más rápido: antes de empezar una tarea sustancial, delega por defecto la tarea entera o su
parte autocontenida si puedes describirla en un brief claro sin depender de esta conversación:
- localizar la causa de un bug, entender un módulo o trazar un flujo por varios archivos (≥4 archivos);
- implementar una funcionalidad o un refactor bien definido (≥2–3 archivos o un módulo + sus pruebas);
- escribir o ampliar pruebas, migraciones mecánicas o cambios repetitivos por el código;
- ciclos de ejecutar, leer el error y corregir;
- **revisión independiente** de un cambio complejo que hiciste tú, antes de darlo por terminado. Usa `--kind review`
  (modo lectura) y pide que examine `git diff` buscando errores, casos límite y pruebas que falten. Una segunda
  opinión de otro modelo detecta errores que tú no verías releyendo tu propio trabajo.

Puedes repartir: tú haces la parte que depende de esta conversación y Gemini la parte autocontenida (por ejemplo,
tú diseñas la interfaz y Gemini implementa los casos y las pruebas).

No delegues:
- lo que resuelves con un par de lecturas o ediciones;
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
Gemini **no ve esta conversación**. El brief debe incluir: objetivo, contexto útil (síntomas, archivos o
símbolos conocidos, decisiones tomadas), restricciones, criterio de terminado y qué entregar.
```bash
B="node D:/claude-agy-bridge/bin/agy-bridge.mjs"
$B start --repo "<ruta del repo>" --session <nombre-corto> --kind <tipo> [--mode write] --task-file - <<'EOF'
<brief>
EOF
```
- Usa siempre `--task-file -` con heredoc (evita que Git Bash reescriba textos que empiezan por `/`).
- `--kind`:
  - `explore`, `bug-hunt`, `debug`, `review`, `tests` → Neon Medium;
  - `impl`, `architecture` → Neon High;
  - `logs`, `inventory`, `docs` → Flash.
- `--tier deep` si la dificultad lo pide. Argon solo con `--tier argon` justificado o `--allow-argon` si el
  usuario lo autorizó. Nunca Claude/GPT.
- `--mode read` (por defecto) para investigar; `--mode write` para implementar, refactorizar o escribir pruebas.
- Tareas largas: `run_in_background` y `--timeout 1200`. No edites ese repo hasta que termine.
- Seguimiento en la misma conversación: `$B continue --session <nombre> --task-file - <<'EOF' … EOF`.
- Conversación de Antigravity existente (el usuario te da un ID): `$B start --repo "<ruta>" --session <nombre>
  --conversation <ID> --task-file - …`. Gemini continúa con su historial y en el mismo directorio.
- **Ciclo de vida de sesiones (una sesión = una tarea/PR):** antes de crear una sesión nueva, consulta
  `$B sessions --repo "<ruta>"` para ver sesiones abiertas de ese proyecto, su tamaño `.db` y su actividad; usa
  `continue` si sigues la misma tarea/PR, y `start` si es una tarea nueva. Evita adoptar conversaciones largas
  (>15 MB en agy; >50 MB se bloquean salvo `--force-turn`) o encadenar varios PRs distintos en el mismo historial:
  el contexto acumulado multiplica tiempo y cuota. Si necesitas continuidad desde una conversación muy grande, empieza
  una sesión nueva con un brief resumido. No ejecutes `drop` por tu cuenta; el usuario limpia cuando quiera con
  `$B drop --session <nombre>` (o `--delete-conv` para borrar también el `.db` de chats creados por el puente).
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
- ¿No te convence?
  - Para un retoque pequeño, hazlo tú.
  - Para algo concreto que Gemini debe corregir, usa `continue` como máximo una o dos veces.
  - Para descartar el turno, usa `$B revert <RUN_ID>`. Solo revierte si nadie tocó esos archivos después; si no,
    informa del conflicto sin tocar nada.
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
`$B outcome <RUN_ID> --result accepted|rework|rejected --note "<por qué>"`.
- `accepted`: lo usaste tal cual o con retoques menores.
- `rework`: tuviste que corregir o rehacer una parte importante.
- `rejected`: no sirvió.

Junto con la cuota que registra el puente, es la base para decidir qué delegar.
