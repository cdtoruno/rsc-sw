---
name: orquestar
description: "Use when coordinating a software task across three roles: Gemini (agy) orchestrates, Claude executes, Codex reviews read-only. Drives `rsc-sw roles nueva|plan|ejecutar|precheck|revisar|estado|verificar-sello` and obeys its hard gates. NOT writing the code (that is `ejecutar`), NOT judging it (that is `revisar`)."
tags: [roles, orchestration, review, gates]
recommends: [ejecutar, revisar]
profiles: []
origin: risco
---

# Orquestar (Gemini · Claude · Codex)

Esta skill guía al **Orquestador** en un flujo de tres roles independientes:

- **Orquestador (`agy` · Gemini):** fija la frontera, redacta encargos, verifica evidencia y decide compuertas. **No escribe código de producto.**
- **Ejecutor (`claude -p` · `claude-opus-5-5`, `high`):** único escritor del repositorio. Ver `../ejecutar/SKILL.md`.
- **Revisor (`codex exec` · `gpt-6.2-astra`, `high`, `read-only`):** auditor independiente, sesión efímera por ronda. Ver `../revisar/SKILL.md`.

Las reglas duras las aplica `rsc-sw roles`, no tu memoria: 3 rondas como máximo, freno de convergencia, plan aprobado con SHA-256 en riesgo alto, un solo escritor, precheck sin modelo, revisor de solo lectura y veredicto calculado por el script. **Nunca sustituyas un comando por un paso manual equivalente**: si el script devuelve 2, lees el código `RSC_ROLES_*`, corriges la causa y repites.

Todo vive en `.rsc/roles/tareas/<id>/`. Cita siempre las rutas con espacios.

## Paso 0 · Antes de empezar

1. Confirma que el repositorio está en la rama asignada, con el árbol limpio y sin otro escritor activo (`rsc-sw roles estado <id>` si la tarea ya existe).
2. Si falta una decisión del propietario (regla de negocio, autorización, alcance), pregúntala antes de lanzar al Ejecutor.

## Paso 1 · Abrir la tarea

```bash
rsc-sw roles nueva <id> --objetivo "..." [--riesgo normal|alto] [--base <ref>] [--rutas a,b]
```

- Sin `--riesgo`, el script lo calcula con `rsc-sw risk` sobre `--rutas` (o el diff desde la base). Si falla, elige `alto`.
- Completa `plan.md`: objetivo, alcance (incluye / excluye), criterios de aceptación numerados y comprobables con un comando real, límites declarados y autorizaciones del propietario.

## Paso 2 · Plan (obligatorio en riesgo alto)

1. Redacta `encargo-plan-rN.md`.
2. `rsc-sw roles plan <id> --ronda N` → el Ejecutor planifica en solo lectura y queda `plan-rN.md` con su SHA-256. Si el árbol cambió: `RSC_ROLES_PLAN_MUTATED`.
3. Opcional: `encargo-revisor-rN.md` con lo que el Revisor debe contrastar.
4. `rsc-sw roles revisar <id> --modo plan --ronda N` → solo un APTO aprueba el plan. Un plan nuevo anula la aprobación anterior.

## Paso 3 · Implementación

1. Redacta `encargo-rN.md`: objetivo, criterios, límites, rama, base, ronda `N/3`, riesgo y autorizaciones. En rondas 2 y 3, los hallazgos abiertos por ID (causa, ubicación y criterio de cierre, sin dictar el mecanismo) y los IDs ya cerrados.
2. `rsc-sw roles ejecutar <id> --ronda N`. En riesgo alto el script antepone la ruta y el SHA-256 del plan aprobado. Guarda `entrega-rN.md` y `ejecucion-rN.json`.
3. Lee la entrega, pero separa lo que **afirma** el Ejecutor de lo que tú compruebas.

## Paso 4 · Precheck sin modelo

```bash
rsc-sw roles precheck <id> --ronda N [--test-cmd "<comando de pruebas>"]
```

- Salida 1: hay bloqueantes (árbol sucio, rama distinta, `diff --check`, diff vacío, sintaxis, secretos, pruebas fallidas o vacías, skips añadidos). Devuelve al Ejecutor sin gastar cuota del Revisor.
- `--skip-tests` solo si el proyecto no tiene pruebas automatizables; queda como aviso en `precheck-rN.json`.

## Paso 5 · Revisión independiente

1. Redacta `encargo-revisor-rN.md`: criterios, límites y evidencia **verificada por ti**, separada de la afirmada por el Ejecutor.
2. `rsc-sw roles revisar <id> --ronda N` → 0 APTO, 1 NO_APTO, 3 INCONCLUSO, 2 error. El script valida el JSON con el esquema, recalcula el veredicto (un P1/P2 verificado bloquea; uno sin verificar deja INCONCLUSO) y emite `sello-rN.json`.

## Paso 6 · Decisión

- **APTO:** `rsc-sw roles verificar-sello <id>` debe devolver 0 antes de informar al propietario. APTO no autoriza `push`, PR, merge ni publicación: cada uno necesita autorización explícita.
- **INCONCLUSO:** no avances; identifica qué no se pudo verificar y consulta al propietario.
- **NO_APTO:** abre la ronda siguiente con los hallazgos abiertos. Si el script responde `RSC_ROLES_CONVERGENCE_BRAKE` o `RSC_ROLES_MAX_ROUNDS`, para y devuelve el caso al propietario con opciones; `--forzar-convergencia` solo con su autorización.

## Formato de reporte al propietario

```markdown
Tarea <id> · ronda N/3 · riesgo · HEAD <sha>
Veredicto efectivo: APTO | NO_APTO | INCONCLUSO (verificar-sello: <código>)
Comprobado por mí: <comandos y salidas>
Afirmado por el Ejecutor sin verificar: <...>
Hallazgos abiertos: <IDs con prioridad>
Decisiones pendientes del propietario: <...>
```
