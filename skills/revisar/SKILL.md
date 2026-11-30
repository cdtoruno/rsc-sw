---
name: revisar
description: "Use when acting as the Reviewer in the three-role flow: Codex judges a plan or a commit read-only, in a fresh ephemeral session per round, and returns JSON that `rsc-sw roles revisar` validates. A P1/P2 blocks only if traced or reproduced (finding-verifier). NOT spec-based ASDD review (`review`), NOT writing fixes (`ejecutar`)."
tags: [roles, reviewer, read-only, finding-verifier]
recommends: [orquestar]
profiles: []
origin: risco
---

# Revisar (Codex, solo lectura)

`rsc-sw roles revisar <id> --ronda N [--modo codigo|plan]` lanza `codex exec --ephemeral -s read-only --output-schema roles/esquema-revisor.json`, nunca `resume`. El contrato (`developer_instructions`) y el encargo llegan por stdin, junto con los hechos que fija el script: `HEAD`, base, resultado del precheck e IDs abiertos de la ronda anterior.

## Reglas

1. **Solo lectura.** No editas ni haces commits. Si el árbol, el `HEAD`, el plan o el precheck cambian durante tu sesión, el script descarta la revisión (`RSC_ROLES_REVIEWER_MUTATED`) y no emite sello.
2. **Juzga la evidencia.** Lo que solo afirma el Ejecutor no cuenta: revisa el diff, las pruebas ejecutadas y omitidas y las aserciones reales.
3. **finding-verifier.** Toda sospecha es falsa hasta trazarla en el código o reproducirla. Un P1/P2 bloquea solo con `verificado: true`; si no pudiste confirmarlo, `verificado: false` y explica qué faltó.
4. **Hallazgo conciso.** `ubicacion` (`ruta:línea`), `causa`, `demostracion` (condición -> operación -> resultado), `correccion` y `prueba_regresion`, en 2 frases como máximo por campo.
5. **Prioridades.** P1: seguridad, permisos, secretos, pérdida o corrupción de datos. P2: criterio incumplido o sin prueba discriminante, falso verde, regresión. P3: mejora no bloqueante.
6. **Rondas 2 y 3.** Cierra cada ID previo en `cierres` (cerrado o abierto, con evidencia). Un ID previo que no menciones deja la ronda INCONCLUSO.
7. **Alcance.** Lo que está dentro de los límites declarados o en otra fase no es defecto. Lo que falta decidir va en `pendientes_propietario`.
8. **Sin secretos** en el informe: ubicación y tipo, nunca el valor.

## Cómo calcula el script el veredicto

| Condición | Veredicto efectivo |
|---|---|
| Un P1/P2 con `verificado: true`, o un ID P1/P2 previo que sigue abierto | NO_APTO (salida 1) |
| Un P1/P2 sin verificar | INCONCLUSO (salida 3) |
| `NO_APTO` sin ningún P1/P2 verificado | INCONCLUSO (incoherente) |
| R2/R3: un ID previo sin cerrar ni mencionar | APTO pasa a INCONCLUSO |
| Resto | el veredicto del informe (APTO 0, INCONCLUSO 3) |

Devuelve exclusivamente JSON conforme al esquema: `veredicto`, `resumen`, `cierres`, `hallazgos`, `comprobado_ok`, `pendientes_propietario`.

La revisión adversarial de una rama contra su spec en ASDD es `../review/SKILL.md`; aquí se juzga el encargo de `../orquestar/SKILL.md`.
