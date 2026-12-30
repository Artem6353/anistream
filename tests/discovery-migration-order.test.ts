import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const migrationDir = path.resolve(__dirname, "..", "supabase", "migrations");
const rollbackDir = path.resolve(__dirname, "..", "supabase", "rollback");

function versionFor(files: string[], suffix: string): string {
  const file = files.find((name) => name.endsWith(suffix));
  if (!file) throw new Error(`Missing migration file ending in ${suffix}`);
  return file.slice(0, file.indexOf("_"));
}

function transactionBody(source: string): string {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === "begin;");
  const end = lines.findLastIndex((line) => line.trim() === "commit;");
  if (start < 0 || end < start) throw new Error("Missing transaction body");
  return lines.slice(start, end + 1).join("\n");
}

describe("Discovery migration ordering", () => {
  const migrations = readdirSync(migrationDir);
  const rollbacks = readdirSync(rollbackDir);
  const migrationVersion = versionFor(migrations, "_discovery_rpc_architecture_b.sql");

  it("keeps the RPC migration after the observed staging and Comics M1 versions", () => {
    expect(migrationVersion).toBe("20261230010000");
    expect(migrationVersion > "20261227030000").toBe(true);
    expect(migrationVersion > "20261230000002").toBe(true);
  });

  it("keeps rollback tied to the forward migration version", () => {
    const rollbackVersion = versionFor(rollbacks, "_discovery_rpc_architecture_b_rollback.sql");
    const migration = readFileSync(path.join(migrationDir, `${migrationVersion}_discovery_rpc_architecture_b.sql`), "utf8");
    const rollback = readFileSync(path.join(rollbackDir, `${rollbackVersion}_discovery_rpc_architecture_b_rollback.sql`), "utf8");

    expect(rollbackVersion).toBe(migrationVersion);
    expect(migration).toContain(`${rollbackVersion}_discovery_rpc_architecture_b_rollback.sql`);
    expect(rollback).toContain(`${migrationVersion}_discovery_rpc_architecture_b.sql`);
  });

  it("keeps the approved candidate SQL body identical to the forward migration", () => {
    const candidate = readFileSync(path.join(migrationDir, "..", "candidates", "discovery_rpc_phase1e_candidate.sql"), "utf8");
    const migration = readFileSync(path.join(migrationDir, `${migrationVersion}_discovery_rpc_architecture_b.sql`), "utf8");

    expect(transactionBody(migration)).toBe(transactionBody(candidate));
  });
});
