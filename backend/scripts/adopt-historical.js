// PostgreSQL 17 deparses the reference and target with the same search_path.
// Fingerprints describe logical definitions, independent of OIDs, row order,
// physical column order, role names and the current value of SERIAL sequences.
const { createHash } = require("node:crypto");
const reference = require("./adoption-pg17.json");

const tables = ["activity_logs", "admin_audit_logs", "lugares", "maintenance_images",
  "maintenance_plans", "mantenimiento", "push_notification_events", "push_subscriptions", "users", "vehiculos"];
const owners = ["lugares", "mantenimiento", "vehiculos"];

const definitions = {
  relations: `SELECT relname, relkind, relpersistence, relrowsecurity, relforcerowsecurity,
      relispartition, relhassubclass, relreplident, reloptions, amname,
      EXISTS (SELECT FROM pg_inherits WHERE inhrelid=c.oid) AS inherited
    FROM pg_class c LEFT JOIN pg_am ON pg_am.oid=c.relam
    WHERE relnamespace='public'::regnamespace`,
  columns: `SELECT c.relname, a.attname, format_type(a.atttypid,a.atttypmod),
      a.attnotnull, a.attidentity, a.attgenerated, a.attcollation::regcollation::text,
      pg_get_expr(d.adbin,d.adrelid)
    FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
    LEFT JOIN pg_attrdef d ON (d.adrelid,d.adnum)=(c.oid,a.attnum)
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
      AND a.attnum>0 AND NOT a.attisdropped`,
  indexes: `SELECT indexrelid::regclass::text, pg_get_indexdef(indexrelid),
      indisvalid, indisready, indislive, indisreplident
    FROM pg_index JOIN pg_class ON pg_class.oid=indrelid WHERE relnamespace='public'::regnamespace`,
  constraints: `SELECT conrelid::regclass::text, conname, pg_get_constraintdef(oid),
      convalidated, connoinherit, conindid::regclass::text
    FROM pg_constraint WHERE connamespace='public'::regnamespace OR
      confrelid IN (SELECT oid FROM pg_class WHERE relnamespace='public'::regnamespace)`,
  sequences: `SELECT c.relname, s.seqtypid::regtype::text, s.seqstart, s.seqincrement,
      s.seqmax, s.seqmin, s.seqcache, s.seqcycle, d.deptype, t.relname, a.attname
    FROM pg_sequence s JOIN pg_class c ON c.oid=s.seqrelid
    LEFT JOIN pg_depend d ON d.classid='pg_class'::regclass AND d.objid=c.oid
      AND d.refclassid='pg_class'::regclass AND d.deptype IN ('a','i')
    LEFT JOIN pg_class t ON t.oid=d.refobjid
    LEFT JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=d.refobjsubid
    WHERE c.relnamespace='public'::regnamespace`,
  triggers: `SELECT c.relname, t.tgisinternal, t.tgenabled, t.tgtype,
      t.tgfoid::regprocedure::text, k.conname, k.conrelid::regclass::text,
      CASE WHEN NOT t.tgisinternal THEN pg_get_triggerdef(t.oid) END
    FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    LEFT JOIN pg_constraint k ON k.oid=t.tgconstraint WHERE c.relnamespace='public'::regnamespace`,
};

async function fingerprints(client) {
  const result = {};
  for (const [section, text] of Object.entries(definitions)) {
    const { rows } = await client.query({ text, rowMode: "array" });
    const sorted = rows.map((row) => JSON.stringify(row)).sort();
    result[section] = createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
  }
  return result;
}

async function verifySchema(client, stage) {
  const actual = await fingerprints(client);
  for (const section of Object.keys(definitions)) {
    if (actual[section] !== reference[stage][section]) {
      throw new Error(`Estructura incompatible con baseline_013: ${stage}/${section}.`);
    }
  }
  const { rows } = await client.query(`SELECT EXISTS (
    SELECT FROM pg_event_trigger WHERE evtenabled <> 'D'
    UNION ALL SELECT FROM pg_rewrite r JOIN pg_class c ON c.oid=r.ev_class WHERE c.relnamespace='public'::regnamespace
    UNION ALL SELECT FROM pg_policy p JOIN pg_class c ON c.oid=p.polrelid WHERE c.relnamespace='public'::regnamespace
    UNION ALL SELECT FROM pg_proc WHERE pronamespace='public'::regnamespace
    UNION ALL SELECT FROM pg_type WHERE typnamespace='public'::regnamespace AND typrelid=0 AND typelem=0
  ) AS unexpected`);
  if (rows[0].unexpected) throw new Error("Objetos o event triggers inesperados; revisar antes de adoptar.");
}

