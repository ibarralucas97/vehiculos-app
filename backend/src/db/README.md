# Bootstrap y migraciones — H03/H04

## Responsabilidades

- `npm run db:bootstrap` (alias compatible: `db:setup`): crea **solo una base vacía** desde `schema.sql`, sin seed, usuarios ni migraciones históricas. Registra `baseline_013`, no trece migraciones supuestamente ejecutadas. Repetirlo con historial y checksums válidos no cambia datos ni aplica pendientes.
- `npm run db:migrate`: aplica pendientes desde `014_*.sql`, en orden numérico.
- `npm run db:migrate:selected -- src/db/migrations/014_nombre.sql`: usa el mismo motor; exige archivos de ese directorio y no permite saltar pendientes anteriores. Rechaza 001–013.
- `npm run db:history`: valida baseline y todos los archivos aplicados y muestra identificador, archivo, SHA-256, tipo, fecha y éxito. No crea historial. Para investigar un conflicto, un operador autorizado puede consultar `SELECT id, filename, checksum, kind, applied_at, success FROM public.schema_migrations ORDER BY applied_at, id;`.
- Administrador: `admin:bootstrap` sigue siendo un procedimiento independiente. No se ejecuta desde estos comandos. Tiene su configuración anterior y requiere autorización y revisión del destino por separado.
- Datos demo: `seed.sql` se conserva como archivo histórico **incompatible con el bootstrap actual**; no está conectado a ningún comando nuevo. No ejecutarlo. No se ofrecen cuentas demo ni contraseñas fijas.
- Diagnóstico: `queries/` y el archivo histórico 010 no son migraciones ejecutables del nuevo motor. No ejecutar SQL diagnóstico con marcadores sin revisar.

## Configuración explícita

Los comandos nuevos **no cargan `.env`, no usan `DATABASE_URL`, ni importan el pool de la aplicación**. Requieren estas variables específicas:

| Variable | Uso |
|---|---|
| `MIGRATION_DB_HOST` | Host explícito o directorio absoluto de socket Unix |
| `MIGRATION_DB_PORT` | Puerto explícito |
| `MIGRATION_DB_NAME` | Base explícita |
| `MIGRATION_DB_USER` | Rol explícito |
| `MIGRATION_DB_PASSWORD` | Solo cuando el método de autenticación lo requiere; obtener de un canal seguro, nunca versionar |
| `MIGRATION_DB_CONFIRM` | Debe coincidir exactamente con `<host>:<puerto>/<base>` |

La confirmación es una barrera contra errores, **no una autorización para producción**. Un host local puede ser un túnel: verificar también la procedencia de la instancia. TLS verifica certificados para hosts remotos. El ejecutor comprueba base y rol efectivos tras conectar. No imprime credenciales, SQL fallido ni detalles de filas.

Desde `backend`, con el destino autorizado configurado explícitamente:

```sh
npm run db:bootstrap
npm run db:migrate
npm run db:history
```

Después de crear el administrador por el procedimiento independiente, iniciar la aplicación con su configuración habitual. No agregar bootstrap al inicio del servidor ni al deploy automático.

## Baseline e históricos

`schema.sql` es una **baseline estructural inmutable hasta 013**, no un actualizador. Conserva tablas, columnas, defaults y constraints funcionales; incorpora los índices de imágenes y eventos por plan que estaban en 002/013. No contiene backfills. Las futuras modificaciones deben ir en un archivo incremental; no cambiar esta baseline después de aplicarla.

Los bytes y nombres históricos 001–013 se conservan. No se calcula ni inventa una aplicación histórica a partir de su mera presencia en el repositorio. Su clasificación es:

| Archivos | Naturaleza |
|---|---|
| 001 | DDL, usuario demo y asignación de propietarios históricos |
| 002 | DDL de perfil/imágenes y backfill de nombres/preferencias |
| 003–004 | DDL push y actividad |
| 005 | DDL y normalización de tipo/color |
| 006 | Cambio de nulabilidad de patente |
| 007 | DDL de recordatorios y transformación de eventos históricos |
| 008 | Cambio condicional de FK del taller |
| 009 | DDL y aprobación de un ID fijo |
| 010 | SELECT diagnóstico con marcador, no migración válida |
| 011 | DDL de imágenes y notificaciones internas |
| 012 | DDL de autenticación y backfills de username/activación |
| 013 | DDL de planes, relaciones e índices |

