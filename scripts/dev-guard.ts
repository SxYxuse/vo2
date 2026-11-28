/*
 * Runs before `vp dev`. Refuses a checkout that isn't set up, a worktree whose database isn't its
 * own, and a port another process holds. It reads process.env, which Bun fills from .env without
 * overriding the shell, as the dev server sees it.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { DEFAULT_DEV_PORT, databaseFromUrl, isOwnDatabase, readEnvValue } from "./worktree-env.ts";
import { isListening } from "./worktree-setup.ts";

const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
const root = realpathSync(git("rev-parse", "--show-toplevel"));
const isMain =
  git("rev-parse", "--path-format=absolute", "--git-dir") ===
  git("rev-parse", "--path-format=absolute", "--git-common-dir");

function refuse(reason: string): never {
  console.error(`Not starting dev: ${reason}`);
  process.exit(1);
}

function holder(port: number) {
  try {
    const run = (cmd: string, args: string[]) =>
      execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const pid = run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).split("\n")[0];
    const cwd = run("lsof", ["-a", "-p", pid, "-d", "cwd", "-Fn"])
      .split("\n")
      .find((line) => line.startsWith("n"));
    return `PID ${pid} (${run("ps", ["-o", "command=", "-p", pid])}) in ${cwd?.slice(1) ?? "?"}`;
  } catch {
    return `a process \`lsof -nP -iTCP:${port} -sTCP:LISTEN\` names`;
  }
}

const url = process.env.DATABASE_URL;
if (
  !existsSync(join(root, "node_modules/.bin/drizzle-kit")) ||
  !existsSync(join(root, ".env")) ||
  !url
) {
  refuse(
    "this checkout isn't set up. Run `bun install --frozen-lockfile && bun scripts/worktree-setup.ts`.",
  );
}
const database = databaseFromUrl(url);
if (!isMain && !isOwnDatabase(database, root)) {
  const fromShell = url !== readEnvValue(readFileSync(join(root, ".env"), "utf8"), "DATABASE_URL");
  refuse(
    `this worktree would use database ${database}, which isn't its own. ` +
      (fromShell
        ? "DATABASE_URL is set in the shell, overriding .env: unset it."
        : "Run `bun scripts/worktree-setup.ts --isolate`."),
  );
}

const port = Number(process.env.PORT) || DEFAULT_DEV_PORT;
if (await isListening(port)) {
  refuse(`port ${port} (PORT) is held by ${holder(port)}. Stop it by its PID if it is yours.`);
}
