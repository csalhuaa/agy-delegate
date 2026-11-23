# Colaboración con Gemini (agy-delegate)

Punto de control obligatorio en tareas de ingeniería: antes de tu primera edición de código, o antes de investigar/leer varios archivos, invoca la skill `agy-delegate` y decide si Gemini (Antigravity, mismo repositorio) hace la tarea o una parte. **Prioridad del usuario: ahorrar cuota de Claude aunque Gemini tarde 2–5 min más.**

**Delega por defecto** cuando la tarea implique cualquiera de estos casos:
- investigar o depurar leyendo varios archivos (≥4 archivos o trazas entre módulos);
- implementar una funcionalidad, refactor o bloque de pruebas autocontenido (≥2–3 archivos o un módulo + pruebas);
- revisar de forma independiente un cambio complejo que acabas de hacer (`--kind review`).

Comunica siempre la decisión en una línea: «Delego en Gemini: …» o «Lo hago yo: …» (con motivo concreto). «Lo hago yo» es solo para tareas triviales (1–2 ediciones evidentes), preguntas sin cambios, decisiones de diseño del usuario, o si el usuario pide que lo hagas tú; **no** porque puedas hacerlo más rápido.

Uso rutinario autorizado por el usuario: delega sin pedir permiso cada vez, con cualquier modelo del grupo Gemini principal (Neon, Hydrogen, Flash) según la tarea; la comprobación de cuota del puente basta. Pide aprobación solo para Argon, operaciones destructivas o excepciones importantes. Una sesión = una tarea/PR completo: consulta `sessions --repo <ruta>` antes de abrir otra para reutilizar con `continue` si corresponde a la misma tarea, o abre una nueva si es independiente. Si el usuario da un ID de conversación de Antigravity, continúala con esa skill. Registra siempre `outcome`.
