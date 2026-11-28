import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

import {
  SHARED_DATABASE,
  assertSafeIdentifier,
  databaseFromUrl,
  databaseUrl,
  isOwnDatabase,
  migrateLegacyPgPort,
  pgPort,
  pickPort,
  planEnv,
  readEnvValue,
  setEnvValues,
  usesRenamedVoDatabase,
  worktreeDatabaseName,
} from "./worktree-env.ts";

export const CONTAINER = "vo2-postgres";
const isolate = process.argv.includes("--isolate");
const reset = process.argv.includes("--reset");

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8" }).trim();
}

function fetchOrigin() {
  try {
    execFileSync("git", ["fetch", "--tags", "--quiet", "origin"], {
      stdio: ["ignore", "inherit", "inherit"],
      timeout: 15_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
  } catch {
    console.warn(
      "git fetch origin failed (offline, no origin, or a conflicting local tag); origin/main and tags may be stale.",
    );
  }
}

function readOptional(path: string) {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export function worktreePaths() {
  return git("worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length))
    .map((path) => (existsSync(path) ? realpathSync(path) : path));
}

function mainRoot() {
  return process.env.T3CODE_PROJECT_ROOT || worktreePaths()[0];
}

/** Always from main's folder, so a branch's docker-compose.yml never recreates the shared server. */
function composeUp() {
  execFileSync("docker", ["compose", "up", "-d", "--wait", "postgres"], {
    cwd: mainRoot(),
    stdio: "inherit",
  });
}

export function psql(sql: string) {
  return execFileSync(
    "docker",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "vo2",
      "-d",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-Atc",
      sql,
    ],
    { encoding: "utf8" },
  ).trim();
}

export function inspect(format: string) {
  try {
    return execFileSync("docker", ["inspect", "-f", format, CONTAINER], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

export function publishedPorts() {
  const ports = inspect(`{{range (index .NetworkSettings.Ports "5432/tcp")}}{{.HostPort}} {{end}}`);
  return new Set((ports ?? "").split(/\s+/).filter(Boolean).map(Number));
}

export function composeProject() {
  return inspect(`{{index .Config.Labels "com.docker.compose.project"}}`);
}

function startServer(port: number) {
  // Skips compose when another checkout already started the server: recreating it would drop
  // every other checkout's connections.
  if (inspect("{{.State.Health.Status}}") !== "healthy") composeUp();
  if (!publishedPorts().has(port)) {
    throw new Error(
      `${CONTAINER} does not publish host port ${port} (it publishes ${[...publishedPorts()].join(", ") || "none"}).\n` +
        `Run \`vp run db:up\` to recreate it on port ${port}; its data volume is kept. Other checkouts ` +
        `then run \`vp run db:setup\` to move their DATABASE_URL to the new port.`,
    );
  }
}

function createDatabase(name: string) {
  const database = assertSafeIdentifier(name);
  if (database === SHARED_DATABASE) throw new Error(`Refusing to target ${SHARED_DATABASE}`);
  if (psql(`SELECT 1 FROM pg_database WHERE datname = '${database}'`) === "1") {
    console.log(`Database ${database} already exists`);
    return;
  }
  psql(`CREATE DATABASE "${database}"`);
  console.log(`Created database ${database}`);
}

export function isListening(port: number) {
  const probe = (host: string) =>
    new Promise<boolean>((done) => {
      const socket = connect({ port, host, timeout: 300 });
      const finish = (open: boolean) => {
        socket.destroy();
        done(open);
      };
      socket.once("connect", () => finish(true));
      socket.once("timeout", () => finish(false));
      socket.once("error", () => finish(false));
    });
  return Promise.all([probe("127.0.0.1"), probe("::1")]).then((open) => open.some(Boolean));
}

function migrate(root: string, database: string, pg: number) {
  // `bun run` puts node_modules/.bin on PATH, which a bare spawn from the T3 hook may not have.
  // DATABASE_URL is passed explicitly because dotenv never overrides an inherited value.
  execFileSync("bun", ["run", "db:migrate"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: databaseUrl(database, pg) },
  });
}

/** Rebuilds the database this worktree's .env names, and only if it is this worktree's own. */
function resetDatabase(root: string, envText: string | undefined, pg: number) {
  const database = databaseFromUrl(readEnvValue(envText ?? "", "DATABASE_URL"));
  if (!isOwnDatabase(database, root)) {
    throw new Error(
      `.env names database ${database ?? "(none)"}, not this worktree's own. Run \`vp run db:setup\` first.`,
    );
  }
  startServer(pg);
  // FORCE: a running dev server holds connections to it.
  psql(`DROP DATABASE IF EXISTS "${assertSafeIdentifier(database)}" WITH (FORCE)`);
  createDatabase(database);
  migrate(root, database, pg);
  console.log(`Reset database ${database}. It is empty until Connect Strava and Sync from Strava.`);
}

function portsOfOtherWorktrees(self: string) {
  const ports = new Set<number>();
  for (const path of worktreePaths()) {
    if (path === self) continue;
    const port = Number(readEnvValue(readOptional(join(path, ".env")) ?? "", "PORT"));
    if (Number.isInteger(port) && port > 0) ports.add(port);
  }
  return ports;
}

async function main() {
  const root = realpathSync(git("rev-parse", "--show-toplevel"));
  const envPath = join(root, ".env");
  const examplePath = join(root, ".env.example");
  const gitDir = git("rev-parse", "--path-format=absolute", "--git-dir");
  const isMain = gitDir === git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (process.argv.includes("--db-up")) return composeUp();
  if (isMain && reset) {
    throw new Error(`db:reset is for worktrees; it never resets ${SHARED_DATABASE}.`);
  }

  const original = readOptional(envPath);
  const pg = pgPort(original);
  const existing = original === undefined ? undefined : migrateLegacyPgPort(original, pg);
  if (existing !== original) {
    writeFileSync(envPath, existing ?? "");
    console.log(`Moved DATABASE_URL in .env to Postgres port ${pg}`);
  }
  fetchOrigin();

  if (existing && usesRenamedVoDatabase(existing) && (isMain || !isolate)) {
    console.error(
      `.env still connects as the pre-rename \`vo\` user or database, which vo2-postgres rejects.\n` +
        `Set DATABASE_URL=${databaseUrl(SHARED_DATABASE, pg)} to share the main database` +
        `${isMain ? "" : ", or run with --isolate for this worktree's own"}.`,
    );
    process.exit(1);
  }

  if (isMain) {
    if (!existsSync(envPath)) {
      copyFileSync(examplePath, envPath);
      console.log("Main checkout: copied .env.example to .env");
    } else {
      console.log("Main checkout: keeps database vo2 and its .env");
    }
    return;
  }

  if (reset) return resetDatabase(root, existing, pg);

  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  const database = worktreeDatabaseName(branch === "HEAD" ? "" : branch, root);
  const plan = planEnv(existing, database, isolate);

  if (plan.kind === "keep") {
    const shared = plan.database === SHARED_DATABASE;
    console.log(
      `.env left unchanged: this checkout still uses database ${plan.database ?? "(unknown)"}` +
        `${shared ? `, shared with the main checkout` : ""}.\n` +
        `Run \`bun scripts/worktree-setup.ts --isolate\` to switch it to ${database}.`,
    );
    return;
  }

  startServer(pg);
  createDatabase(database);

  let base = existing;
  if (base === undefined) {
    base = readOptional(join(mainRoot(), ".env")) ?? readFileSync(examplePath, "utf8");
  }
  const current = Number(readEnvValue(existing ?? "", "PORT"));
  const port = await pickPort(current, portsOfOtherWorktrees(root), isListening);
  writeFileSync(
    envPath,
    setEnvValues(base, {
      DATABASE_URL: databaseUrl(database, pg),
      PORT: String(port),
      BETTER_AUTH_URL: `http://localhost:${port}`,
    }),
  );
  console.log(`Wrote .env: database ${database}, port ${port}`);

  migrate(root, database, pg);
  console.log("Migrated. The database is empty until Connect Strava and Sync from Strava.");
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    // T3 shows only "Setup script exited with 1", so the reason has to be printed here.
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `\nSetup failed: ${reason.trim()}\nRun \`vp run doctor\` to see what else is wrong.`,
    );
    process.exit(1);
  }
}
