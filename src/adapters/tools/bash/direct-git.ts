/**
 * adapters/tools/bash/direct-git.ts
 *
 * Puts the folder of the real `git` into a shell's `PATH`, right before `/usr/bin` (why: `platform/process/
 * developer-tools.ts`). Only `/usr/bin` is stepped in front of, so a `git` the user placed earlier still wins, and every
 * other entry stays as written, empty and relative ones included.
 *
 * The same rule twice, because the two shells learn their `PATH` at different times: a one-off shell runs on the value it
 * is given, while a login shell's profile rebuilds `PATH` and would move the folder behind `/usr/bin`, so there the shell
 * itself has to do it once the profile has run. `test/adapters/tools/bash/direct-git.test.ts` holds both to one table.
 */
const STAND_IN_DIR = "/usr/bin";

/** `searchPath` with `gitDir` before its first `/usr/bin`; unchanged when there is none, or `gitDir` already precedes it. */
export function withDirectGit(searchPath: string, gitDir: string): string {
  const entries = searchPath.split(":");
  const at = entries.indexOf(STAND_IN_DIR);
  if (at === -1 || entries.slice(0, at).includes(gitDir)) return searchPath;
  return [...entries.slice(0, at), gitDir, ...entries.slice(at)].join(":");
}

/** The same step as a bash script (3.2, the macOS one) that prints nothing and leaves no variable behind. */
export function directGitScript(gitDir: string): string {
  const quoted = `'${gitDir.replaceAll("'", `'\\''`)}'`;
  return [
    `__sponge_g=${quoted}`,
    `__sponge_p=":$PATH:"`,
    `__sponge_b="\${__sponge_p%%:${STAND_IN_DIR}:*}"`,
    `if [ "$__sponge_b" != "$__sponge_p" ]; then`,
    `  case "$__sponge_b:" in`,
    `    *":$__sponge_g:"*) ;;`,
    `    *) __sponge_p="$__sponge_b:$__sponge_g:${STAND_IN_DIR}:\${__sponge_p#*:${STAND_IN_DIR}:}"`,
    `       __sponge_p="\${__sponge_p#:}"; PATH="\${__sponge_p%:}" ;;`,
    `  esac`,
    `fi`,
    `unset __sponge_g __sponge_p __sponge_b`,
  ].join("\n");
}