async function verifyData(client) {
  for (const table of owners) {
    const { rows } = await client.query(`SELECT EXISTS (SELECT FROM public.${table} WHERE user_id IS NULL) AS invalid`);
    if (rows[0].invalid) throw new Error(`NULL en ${table}.user_id.`);
  }
  // All baseline FKs are single-column. Audit their data even if marked valid.
  const fks = await client.query(`SELECT conname,
    format('SELECT EXISTS (SELECT FROM %s c WHERE c.%I IS NOT NULL AND NOT EXISTS
      (SELECT FROM %s p WHERE p.%I=c.%I)) AS invalid',
      conrelid::regclass, a.attname, confrelid::regclass, b.attname, a.attname) AS sql
    FROM pg_constraint k JOIN pg_attribute a ON (a.attrelid,a.attnum)=(conrelid,conkey[1])
    JOIN pg_attribute b ON (b.attrelid,b.attnum)=(confrelid,confkey[1])
    WHERE k.connamespace='public'::regnamespace AND contype='f'`);
  for (const fk of fks.rows) {
    if ((await client.query(fk.sql)).rows[0].invalid) throw new Error(`Referencia huerfana: ${fk.conname}.`);
  }
  const { rows } = await client.query(`SELECT EXISTS (
    SELECT FROM public.mantenimiento m
      JOIN public.vehiculos v ON v.id=m.vehiculo_id JOIN public.lugares l ON l.id=m.lugar_id
      LEFT JOIN public.maintenance_plans p ON p.id=m.maintenance_plan_id
      WHERE v.user_id<>m.user_id OR l.user_id<>m.user_id
        OR p.user_id<>m.user_id OR p.vehicle_id<>m.vehiculo_id
    UNION ALL SELECT FROM public.maintenance_plans p JOIN public.vehiculos v ON v.id=p.vehicle_id
      WHERE p.user_id<>v.user_id
    UNION ALL SELECT FROM public.push_notification_events e
      LEFT JOIN public.vehiculos v ON v.id=e.vehicle_id
      LEFT JOIN public.mantenimiento m ON m.id=e.maintenance_id
      LEFT JOIN public.maintenance_plans p ON p.id=e.maintenance_plan_id
      WHERE e.user_id<>v.user_id OR e.user_id<>m.user_id OR e.user_id<>p.user_id
        OR e.vehicle_id<>m.vehiculo_id OR e.vehicle_id<>p.vehicle_id OR m.vehiculo_id<>p.vehicle_id
  ) AS invalid`);
  if (rows[0].invalid) throw new Error("Relaciones de propiedad o vehiculo inconsistentes.");
}

// Called on the engine's locked session, inside its transaction.
async function adoptHistorical(client, baseline, exists, registerBaseline) {
  if (baseline.checksum !== reference.schemaSha256) throw new Error("Checksum de schema.sql sin referencia PG17 revisada.");
  await client.query("SET LOCAL search_path TO pg_catalog");
  const version = Number((await client.query("SHOW server_version_num")).rows[0].server_version_num);
  if (Math.floor(version / 10000) !== 17) throw new Error("La adopcion requiere PostgreSQL 17.");
  const role = (await client.query("SHOW session_replication_role")).rows[0].session_replication_role;
  if (role !== "origin") throw new Error("La adopcion requiere session_replication_role=origin.");
  const locked = exists ? [...tables, "schema_migrations"] : tables;
  await client.query(`LOCK TABLE ${locked.map((name) => "ONLY public." + name).join(", ")} IN SHARE MODE`);
  await verifySchema(client, exists ? "adopted" : "historical");
  await verifyData(client);
  if (exists) return { applied: [], skipped: [baseline.id] };

  for (const table of owners) {
    await client.query(`ALTER TABLE ONLY public.${table} ALTER COLUMN user_id SET NOT NULL`);
  }
  await registerBaseline(client, baseline);
  await verifySchema(client, "adopted");
  return { applied: [baseline.id], skipped: [] };
}

module.exports = { adoptHistorical, fingerprints };
