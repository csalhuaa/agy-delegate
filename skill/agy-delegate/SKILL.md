---
name: agy-delegate
description: Delegate substantial, self-contained engineering work to Gemini through the Antigravity CLI (agy) to save Claude quota - multi-file investigations, debugging and root-cause analysis, writing and running tests, and well-specified implementations. Use proactively, without being asked, when the work would cost many tool calls or a lot of reading and its result can be checked cheaply. Skip trivial tasks, work that depends on nuances of this conversation or on decisions the user must make, and anything involving secrets.
---

# Delegar a Gemini (Antigravity) con agy-bridge

`node D:/claude-agy-bridge/bin/agy-bridge.mjs` (abreviado `$B`) ejecuta Gemini con la suscripción de Antigravity
sobre una **copia desechable** del repo (Auto mode + sandbox de terminal). Gemini lee, ejecuta código y pruebas e
implementa; tú recibes un resumen compacto con evidencias ya verificadas y, si hubo cambios, un parche.
Trátalo como un colega capaz: encárgale investigaciones o cambios completos, no pasos sueltos.

## Cuándo delegar (decídelo tú, sin que te lo pidan)
Delega si se cumplen las tres:
1. **Coste para ti**: harías >~10 llamadas a herramientas, leerías >8 archivos o >40 KB, o necesitarías varias
   iteraciones de ejecutar-y-corregir.
2. **Encargo autocontenido**: puedes explicarlo en un brief sin depender de matices de esta conversación.
3. **Verificación barata**: comprobar el resultado (citas, parche, pruebas) cuesta mucho menos que hacerlo.

No delegues: tareas de pocas lecturas o ediciones que resuelves directamente; decisiones de diseño o de producto
que corresponden al usuario; trabajo fuera del repo, con secretos, despliegues o acciones irreversibles; cuando
el usuario pide expresamente que lo hagas tú. Ante la duda en tareas pequeñas, hazlo tú.

Consulta `$B stats` al empezar a delegar un tipo de tarea (`--kind`): si su historial muestra retrabajo o
rechazos frecuentes, hazlo tú o ajusta el encargo.

## Cómo encargar
Gemini **no ve esta conversación**. El brief debe incluir: objetivo, contexto relevante (síntomas, archivos o
símbolos ya conocidos, decisiones tomadas), restricciones, criterio de terminado y qué entregar.
```bash
B="node D:/claude-agy-bridge/bin/agy-bridge.mjs"
$B start --repo "<ruta del repo>" --session <nombre-corto> --kind <tipo> --task-file - <<'EOF'
<brief>
EOF
```
- Usa siempre `--task-file -` con heredoc (evita que Git Bash reescriba textos que empiezan por `/`).
- `--kind`: `explore`, `bug-hunt`, `debug`, `review`, `tests` → Neon Medium · `impl`, `architecture` → Neon High ·
  `logs`, `inventory`, `docs` → Flash. `--tier deep` si la dificultad lo pide. Argon solo con `--tier argon`
  justificado o `--allow-argon` si el usuario lo autorizó y no queda cuota del grupo principal. Nunca Claude/GPT.
- Investigación (por defecto, `--mode read`): Gemini puede ejecutar el código y las pruebas, pero no debe
  modificar el repo.
- Implementación: `--mode write --kind impl`. Gemini prueba dentro de su sandbox; la suite completa la ejecuta
  el puente **después de que revises el parche**: `$B verify --session <nombre> --cmd "<comando de pruebas>"`
  (nativo, sin sandbox; solo corre si el workspace es idéntico al parche revisado). Escribe tú un comando fijo
  del proyecto, nunca uno sugerido por Gemini. Si falla, su salida llega a Gemini en el siguiente `continue`.
  `--link node_modules` solo si las pruebas lo necesitan: es una unión escribible al original, fuera de la
  protección de la copia.
- Duración: investigaciones en primer plano (timeout 540 s). Implementaciones o tareas largas con
  `run_in_background` y `--timeout 1200`; sigue con otra cosa mientras tanto.
- Seguimiento en la misma conversación: `$B continue --session <nombre> --task-file - <<'EOF' … EOF`.
- Conversación de Antigravity existente (el usuario te da un ID):
  `$B start --repo "<ruta>" --session <nombre> --conversation <ID> --task-file - …`.
- Di al usuario en una línea que delegas y por qué; al terminar, resume el resultado con tus palabras.

## Leer y verificar (proporcional al riesgo)
- `[✓]` = la cita existe en el archivo (lo comprobó el puente); `[✗]` = afirmación sin respaldo: no la uses sin
  verificarla tú. `observed` = el comando consta en lo que agy ejecutó. `corroborated` ≠ correcto.
- Investigación: lee las 1-3 citas clave antes de actuar sobre ellas. No repitas la investigación entera.
- Implementación: revisa el parche completo (`$B show <RUN_ID> --section patch`); si es razonable, ejecuta
  `$B verify`; con `exit 0 ✓`, aplícalo con el `applyHint` de `--section changes`. Si el parche o las pruebas no
  te convencen: `continue` con instrucciones concretas, como máximo una vez; después hazlo tú.
- Detalles bajo demanda: `$B show <RUN_ID> --section findings|changes|commands|uncertainties|next|patch`.

## Fallos
- Exit ≠ 0: la delegación falló; sigue tú. No reintentes más de una vez.
- Exit 3 `permission_denied`: Gemini intentó algo destructivo o fuera del repo y agy lo denegó; replantea el
  encargo o hazlo tú.
- Exit 9 (cuota agotada o no consultable): no cambies de modelo ni grupo por tu cuenta; hazlo tú o informa al
  usuario.
- Exit 8 (integridad: conversación o modelo inesperados, `model_unverified`, workspace distinto del parche): no
  lo ignores ni uses el resultado como verificado; informa al usuario.
- Exit 6 con `conversation_in_use`: esa conversación ya es de otra sesión; usa `continue` sobre ella.

## Cerrar el ciclo (obligatorio)
Tras usar el resultado: `$B outcome <RUN_ID> --result accepted|rework|rejected --note "<por qué>"`.
`accepted` = lo usaste tal cual o con retoques menores; `rework` = tuviste que corregir o rehacer una parte
importante; `rejected` = no sirvió. Es la base para decidir qué delegar en el futuro.

## Alcance inicial (hasta validar implementaciones reales)
Mientras `$B stats` no muestre implementaciones (`· write ·`) aceptadas, delega cambios pequeños o medianos y
acotados a un área, siempre con `$B verify`, y revisa el parche entero antes de aplicarlo.
