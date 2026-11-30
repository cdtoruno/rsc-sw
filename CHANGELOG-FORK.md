# Cambios del fork `rsc-sw`

Historial propio del fork `@cdtoruno/rsc-sw`. El historial de upstream no se toca: este archivo solo
recoge lo que el fork añade o cambia sobre él.

## v1 inicial

**Base upstream:** `ericrisco/rsc-harness` v4.2.1, commit `0ecba21e5f91ef622a50507af30384f49473a2a6`.
La versión de `package.json` (`4.2.1`), el autor y la licencia MIT de upstream se conservan.

### F1 — Núcleo del fork y correcciones

- Identidad propia: paquete `@cdtoruno/rsc-sw`, privado (no se publica en npm), binarios `rsc-sw` y
  `rsc-sw-install`, repositorio `github.com/cdtoruno/rsc-sw`; se instala desde un clon con
  `npm install && npm link`.
- Sin autoactualización ni canal de vuelta al paquete npm de upstream: actualizar es `git pull` en el
  clon y `rsc-sw sync` en cada proyecto.
- Antigravity (`agy`): skills en `.agents/skills/` y bloque siempre activo en `GEMINI.md`.
- `gitPermissions` apagado por defecto.
- `Co-Authored-By` configurable (`--ai-attribution on|off`), conservado por defecto.
- `--emoji` y `--gitmoji` opcionales, apagados por defecto.
- Corregido: los puntos de entrada fallaban bajo rutas con espacios o enlaces simbólicos (se
  comparan por `realpath`), y el lector de pantalla de GNOME `orca` se confundía con el gestor de
  worktrees Orca (ahora se identifica leyendo el binario, sin ejecutarlo).

### F2 — Solo software y cuatro asistentes

- Solo cuatro asistentes: `claude`, `codex`, `antigravity` y `gemini`.
- `projectKind: software` como único tipo de proyecto.
- Catálogo recortado de 273 a 153 skills: se retiran los flujos de negocio sin sucesor; `rsc-sw add`
  avisa al pedir una skill retirada y `rsc-sw sync` la nombra una vez.

### F3 — Capa de tres roles

- `roles/`: contratos del Ejecutor y del Revisor y esquema JSON de la revisión.
- Tres skills nuevas, `orquestar`, `ejecutar` y `revisar` (catálogo: 156 skills).
- CLI `rsc-sw roles nueva|plan|ejecutar|precheck|revisar|estado|verificar-sello`: las compuertas
  (3 rondas, freno de convergencia, plan aprobado con SHA-256 en riesgo alto, un solo escritor,
  precheck determinista, veredicto calculado por el script y sello) se aplican como código.

### F4 — Onboarding y diagnóstico

- `rsc-sw onboard --roles gemini:orquesta,claude:ejecuta,codex:revisa` (por defecto `off`): instala
  las tres skills, guarda `roles` en `.rsc.json` y copia contratos y esquema a `.rsc/roles/`. Solo
  por proyecto en v1.
- `rsc-sw doctor` informa de la sección `roles`: CLIs `agy`, `claude` y `codex`, sesiones locales,
  contratos y skills.

### F5 — Validación de extremo a extremo

- Validación real en un repositorio desechable con una tarea de riesgo normal y otra de riesgo alto
  (R19: plan en solo lectura, aprobado y verificado por SHA-256 antes de ejecutar). Sin cambios de
  código en el fork.

### Fuera de v1

- Verificador y Coach: se añadirán como contratos y subcomandos nuevos sin cambiar los actuales.

## Traer arreglos de upstream

El remoto `upstream` apunta a `https://github.com/ericrisco/rsc-harness.git`. Para incorporar un
arreglo concreto en una rama propia:

```bash
git fetch upstream
git cherry-pick <sha>
```

Después, `npm test`, `npm run validate`, `npm run manifest:check` y `npm run drift:check`. Los
cambios del fork van en commits propios sobre la base, para que los conflictos queden acotados.
