# Capa de roles: Gemini orquesta → Claude ejecuta → Codex revisa

Tres procesos independientes trabajan sobre un mismo repositorio, cada uno con un contrato fijo:

| Rol | Herramienta | Puede escribir | Contrato |
|---|---|---|---|
| Orquestador | `agy` (Gemini) | No escribe código de producto | skill `orquestar` |
| Ejecutor | `claude -p` (`claude-opus-5-5`, `high`) | Sí: es el único escritor | `roles/contratos/ejecutor.md` |
| Revisor | `codex exec` (`gpt-6.2-astra`, `high`) | No: `-s read-only`, sesión efímera por ronda | `roles/contratos/revisor.toml` |

Las reglas duras no dependen de que un modelo las recuerde: las hace cumplir `rsc-sw roles`. El Orquestador invoca el script; no lo sustituye.

## Flujo

```text
nueva → [riesgo alto: plan → revisar --modo plan (APTO)] → ejecutar → precheck → revisar → estado / verificar-sello
                                                              ↑__________ NO_APTO, ronda N+1 (máximo 3) ___|
```

| Comando | Qué hace | Salida |
|---|---|---|
| `rsc-sw roles nueva <id> [--objetivo "..."] [--riesgo normal\|alto] [--base <ref>] [--rutas a,b]` | Crea `.rsc/roles/tareas/<id>/` con `plan.md` y `estado.json`. Sin `--riesgo`, lo calcula `rsc-sw risk` (nivel 2 → `alto`; si falla, `alto`). | 0; 2 si ya existe o el id no es válido |
| `rsc-sw roles plan <id> [--ronda N]` | El Ejecutor planifica en solo lectura (`--tools "Read,Grep,Glob"`). Guarda `plan-rN.md` y su SHA-256. | 0; 2 si el árbol cambió (`RSC_ROLES_PLAN_MUTATED`) |
| `rsc-sw roles ejecutar <id> --ronda N [--forzar-convergencia]` | Lanza al Ejecutor con `encargo-rN.md` por stdin y guarda `entrega-rN.md` y `ejecucion-rN.json`. | 0; 2 si una compuerta lo impide |
| `rsc-sw roles precheck <id> [--ronda N] [--test-cmd "..."] [--skip-tests]` | Compuerta determinista, sin modelo. Escribe `precheck-rN.json`. | 0 listo; 1 bloqueantes; 2 error |
| `rsc-sw roles revisar <id> --ronda N [--modo codigo\|plan]` | Lanza al Revisor, valida su JSON con `ajv`, calcula el veredicto efectivo y emite el sello. | 0 APTO; 1 NO_APTO; 3 INCONCLUSO; 2 error |
| `rsc-sw roles estado <id> [--json]` | Ronda, riesgo, veredicto vigente, hallazgos abiertos, freno y `puede_publicar`. | 0 |
| `rsc-sw roles verificar-sello <id>` | Comprueba el último sello de código contra los archivos, `estado.json`, `HEAD` y el árbol. | 0 APTO íntegro y vigente; 1 NO_APTO o sin sello; 3 INCONCLUSO; 2 alterado o `HEAD` distinto |

Opciones comunes: `--modelo` y `--esfuerzo` en `plan`, `ejecutar` y `revisar`. Variables para pruebas o binarios alternativos: `RSC_ROLES_EXECUTOR_CMD` y `RSC_ROLES_REVIEWER_CMD` (argv en JSON, p. ej. `["/opt/bin/claude"]`). Solo sustituyen el binario: el script siempre añade sus propias banderas.

## Compuertas que aplica el script