La migración 012 no se reejecuta: su copia de `is_approved` a `is_active` podría reactivar cuentas. Tampoco se aplica 001 sobre la baseline, donde `username` ya es obligatorio.

## Historial, transacciones y concurrencia

`public.schema_migrations` guarda identificador, archivo, SHA-256 del contenido exacto UTF-8, tipo (`baseline`/`migration`), fecha y `success=TRUE`. El registro se inserta en la misma transacción y cliente que el SQL. Si falla SQL, se revierte esa migración y no queda registrada. Las migraciones anteriores ya confirmadas permanecen aplicadas; el siguiente intento retoma las pendientes. No existe rollback automático de migraciones ya exitosas.

Se toma un advisory lock de sesión común antes de inspeccionar/modificar la base y se conserva entre transacciones. Un segundo proceso falla inmediatamente con un mensaje de concurrencia y debe reintentarse después. El lock no sustituye la exclusión de cambios SQL manuales ni coordina herramientas antiguas: deben quedar fuera de uso.

Antes de aplicar pendientes se validan **todos** los registros, incluso al usar selección. Un checksum, nombre o tipo diferente, un archivo aplicado ausente o un orden inconsistente detiene la ejecución. Restaurar el archivo original desde una referencia verificada; nunca editar el checksum para ocultar una diferencia. Si el cambio es intencional, crear otra migración.

Cada SQL incremental se ejecuta dentro de `BEGIN/COMMIT` gestionados por el runner. Se rechazan controles de transacción propios, `CONCURRENTLY`, `VACUUM` y determinadas operaciones fuera de transacción. Otros SQL incompatibles fallan dentro de la transacción, sin fallback a autocommit. El validador léxico es conservador (por ejemplo, rechaza escapes con barra inversa); no es un parser general ni un sandbox para SQL no confiable. Bloques `DO` con dollar quoting están admitidos. Toda migración requiere revisión humana. No escribir sobre el historial ni manipular locks/configuración del ejecutor desde SQL.

Límites actuales: espera por locks DDL de 10 segundos y sentencias de 120 segundos. Una operación que no cabe en esos límites o requiere ejecución no transaccional necesita un diseño y procedimiento explícitos antes de release.

## Base histórica sin historial

El motor inspecciona objetos en `public`, otros schemas de usuario, rutinas, tipos y extensiones. Si existe contenido sin historial, **se detiene sin crear tablas ni baseline**. Un historial vacío, incompleto o desconocido también exige reconciliación. No basta que no haya filas en `users`.

### Adopción histórica de baseline_013 (PostgreSQL 17)

`db:adopt` es una operación manual para las diez tablas de la aplicación en `public`. El comando solo admite dos estados. Para una primera adopción exige el esquema de referencia con sus 116 columnas, las tres columnas `user_id` de `vehiculos`, `lugares` y `mantenimiento` anulables y ausencia de historial. En un reintento exige la estructura final y una única fila válida de baseline. Un estado parcial, una base vacía o una base con incrementales aplicadas requieren otro procedimiento.

La referencia de `scripts/adoption-pg17.json` procede de un bootstrap limpio en PostgreSQL 17.12. La prueba reconstruye el catálogo final a partir de `schema.sql` y del DDL del historial del motor. Para reproducir el catálogo histórico, quita el historial y permite NULL en las tres columnas **solo en el clúster descartable**. En ambos estados compara las huellas de relaciones, columnas y defaults, índices, constraints, secuencias y triggers. Incluye acciones de FK, estado de validación y habilitación, índices funcionales y predicados. También comprueba el SHA-256 del archivo de baseline. El orden físico de las columnas, OID, propietarios, ACL y valores actuales de las secuencias quedan fuera de la comparación. El alcance comprende el esquema de la aplicación, sus FK entrantes y los event triggers activos de la base.

