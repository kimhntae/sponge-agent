/**
 * Isolated data folders for `sponge doctor` tests (T-1201): registered projects with scheduled jobs,
 * project skills and `memory.md`. Never points at the real `~/.sponge`.
 */
import fs from "node:fs";
import path from "node:path";
import { dataLayout } from "../../src/core/config/data-layout.js";
import { ProjectStore } from "../../src/platform/projects/store.js";

export function createProjects(dataDir: string, names: readonly string[]): void {
  const store = new ProjectStore({ dataDir });
  for (const name of names) {
    const result = store.createProject({ name, tone: "concise and natural." });
    if (!result.ok) throw new Error(`fixture project not created: ${result.reason}`);
  }
}

export function writeCronJobs(dataDir: string, project: string, jobs: ReadonlyArray<{ name: string; message: string }>): void {
  const file = dataLayout(dataDir).projectState(project).cronFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = {
    version: 2,
    jobs: jobs.map((job, i) => ({
      id: `cron:${project}-${i}`,
      name: job.name,
      schedule: { kind: "cron", expr: "0 9 * * *" },
      message: job.message,
      sessionKey: `agent:main:${project}:cron`,
    })),
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
}

export function writeBrokenCron(dataDir: string, project: string): string {
  const file = dataLayout(dataDir).projectState(project).cronFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  return file;
}

/** Writes `<home>/<relative>` and returns the absolute path. */
export function writeHomeFile(dataDir: string, project: string, relative: string, content: string): string {
  const file = path.join(dataLayout(dataDir).projectHome(project), relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** Every file under `dir` with size, mtime and content — to prove a read-only pass wrote nothing. */
export function fileFingerprint(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        out.push(`${path.relative(dir, full)}|${stat.size}|${stat.mtimeMs}|${fs.readFileSync(full, "utf-8")}`);
      }
    }
  };
  walk(dir);
  return out.sort();
}

/** Writes a shared skill `<userSkillsDir>/<relative>` (T-1202) and returns the absolute path. */
export function writeSharedSkillFile(dataDir: string, relative: string, content: string): string {
  const file = path.join(dataLayout(dataDir).userSkillsDir, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** Writes the config file with the given `cron` block (T-1202) and returns its path. */
export function writeConfigCron(dataDir: string, cron: unknown): string {
  const file = dataLayout(dataDir).configFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ cron }, null, 2)}\n`);
  return file;
}

export function writeBrokenConfig(dataDir: string): string {
  const file = dataLayout(dataDir).configFile;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ not json");
  return file;
}