- **3 rondas como máximo** (`RSC_ROLES_MAX_ROUNDS`). Una ronda revisada no se repite y no se pueden saltar rondas. Las rondas de plan y de código se cuentan por separado.
- **Freno de convergencia** (`RSC_ROLES_CONVERGENCE_BRAKE`) antes de la ronda N ≥ 2: un mismo ID P1/P2 abierto en las dos últimas revisiones, o, desde la revisión 2, al menos la mitad de los hallazgos nuevos en archivos que la última corrección tocó. `--forzar-convergencia` lo salta (decisión del propietario).
- **Riesgo alto (R19):** `ejecutar` exige un plan con sello APTO (`RSC_ROLES_PLAN_REQUIRED`) y que `plan-rK.md` siga teniendo el SHA-256 aprobado (`RSC_ROLES_PLAN_HASH_MISMATCH`). El encargo llega al Ejecutor con la ruta y el SHA-256 del plan.
- **Único escritor:** `.rsc/roles/.writer.lock` con PID, que toman `plan`, `ejecutar`, `precheck` y `revisar`. Cada una relee bajo el lock `estado.json`, la ronda (también la ronda por defecto), sus compuertas y el vínculo con el informe, y solo usa esa lectura. Un lock vivo devuelve `RSC_ROLES_WRITER_BUSY`. Solo un PID muerto confirmado (`ESRCH`) se recupera, bajo el mutex `.rsc/roles/.writer.lock.recover` y tras releer el lock; un lock que desaparece nunca se borra (lo tiene otro). Un lock ilegible o con propietario no verificable devuelve `RSC_ROLES_WRITER_BUSY` y se conserva. Un `.writer.lock.recover` que sea un enlace simbólico (también colgante) da `RSC_ROLES_PATH_ESCAPE`, sin seguirlo ni borrarlo. Recuperación manual, solo si no hay ningún proceso `rsc-sw roles` activo: borra `.rsc/roles/.writer.lock.recover` (recuperación interrumpida) o `.rsc/roles/.writer.lock` (lock ilegible).
- **Rama asignada:** `plan`, `ejecutar` y `revisar` la comprueban bajo el lock, antes de llamar al modelo (`RSC_ROLES_BRANCH`), y el sello la firma: `verificar-sello` falla en otra rama. Si Git no puede leer la rama, `HEAD` o el estado del árbol, la salida es 2 con `RSC_ROLES_GIT` y sin modelo (en `ejecutar`, un `HEAD` ilegible tras el Ejecutor tampoco registra la ronda) (también en `nueva`, que no crea la tarea, y en `verificar-sello`). La rama es el nombre exacto que devuelve Git: solo se retira su fin de línea (nunca espacios, CR ni `U+00A0`), y un nombre que no es UTF-8 válido da `RSC_ROLES_GIT`. Un HEAD separado solo cuenta si `git symbolic-ref` lo confirma y la tarea lo registró (`ramaEstado: "detached"` en `estado.json` y en el sello); una tarea anterior con `rama: null` sin esa confirmación no llama al modelo ni puede publicarse: créala de nuevo.
- **Contención:** la raíz es la ruta exacta que devuelve `git rev-parse --show-toplevel` desde el directorio real: solo se retira el fin de línea de Git (un espacio o un CR final son parte del nombre), y una raíz que no es UTF-8 válido da `RSC_ROLES_NOT_A_REPO` sin escribir nada. Las rutas de la tarea viven bajo `.rsc/roles/` sin enlaces simbólicos; un symlink (también colgante) en `.rsc/roles`, una tarea o un archivo de tarea da `RSC_ROLES_PATH_ESCAPE` con salida 2, sin escribir fuera ni leer el destino (encargos, `plan.md`, planes, prechecks, revisiones y sellos se comprueban antes de mirar si existen, leerlos o releerlos, y sin modelo). El plan aprobado es siempre `plan-r<ronda>.md` de su ronda revisada. Límite declarado: queda una ventana TOCTOU entre la comprobación y el uso.
- **Precheck sin modelo:** árbol limpio, rama asignada, `git diff --check`, diff no vacío, sintaxis (`.json`, `.js/.mjs/.cjs`, `.py`), secretos en el diff y commit por commit, commits raíz incluidos (nunca se imprime el valor), pruebas fallidas o vacías y skips añadidos en el diff. Los skips que ya existían son aviso. El formato del parche se fija (`a/` `b/`, sin `diff.noprefix` ni textconv). `--test-cmd` se guarda y se muestra solo como `custom` con un prefijo de su SHA-256, nunca el comando. Un fallo operativo de Git da `RSC_ROLES_GIT` con salida 2, no escribe informe y borra el `precheck-rN.json` anterior de la ronda abierta; lo mismo si el informe nuevo no se puede escribir. Antes de ejecutarse, cada intento deja la marca `precheck-rN.pendiente` y después queda pendiente en `estado.json`; solo se vincula a su informe al publicarlo, y la marca se retira cuando ya están publicados el informe y el `estado.json` final: `revisar` rechaza (`RSC_ROLES_PRECHECK_REQUIRED`, sin llamar al Revisor) mientras exista la marca, un intento pendiente o un informe que no sea el del último intento terminado, aunque no se hayan podido escribir `estado.json` ni borrar el informe anterior. Una marca enlazada da `RSC_ROLES_PATH_ESCAPE`. Una tarea con rama sin confirmar da `RSC_ROLES_BRANCH` con salida 2 antes de escanear o probar. Si el precheck no está listo para el `HEAD` actual, `revisar` no llama al Revisor.
- **Revisor de solo lectura:** `codex exec --ephemeral -s read-only` con `--output-schema roles/esquema-revisor.json`; nunca `resume`. Si el árbol, la rama, el `HEAD`, el plan o el precheck cambian durante la revisión: `RSC_ROLES_REVIEWER_MUTATED`, sin sello (en la fase de plan, `RSC_ROLES_PLAN_MUTATED`). Si no se pueden leer antes o después: `RSC_ROLES_GIT`, sin sello.
- **Veredicto calculado por el script (`finding-verifier`):** un P1/P2 con `verificado: true` o un ID previo que sigue abierto da NO_APTO; un P1/P2 sin verificar convierte APTO en INCONCLUSO; un NO_APTO sin P1/P2 verificado es INCONCLUSO; en R2/R3, un ID previo sin cerrar ni mencionar convierte APTO en INCONCLUSO.
- **Riesgo de `nueva`:** sin `--riesgo`, sale de la misma fuente que `rsc-sw risk`: la política versionada del tronco (`.rsc-risk.json` en `main`, nunca la del árbol ni la de la rama), con las rutas de `--rutas` resueltas desde el directorio actual, leído de Git como bytes (`git rev-parse --show-prefix`): si no es UTF-8 válido (o Git falla) sale `RSC_ROLES_GIT` con salida 2, sin crear la tarea ni leer ningún archivo. Si la raíz, ese directorio o la raíz de algún superproyecto (en un submódulo, leída como bytes) empieza o acaba en un carácter que `trim()` recorta, como un espacio o un CR, no es UTF-8 válido o no se puede leer, `rsc-sw risk` no la conserva: no se consulta y el riesgo es alto.
- **Rama exacta:** las tareas y los sellos nuevos guardan el nombre exacto de Git (`ramaExacta: true`). Los anteriores lo guardaban recortado; solo se aceptan si ningún otro nombre corto efectivo de rama local según Git (`git for-each-ref --format=%(refname:short)`, leído como bytes: `x`, o `heads/x` junto a una etiqueta `x`) se recorta a ese nombre (si no, `RSC_ROLES_BRANCH`; si no se pueden leer las ramas o alguna no es UTF-8, `RSC_ROLES_GIT`): sin modelo y sin publicar.
- **Sin APTO vigente no se publica:** `verificar-sello` devuelve 0 solo con un sello APTO íntegro para el `HEAD` actual, la rama sellada y el árbol limpio.

