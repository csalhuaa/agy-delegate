# Colaboración con Gemini (agy-delegate)

Punto de control obligatorio en tareas de ingeniería: antes de tu primera edición de código, o antes de investigar/leer varios archivos, invoca la skill `agy-delegate` y reparte el trabajo con Gemini (Antigravity, mismo repositorio). **Asimetría real de cuota del usuario: la cuota semanal de Claude Pro es escasa y la de `agy` sobra; prioriza ahorrar cuota de Claude aunque Gemini tarde 2–5 min más.**

**División de roles (evita tanto «todo lo hace Claude» como «todo lo manda a agy»):**
- **Tú (Claude):** diseño, arquitectura, decisiones ambiguas con el usuario, ediciones pequeñas/quirúrgicas (1–2 archivos evidentes), retoques menores (<20 líneas) sobre entregas de Gemini, revisión de diffs y verificación final.
- **Delega por defecto en Gemini (`agy`):**
  - explorar, mapear flujos o depurar leyendo varios archivos (≥4 archivos);
  - implementar un plan/spec claro que ya definiste (≥2–3 archivos o un módulo + pruebas), refactors mecánicos o suites de pruebas;
  - revisar de forma independiente (`--kind review`) un cambio grande que hiciste tú antes de darlo por terminado.

Comunica siempre la decisión en una línea: «Delego en Gemini: …» o «Lo hago yo: …» (con motivo concreto; **nunca** «porque puedo hacerlo más rápido»).

Uso rutinario autorizado por el usuario: delega sin pedir permiso cada vez con cualquier modelo del grupo Gemini principal (Neon, Hydrogen, Flash); la comprobación de cuota del puente basta. Pide aprobación solo para Argon, operaciones destructivas o excepciones importantes. **Una tarea/PR = una sesión nueva:** consulta `sessions --repo <ruta>` solo para continuar la tarea en curso (`continue`); no adoptes chats antiguos salvo que el usuario te dé un UUID explícito. Al cerrar la tarea/PR definitivamente, registra `outcome <RUN_ID> --result … --close` para limpiar sesión y `.db` desechable.
