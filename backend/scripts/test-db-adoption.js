// Entry point is the existing disposable-cluster harness (--adoption).
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execute, connectionConfig } = require("./db-migrations");
const { fingerprints } = require("./adopt-historical");
const reference = require("./adoption-pg17.json");

const ownerTables = ["vehiculos", "lugares", "mantenimiento"];

async function assertHistoricalState(client) {
  const { rows } = await client.query(`SELECT table_name FROM information_schema.columns
    WHERE table_schema='public' AND table_name=ANY($1) AND column_name='user_id' AND is_nullable='YES'
    ORDER BY table_name`, [ownerTables]);
  assert.deepEqual(rows.map((r) => r.table_name), [...ownerTables].sort());
  assert.equal((await client.query("SELECT to_regclass('public.schema_migrations') AS history")).rows[0].history, null);
}

async function testAdoption(client, connect, cli, cliEnv) {
  assert.equal(Math.floor(Number((await client.query("SHOW server_version_num")).rows[0].server_version_num) / 10000), 17);
  assert.throws(() => connectionConfig({ DATABASE_URL: "unused" }), /Configurar/);
  assert.throws(() => connectionConfig({ ...cliEnv, MIGRATION_DB_CONFIRM: "another-database" }), /no coincide/);
  await assert.rejects(execute(client, "adopt"), { code: "42P01" }); // Empty database.
  await cli("apply-db.js");
  const checksum = createHash("sha256").update(fs.readFileSync(path.join(__dirname, "../src/db/schema.sql"))).digest("hex");
  assert.equal(reference.schemaSha256, checksum);
  await client.query("SET search_path TO pg_catalog");
  assert.deepEqual(await fingerprints(client), reference.adopted);
  await client.query("DROP TABLE public.schema_migrations");
  for (const table of ownerTables) await client.query(`ALTER TABLE public.${table} ALTER user_id DROP NOT NULL`);
  const counts = (await client.query(`SELECT count(DISTINCT table_name)::int AS tables, count(*)::int AS columns
    FROM information_schema.columns WHERE table_schema='public'`)).rows[0];
  assert.deepEqual(counts, { tables: 10, columns: 116 });
  assert.deepEqual(await fingerprints(client), reference.historical);
  await client.query("SET search_path TO public");
  console.log("PASS referencias PG17 reconstruidas desde bootstrap; destino incorrecto y base vacia rechazados");

  await client.query(`INSERT INTO users (full_name,username,password_hash,is_active) VALUES
      ('One','one','fixture',FALSE), ('Two','two','fixture',TRUE);
    INSERT INTO vehiculos (user_id,nombre,modelo) VALUES (1,'car','model'),(1,'car2','model');
    INSERT INTO lugares (user_id,nombre) VALUES (1,'place');
    INSERT INTO maintenance_plans (user_id,vehicle_id,name,interval_km,notify_km_before,initial_service_km)
      VALUES (1,1,'plan',100,10,0);
    INSERT INTO mantenimiento (user_id,fecha,vehiculo_id,lugar_id,accion,km,maintenance_plan_id)
      VALUES (1,'2026-01-01',1,1,'test',1,1);
    INSERT INTO push_notification_events (user_id,vehicle_id,maintenance_id,maintenance_plan_id,notification_type,dedupe_key)
      VALUES (1,1,1,1,'test','one')`);

  async function rejected(change, restore, expected) {
    await client.query(change);
    await assert.rejects(execute(client, "adopt"), expected);
    await client.query(restore);
    await assertHistoricalState(client);
  }
  for (const table of ownerTables) {
    await rejected(`UPDATE ${table} SET user_id=NULL WHERE id=1`,
      `UPDATE ${table} SET user_id=1 WHERE id=1`, new RegExp(`NULL en ${table}`));
  }
  for (const table of [...ownerTables, "maintenance_plans", "push_notification_events"]) {
    await rejected(`UPDATE ${table} SET user_id=2 WHERE id=1`,
      `UPDATE ${table} SET user_id=1 WHERE id=1`, /propiedad/);
  }
  await rejected("UPDATE maintenance_plans SET vehicle_id=2", "UPDATE maintenance_plans SET vehicle_id=1", /propiedad/);
  console.log("PASS tres columnas con NULL y relaciones de propietario o vehiculo incompatibles rechazadas");

  const fk = "mantenimiento_vehiculo_id_fkey";
  const foreignKey = `ALTER TABLE mantenimiento ADD CONSTRAINT ${fk} FOREIGN KEY (vehiculo_id) REFERENCES vehiculos(id)`;
  await rejected(`ALTER TABLE mantenimiento DROP CONSTRAINT ${fk}; ${foreignKey} ON DELETE CASCADE`,
    `ALTER TABLE mantenimiento DROP CONSTRAINT ${fk}; ${foreignKey}`, /constraints/);
  await rejected(`ALTER TABLE mantenimiento DROP CONSTRAINT ${fk}; ${foreignKey} NOT VALID`,
    `ALTER TABLE mantenimiento VALIDATE CONSTRAINT ${fk}`, /constraints/);
  await rejected("ALTER TABLE lugares ADD COLUMN unexpected TEXT", "ALTER TABLE lugares DROP COLUMN unexpected", /columns/);
  await rejected("ALTER TABLE lugares ALTER contacto_numero TYPE varchar(40)", "ALTER TABLE lugares ALTER contacto_numero TYPE text", /columns/);
  await rejected("ALTER TABLE mantenimiento ALTER cost SET DEFAULT 42", "ALTER TABLE mantenimiento ALTER cost SET DEFAULT 0", /columns/);
  await rejected("ALTER TABLE lugares ALTER user_id SET NOT NULL", "ALTER TABLE lugares ALTER user_id DROP NOT NULL", /columns/);
  await rejected("DROP INDEX idx_mantenimiento_plan_latest; CREATE INDEX idx_mantenimiento_plan_latest ON mantenimiento(fecha)",
    "DROP INDEX idx_mantenimiento_plan_latest; CREATE INDEX idx_mantenimiento_plan_latest ON mantenimiento(maintenance_plan_id,fecha DESC,id DESC)", /indexes/);
  await rejected("CREATE TABLE unexpected(id INT)", "DROP TABLE unexpected", /relations/);
  await rejected("ALTER TABLE mantenimiento ENABLE ROW LEVEL SECURITY", "ALTER TABLE mantenimiento DISABLE ROW LEVEL SECURITY", /relations/);
  await rejected("CREATE TABLE schema_migrations(id TEXT)", "DROP TABLE schema_migrations", /incompatible/);
  console.log("PASS FK, columna extra, tipo, default, nulabilidad parcial, indice, tabla, RLS e historial incompatibles");

  // Can ALTER the three tables but cannot CREATE the history table. PostgreSQL
  // itself raises a late error, after all three SET NOT NULL statements.
  await client.query("CREATE ROLE historical_owner; GRANT USAGE ON SCHEMA public TO historical_owner; GRANT ALL ON ALL TABLES IN SCHEMA public TO historical_owner");
  for (const table of ownerTables) await client.query(`ALTER TABLE ${table} OWNER TO historical_owner`);
  await client.query("SET ROLE historical_owner");
  try {
    await assert.rejects(execute(client, "adopt"), (e) => e.code === "42501" && /schema public/.test(e.message));
  } finally { await client.query("RESET ROLE"); }
  await assertHistoricalState(client);
  console.log("PASS error de permisos al crear historial revierte los tres ALTER TABLE");

  const competitor = await connect();
  // Pause at a real table lock inside the transaction, then use a separate session.
  const query = client.query.bind(client);
  let testedLock = false;
  client.query = async (...args) => {
    const result = await query(...args);
    if (typeof args[0] === "string" && args[0].startsWith("LOCK TABLE")) {
      await assert.rejects(execute(competitor, "adopt"), /Otro proceso/);
      await assert.rejects(execute(competitor, "migrate"), /Otro proceso/);
      await competitor.query("SET lock_timeout='100ms'");
      await assert.rejects(competitor.query("UPDATE public.lugares SET user_id=NULL WHERE id=1"), { code: "55P03" });
      testedLock = true;
    }
    return result;
  };
  async function fixtureData() {
    const rows = [];
    for (const table of ["users", ...ownerTables, "maintenance_plans", "push_notification_events"]) {
      rows.push((await client.query(`SELECT * FROM public.${table} ORDER BY id`)).rows);
    }
    return rows;
  }
  const before = await fixtureData();
  try {
    assert.deepEqual((await execute(client, "adopt")).applied, ["baseline_013"]);
    assert.ok(testedLock);
  } finally { client.query = query; await competitor.end(); }
  const rows = await execute(client, "history");
  assert.equal(rows.length, 1);
  const { id, filename, kind, success, applied_at } = rows[0];
  assert.deepEqual({ id, filename, kind, success }, { id: "baseline_013", filename: "schema.sql", kind: "baseline", success: true });
  assert.equal(rows[0].checksum, checksum);
  assert.ok(applied_at);
  const retry = JSON.parse(await cli("db-migrations.js", ["adopt"]));
  assert.deepEqual(retry, { applied: [], skipped: ["baseline_013"] });
  assert.deepEqual(await execute(client, "history"), rows);
  assert.deepEqual(await fixtureData(), before);
  console.log("PASS adopcion, concurrencia, bloqueo de escritor, historial exclusivo, SHA-256 e idempotencia CLI");

  await client.query("ALTER TABLE vehiculos ALTER user_id DROP NOT NULL");
  await assert.rejects(execute(client, "adopt"), /columns/);
  await client.query("ALTER TABLE vehiculos ALTER user_id SET NOT NULL");
  await client.query("UPDATE schema_migrations SET checksum=repeat('0',64)");
  await assert.rejects(execute(client, "adopt"), /checksum/);
  await client.query("DELETE FROM schema_migrations");
  await assert.rejects(execute(client, "adopt"), /sin baseline/);
  assert.equal((await client.query("SELECT count(*)::int AS n FROM schema_migrations")).rows[0].n, 0);
  console.log("PASS reintento rechaza deriva estructural, checksum alterado e historial vacio");

  // Exercise the operator entry point for the initial adoption as well as the retry.
  await client.query("DROP TABLE schema_migrations");
  for (const table of ownerTables) await client.query(`ALTER TABLE ${table} ALTER user_id DROP NOT NULL`);
  assert.deepEqual(JSON.parse(await cli("db-migrations.js", ["adopt"])), { applied: ["baseline_013"], skipped: [] });
  assert.equal(JSON.parse(await cli("db-migrations.js", ["history"]))[0].checksum, checksum);
  assert.deepEqual(await fixtureData(), before);
  console.log("PASS primera adopcion e historial por CLI sobre el destino explicito");
}

module.exports = { testAdoption };