## Archivos de cada tarea (`.rsc/roles/tareas/<id>/`)

| Archivo | Quién lo escribe |
|---|---|
| `plan.md` | `nueva` (lo completa el Orquestador) |
| `encargo-plan-rN.md`, `encargo-rN.md`, `encargo-revisor-rN.md` | Orquestador |
| `plan-rN.md`, `entrega-rN.md`, `ejecucion-rN.json` | `plan` / `ejecutar` (salida del Ejecutor) |
| `precheck-rN.json`, `precheck-rN.pendiente` (mientras un intento no termina) | `precheck` |
| `revision-rN.json`, `sello-rN.json` | `revisar` (modo código) |
| `revision-plan-rN.json`, `sello-plan-rN.json` | `revisar --modo plan` |
| `estado.json` | todos los comandos; no se edita a mano |

`estado.json`, los prechecks y `ejecucion-rN.json` se publican enteros o no se publican: se escriben en un temporal exclusivo del mismo directorio y se renombran sobre el destino. Si la escritura o el renombrado fallan, la versión anterior de `estado.json` queda intacta y no queda ningún temporal propio; un temporal ajeno con el mismo nombre nunca se borra. La excepción es el informe del precheck: un precheck que falla intenta retirar el `precheck-rN.json` de la ronda abierta, y si no lo consigue `revisar` sigue bloqueado por la marca y el intento pendiente.