1. Antes de considerar una ejecución, revisar el cambio y los resultados de la prueba. Para cualquier intervención productiva se requieren autorización expresa posterior, backup con restauración verificada y una ventana que excluya otros escritores de esquema, también en herramientas ajenas al motor. Medir la duración en un ensayo de volumen representativo. El advisory lock coordina a los clientes del motor y los locks de tabla bloquean escrituras mientras dura la transacción. Un administrador todavía podría crear objetos nuevos mediante DDL concurrente.
2. Desde el checkout revisado, configurar las variables `MIGRATION_DB_*` indicadas arriba con la identidad verificada del destino y del rol. Usar una conexión directa o con afinidad de sesión. El rol necesita consultar y bloquear las tablas, alterar las tres tablas de propietarios y crear el historial en `public`. El comando usa la misma confirmación, validación de base y rol efectivos y política TLS que el motor.
3. El comando manual, desde `backend`, es `npm run db:adopt`. En una sola transacción toma locks de tabla, compara el catálogo y busca NULL, referencias huérfanas en todas las FK y diferencias de propietario o vehículo entre mantenimientos, lugares, vehículos, planes y eventos. Solo al superar esos controles aplica los tres `SET NOT NULL`, crea el historial e inserta `baseline_013`. Revalida el catálogo final y el historial antes del commit. La adopción preserva las filas de aplicación y excluye los archivos históricos 001–013.
4. En el ensayo autorizado, verificar el resultado con `npm run db:history`. Debe contener solo `baseline_013`, `schema.sql`, tipo `baseline`, éxito, fecha y el digest que devuelve `sha256sum src/db/schema.sql`. Archivar SHA del código, digest, resultado y responsable. Si se perdió la conexión durante el commit, restablecer el destino confirmado y consultar el historial. Repetir `db:adopt` sobre un estado final válido devuelve `skipped` y conserva la fecha original.
5. Un error de estructura identifica la sección del catálogo que difiere. Investigar la definición en un entorno autorizado y contrastarla con la referencia. Ante permisos insuficientes, contención o divergencia se aborta la transacción. Detener la adopción hasta resolver la causa y repetir el ensayo. No alterar huellas ni registros de historial para forzar equivalencia.

La preparación de este procedimiento deja pendiente la decisión sobre producción. Para reproducir el ensayo local, desde `backend`, con los binarios de PostgreSQL 17 disponibles para un usuario sin privilegios de root:

```sh
env -i PATH=/usr/local/bin:/usr/bin:/bin TEST_PG_BIN=/usr/lib/postgresql/17/bin npm run test:db:adoption
```

## Pruebas descartables

La suite nueva necesita binarios PostgreSQL locales (`initdb`, `pg_ctl`, `postgres`). No instala ni inicia servicios del sistema. Docker/Podman también pueden alojar el entorno de pruebas, pero no se reutiliza una base existente.

```sh
cd backend
env -i PATH=/usr/local/bin:/usr/bin:/bin TEST_PG_BIN=/ruta/a/postgresql/bin node scripts/test-db-migrations.js
```

Para binarios extraídos, `TEST_PG_LIB` puede indicar su directorio de bibliotecas. La suite crea un directorio aleatorio privado y un clúster propio, deshabilita TCP, utiliza un socket Unix privado y autenticación local solo dentro de ese directorio. No acepta URLs de DB. Verifica `data_directory`, `listen_addresses` y dirección efectiva antes de ejecutar SQL; limpia su clúster al terminar. Las migraciones de prueba se escriben en un catálogo temporal, nunca sobre SQL históricos reales. Requiere un usuario no root.

Comprueba bootstrap CLI y estructura, ausencia de demo, repetición preservando usuario desactivado, historial, checksum de migración y baseline, rollback DDL/DML, dos procesos concurrentes, rechazo de base preexistente, históricos, diagnóstico y selección fuera de orden.

Regresión sin servicios externos:

```sh
env -i PATH=/usr/local/bin:/usr/bin:/bin node --test src/utils/__tests__/*.test.js
env -i PATH=/usr/local/bin:/usr/bin:/bin node test.js
npm run check
```

`integration-isolated.js` es anterior: elimina tablas, permite fallback a `DATABASE_URL`, carga configuración de la aplicación en procesos hijos y reaplica 011–013. No usarlo como prueba del nuevo runner ni ejecutarlo sobre una DB existente. No fue modificado en H03/H04.

## Antes de release

- Pruebas anteriores aprobadas en PostgreSQL descartable y diff limitado al alcance.
- SQL nuevo revisado por transaccionalidad, locks, volumen, compatibilidad con la versión desplegada y posible efecto en datos.
- Históricos/baseline sin ediciones después de su aplicación; archivos incrementales aplicados conservados.
- Destino y rol revisados; ningún fallback a credenciales de aplicación; secretos fuera del repositorio y logs.
- Adopción histórica aprobada y ensayada cuando corresponda; backup/restauración y estrategia de reversión o corrección hacia adelante definidos.
- Ejecutar migraciones como paso operativo controlado antes de una versión que las requiera. Render/GitHub Actions no fueron modificados aquí.