`.rsc/roles/` lleva un `.gitignore` con `*`: nunca ensucia el árbol del proyecto ni entra en un commit.

**Límite de la firma:** el sello y el precheck llevan un SHA-256 canónico. Detecta archivos editados o desajustados, pero quien tenga escritura en `.rsc/roles/` puede recalcularla: comprueba integridad, no autenticidad. La garantía de que el Revisor no escribe la da `-s read-only`; la comparación del árbol antes y después es la segunda barrera (no ve archivos ignorados por git ni el contenido de archivos sin rastrear que ya existían).

## Instalación (solo por proyecto, D6)

En v1 la capa de roles se instala por proyecto: no se toca `~/.gemini`, `~/.claude` ni `~/.codex`. Lo habitual es elegirla en el onboarding con `rsc-sw onboard … --roles gemini:orquesta,claude:ejecuta,codex:revisa` (por defecto `off`; cada rol `orquesta`, `ejecuta` y `revisa` una sola vez, con `gemini`, `antigravity`, `claude` o `codex`). Al aceptar el plan se instalan las skills `orquestar`, `ejecutar` y `revisar`, se guarda `roles` en `.rsc.json` y se copian los contratos y el esquema a `.rsc/roles/` (rutas gobernadas por el plan). También se pueden añadir solo las skills con `rsc-sw add orquestar ejecutar revisar`; el estado vive en `.rsc/roles/` del propio repositorio.

Las rutas gobernadas son cuatro archivos: `.rsc/roles/.gitignore`, `.rsc/roles/contratos/ejecutor.md`, `.rsc/roles/contratos/revisor.toml` y `.rsc/roles/esquema-revisor.json`. Un enlace simbólico (también colgante) en cualquiera de ellas o en sus directorios detiene la aceptación con `RSC_ROOT_AMBIGUOUS`, sin escribir fuera y antes del backup; también al desactivar los roles, con las rutas del recibo anterior (incluido `contratos/` gobernado como directorio).

`rsc-sw doctor` informa de la sección `roles` cuando `.rsc.json` la declara: CLIs `agy`, `claude` y `codex` (solo `--version`, sin gastar cuota; se publica únicamente la versión `x.y.z` de una línea reconocida, o `null` con un aviso), sesión local presente o ausente (solo existencia de archivos, nunca su contenido), validez de los contratos de `.rsc/roles/` y presencia de las tres skills. Un contrato o una skill que falta marca el arnés como no sano; un CLI o una sesión ausentes son solo avisos.

**Permiso estable en `agy`:** basta una sola regla `permissions.allow` para el comando `rsc-sw roles` (en lugar de un `claude -p …` por tarea). Las llamadas a `claude` y `codex` que hace el script necesitan red, así que deben ejecutarse fuera del sandbox de `agy`; la preparación local (`git`, `sha256sum`, pruebas) puede quedarse dentro.

## Fuera de v1 (D7)

El **Verificador** (repetir las pruebas del Ejecutor en un entorno aislado) y el **Coach** (aprender de los hallazgos entre tareas) quedan diferidos para después de v1. Se añadirían como contratos nuevos en `roles/contratos/` y subcomandos nuevos, sin cambiar los actuales.
