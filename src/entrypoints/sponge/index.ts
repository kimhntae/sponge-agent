import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { needsSetup } from '../../platform/config/wizard-config-store.js';
import { getDefaultConfigPath, getDefaultDataLayout } from '../../platform/config/default-paths.js';
import { openStoredSecrets } from '../../platform/secrets/open-stored-secrets.js';
import { KEYCHAIN_ATTENDED_TIMEOUT_MS, KEYCHAIN_TIMEOUT_MS, securityCommand } from '../../platform/secrets/keychain-store.js';
import { secretText } from '../../core/secrets/secret-text.js';
import { setupBlockedByConfig } from '../../platform/config/config-file.js';
import { tsLaunch } from '../../platform/process/ts-launch.js';
import { resolveLocale } from '../../core/locale/resolve-locale.js';
import { loadLocale } from '../../platform/locale/os-locale.js';
import { spongeText } from './sponge-text.js';
import { withFirstMessage } from '../cli/first-message.js';
import { withConnectNotices } from '../cli/connect-notices.js';
import { withFirstChat } from '../cli/first-chat.js';
import type { ChatConnectNotice } from '../../contracts/channels/chat-connect-notices.js';
import { isVersionFlag } from './commands/version.js';
import { FIRST_PROJECT_BLOCKED, FIRST_PROJECT_CANCELLED } from './commands/first-project.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const [,, command = 'help', ...rest] = process.argv;

// The commands `sponge` runs. One added here is covered by `--help` with no more work.
const COMMANDS: ReadonlyMap<string, () => Promise<void>> = new Map([
  ['chat', runChat],
  ['setup', runSetup],
  ['secret', runSecret],
  ['security', runSecurity],
  ['project', runProject],
  ['gateway', runGateway],
  ['doctor', runDoctor],
  ['--version', runVersion],
  ['-v', runVersion],
]);
const HELP_WORDS: readonly string[] = ['help', '--help', '-h'];

// Asking how a command works must not run it (T-2317): `--help` or `-h` anywhere after a known command shows its usage.
// Only the exact word counts, so a quoted description that merely contains it is still a description.
const helpAsked = COMMANDS.has(command) && rest.some((arg) => arg === '--help' || arg === '-h');

// The display language is settled once here, before any output — the help text included. It never throws:
// a missing or broken config falls back to the OS locale.
// `--version` prints no copy, so it takes the neutral default without touching the config or the OS.
const { locale } = isVersionFlag(command) && !helpAsked
  ? { locale: resolveLocale(undefined, undefined) }
  : await loadLocale(getDefaultConfigPath());
const text = spongeText(locale);

const run = COMMANDS.get(command);
if (helpAsked) {
  printUsage(command);
} else if (run !== undefined) {
  await run();
} else if (HELP_WORDS.includes(command)) {
  printHelp();
} else {
  process.stderr.write(text.entry.unknownCommand(command));
  printHelp(process.stderr);
  process.exitCode = 1;
}

/** The commands with a usage of their own show it; every other one is described by the general help. */
function printUsage(name: string): void {
  if (name === 'gateway') process.stdout.write(text.gateway.usage);
  else if (name === 'project') process.stdout.write(text.project.usage);
  else if (name === 'secret') process.stdout.write(secretText(locale).usage);
  else printHelp();
}

async function runVersion(): Promise<void> {
  const { runVersionCommand } = await import('./commands/version.js');
  const { packageRootOf, readBuildIdentity } = await import('../../platform/identity/build-identity.js');
  const { SPONGE_VERSION } = await import('../../contracts/gateway/client-hello.js');
  process.exitCode = await runVersionCommand({
    readIdentity: () => readBuildIdentity({ packageRoot: packageRootOf(), version: SPONGE_VERSION }),
    packageVersion: SPONGE_VERSION,
    stdout: (out) => process.stdout.write(out),
  });
}

async function runGateway(): Promise<void> {
  const { runGatewayCommand } = await import('./commands/gateway.js');
  await runGatewayCommand(process.argv.slice(3), locale);
}

async function runProject(): Promise<void> {
  const { runProjectNew } = await import('./commands/project.js');
  const code = await runProjectNew(process.argv.slice(3), {
    ...(await projectCreateDeps()),
    stdout: (text) => process.stdout.write(text),
  });
  if (code !== 0) process.exitCode = code;
}

/**
 * What creating a project needs (`commands/project.ts`): the Gateway startup deps and the `project.new` RPC.
 * Shared by `sponge project new` and the first-project flow of `sponge chat` — both create through the Gateway.
 */
async function projectCreateDeps(): Promise<import('./commands/project.js').ProjectCreateDeps> {
  const { gatewayOneShotRequest } = await import('../../adapters/channels/cli/gateway-rpc.js');
  const { createRealGatewayDeps, gatewayWsUrl } = await import('./commands/gateway.js');
  const { SinkStructuredLogger } = await import('../../platform/observability/structured-logger.js');
  const { StderrLogSink } = await import('../../platform/observability/stderr-log-sink.js');
  // Short-lived and keeps no log file: warnings (e.g. a dropped RPC frame) go to stderr only.
  const logger = new SinkStructuredLogger({ sink: new StderrLogSink({ write: (line) => process.stderr.write(line) }) });
  return {
    gateway: createRealGatewayDeps(locale),
    // The Gateway is the sole registry writer and hands the project to the system job queue right away
    // (WARN-01·02). A one-shot probe connection: its drop must not read as "CLI left" and stop the Gateway.
    submitViaGateway: async (params) => {
      const payload = await gatewayOneShotRequest(
        gatewayWsUrl(),
        'project.new',
        {
          name: params.name,
          ...(params.purpose ? { purpose: params.purpose } : {}),
        },
        { probe: true, logger },
      );
      return typeof payload['current'] === 'string' ? payload['current'] : params.name;
    },
    stderr: (text) => process.stderr.write(text),
  };
}

async function runSetup(): Promise<void> {
  const { runSetupWizard } = await import(
    '../../adapters/channels/cli/setup-wizard.js'
  );
  const { runSetupCommand, setupBlockedBySecrets } = await import('./commands/setup.js');
  const { createSetupGatewayPort } = await import('./commands/setup-gateway.js');
  const { createSetupSkillList } = await import('./commands/setup-skills.js');
  const { createRealGatewayDeps } = await import('./commands/gateway.js');
  const { checkProviderKey, getLiveModelCandidates } = await import('../../app/bootstrap/model-selection.js');
  // The wizard's one channel slot is Telegram: its config section and its owner-claim bot come from the channel.
  const { telegramSetupDescriptor } = await import('../../adapters/channels/telegram/setup-descriptor.js');
  const { createTelegramClaimBot } = await import('../../adapters/channels/telegram/claim-bot.js');
  const { openSetup } = await import('../../platform/config/save-setup.js');
  // The user is at the terminal, so a keychain prompt may take as long as typing a password.
  const stored = openStoredSecrets({ layout: getDefaultDataLayout(), runSecurity: securityCommand(KEYCHAIN_ATTENDED_TIMEOUT_MS) });
  const code = await runSetupCommand({
    gateway: createSetupGatewayPort(createRealGatewayDeps(locale)),
    runWizard: (options) =>
      runSetupWizard({
        ...options,
        openSetup: (configPath) => openSetup({ configPath, stored, platform: process.platform }),
        fetchLiveModels: getLiveModelCandidates,
        checkProviderKey,
        listBuiltinSkills: createSetupSkillList(getDefaultConfigPath()),
        channelSetup: telegramSetupDescriptor,
        createClaimBot: createTelegramClaimBot,
        randomBytes,
      }),
    stderr: (text) => process.stderr.write(text),
    blockedByConfig: () => setupBlockedByConfig(getDefaultConfigPath(), locale),
    blockedBySecrets: () => setupBlockedBySecrets(stored, locale),
    text: text.setup,
    gatewayText: text.gateway,
  });
  if (code !== 0) process.exitCode = code;
}

async function runChat(): Promise<void> {
  // A key in the secret store makes a finished setup too; nothing is asked of it while the config alone does.
  const stored = openStoredSecrets({ layout: getDefaultDataLayout(), runSecurity: securityCommand(KEYCHAIN_TIMEOUT_MS) });
  if (await needsSetup(getDefaultConfigPath(), stored)) {
    // With a broken config, neither the wizard nor the Gateway starts — only show guidance and exit. (A config a
    // newer build wrote never gets here: `needsSetup` does not read it as unfinished, so chat goes on without the wizard.)
    const blocked = await setupBlockedByConfig(getDefaultConfigPath(), locale);
    if (blocked !== undefined) {
      process.stderr.write(`[sponge] ${blocked}\n`);
      process.exitCode = 1;
      return;
    }
    process.stderr.write(text.entry.setupNeeded);
    await runSetup();
    // A wizard that saved nothing (no terminal, cancelled, failed) has already said why: no first project, no Gateway.
    // Asked of the config again, not of the exit code — a saved config whose run mode failed to apply also ends
    // non-zero, and chat goes on with that one.
    if (await needsSetup(getDefaultConfigPath(), stored)) {
      process.exitCode = 1;
      return;
    }
    process.stderr.write('\n');
  }

  // What the first-project questions warned about is printed with the questions and drawn again on the chat screen
  // (T-1846); `printed` keeps the CLI's stderr fallback from writing it a second time (T-1849).
  const firstProjectNotices: ChatConnectNotice[] = [];
  // No project yet means this is the first chat on this machine: the chat screen's character greets (T-2097).
  let firstChat = false;
  const firstProject = await maybeFirstProjectChoice((line) => {
    process.stderr.write(line);
    firstProjectNotices.push({ text: line.trimEnd(), severity: 'warning', printed: true });
  }, () => {
    firstChat = true;
  });
  // Ctrl+C or Ctrl+D at a first-project question: the user stopped, so no Gateway and no chat. Exit code 0, the same
  // as Ctrl+C on the chat screen (T-1903).
  if (firstProject === FIRST_PROJECT_CANCELLED) return;
  // The Gateway cannot be observed from this shell and the first-project step already said so; the chat would start the
  // same Gateway and say it again (T-1968). Exit code 1, as `sponge chat` does for the same notice.
  if (firstProject === FIRST_PROJECT_BLOCKED) {
    process.exitCode = 1;
    return;
  }
  const childEnv = withFirstChat(await firstMessageEnv(firstProject), firstChat);

  const { runChatFlow } = await import('./commands/chat.js');
  const { createRealGatewayDeps } = await import('./commands/gateway.js');
  const { runChatCli } = await import('./commands/chat-cli.js');

  process.on('SIGINT', () => process.exit(0));
  process.on('SIGTERM', () => process.exit(0));

  process.exitCode = await runChatFlow({
    gateway: createRealGatewayDeps(locale),
    earlierNotices: firstProjectNotices,
    runCli: (notices) =>
      runChatCli(
        () => {
          const launch = tsLaunch(path.join(__dirname, '../cli/index.ts'), withConnectNotices(childEnv, notices));
          return spawn(process.execPath, launch.args, {
            stdio: 'inherit',
            env: launch.env,
          });
        },
        { notices, stderr: (line) => process.stderr.write(line), text: text.chat.cliStartFailed },
      ),
    stderr: (text) => process.stderr.write(text),
  });
}

/**
 * The env of the CLI child: `process.env`, plus the first-run message (the same text `/project new` sends,
 * `prompts/project-kickoff.md`) when the "proper" first-project path just created a project.
 */
async function firstMessageEnv(project: string | null): Promise<NodeJS.ProcessEnv> {
  if (project === null) return process.env;
  const { loadPromptTemplates } = await import('../../platform/prompts/loader.js');
  const { renderProjectKickoff } = await import('../../core/projects/kickoff.js');
  return withFirstMessage({
    env: process.env,
    project,
    render: (name) => renderProjectKickoff(loadPromptTemplates(path.join(__dirname, '../../../prompts')).projectKickoff, name),
    warn: (line) => process.stderr.write(line),
  });
}

/**
 * Wiring for the first-project fork (`commands/first-project.ts`): the terminal, the project store (read only —
 * whether any project exists), the output, and creation through the Gateway.
 */
async function maybeFirstProjectChoice(
  warn: (line: string) => void,
  onNoProjects: () => void,
): Promise<string | null | typeof FIRST_PROJECT_CANCELLED | typeof FIRST_PROJECT_BLOCKED> {
  const interactive = process.stdin.isTTY === true && process.stdout.isTTY === true;
  if (!interactive) return null;
  const { ProjectStore } = await import('../../platform/projects/store.js');
  const { getDefaultDataDir } = await import('../../platform/config/default-paths.js');
  const { runFirstProjectChoice } = await import('./commands/first-project.js');
  const { createProjectViaGateway } = await import('./commands/project.js');
  const { dataLayout } = await import('../../core/config/data-layout.js');
  const dataDir = getDefaultDataDir();
  const store = new ProjectStore({ dataDir, locale });
  return runFirstProjectChoice({
    interactive,
    projectNames: () => {
      const names = store.listProjectNames();
      if (names.ok && names.value.length === 0) onNoProjects();
      return names;
    },
    registryFile: dataLayout(dataDir).projectRegistryFile,
    openPrompt: async () => {
      // If the setup wizard (ink) ran just before, stdin is left unref'd; left as is, the question
      // cannot hold the process and it exits before an answer arrives (exit code 13). Restore the ref first.
      process.stdin.ref();
      const { openLinePrompt } = await import('./line-prompt.js');
      return openLinePrompt({ input: process.stdin, output: process.stdout });
    },
    out: (line) => process.stdout.write(line),
    err: warn,
    createProject: async (name) => createProjectViaGateway(await projectCreateDeps(), { name }),
    text: text.entry,
  });
}

async function runSecret(): Promise<void> {
  const { runSecretCommand } = await import('./commands/secret.js');
  const { findSecretDependents } = await import('./commands/secret-dependents.js');
  const { readMaskedLine } = await import('./masked-input.js');
  const { openLinePrompt } = await import('./line-prompt.js');
  const { SecretSources } = await import('../../platform/config/secret-sources.js');
  const { readConfigSnapshot } = await import('../../platform/config/config-file.js');
  const { readDefaultModel } = await import('../../contracts/config/config-readers.js');
  const { mergeAliases } = await import('../../platform/config/model-alias.js');
  const { parseSecretStoreSetting } = await import('../../contracts/config/secrets-config.js');
  const layout = getDefaultDataLayout();
  const { raw: config } = await readConfigSnapshot(layout.configFile);
  const stored = openStoredSecrets({ layout, runSecurity: securityCommand(KEYCHAIN_ATTENDED_TIMEOUT_MS) });
  process.exitCode = await runSecretCommand(process.argv.slice(3), {
    locale,
    stored,
    sources: new SecretSources(config, stored),
    place: parseSecretStoreSetting(config, process.platform).place,
    configPath: layout.configFile,
    valuesFile: layout.secretValuesFile,
    interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
    askHidden: (prompt) => readMaskedLine({ input: process.stdin, output: process.stdout }, prompt),
    ask: async (question) => {
      const prompt = openLinePrompt({ input: process.stdin, output: process.stdout });
      try {
        return await prompt.question(question);
      } finally {
        prompt.close();
      }
    },
    dependents: (secret) => findSecretDependents(secret, { layout, defaultModel: readDefaultModel(config), aliases: mergeAliases(config) }),
    stdout: (out) => process.stdout.write(out),
    stderr: (out) => process.stderr.write(out),
  });
}

async function runSecurity(): Promise<void> {
  const { runSecurityAuditCommand } = await import('./commands/security-audit.js');
  await runSecurityAuditCommand(process.argv.slice(3), locale);
}

async function runDoctor(): Promise<void> {
  const { runDoctorCommand } = await import('./commands/doctor.js');
  const { readUserTextSources } = await import('../../platform/doctor/user-text-sources.js');
  const { getDefaultDataDir } = await import('../../platform/config/default-paths.js');
  const { chromeHostInput, locateChrome } = await import('../../platform/browser/chrome-locate.js');
  const { homedir } = await import('node:os');
  const { readConfigEntryIssues } = await import('../../platform/config/wizard-config-store.js');
  const { readConfigSnapshot } = await import('../../platform/config/config-file.js');
  const { collectNewerFormatFiles } = await import('../../platform/config/newer-format-files.js');
  const { dataLayout } = await import('../../core/config/data-layout.js');
  const configPath = getDefaultConfigPath();
  const dataDir = getDefaultDataDir();
  const { raw } = await readConfigSnapshot(configPath);
  // What the running Gateway reports about itself (T-1824) — failed writes live only in its memory. A Gateway older
  // than `notices` reports none; one that cannot be asked (not running, another build) is said so.
  const { createRealGatewayDeps } = await import('./commands/gateway.js');
  const attached = await createRealGatewayDeps(locale).queryStatus();
  process.exitCode = runDoctorCommand({
    dataDir,
    scan: (dataDir) => readUserTextSources(dataDir, locale),
    text: text.doctor,
    stdout: (out) => process.stdout.write(out),
    // The same reading the Gateway logs at start (T-1523).
    configIssues: { file: configPath, issues: await readConfigEntryIssues(configPath) },
    // The same files the Gateway's start notice and `status` name (T-1760).
    newerFormat: collectNewerFormatFiles({ layout: dataLayout(dataDir), config: { path: configPath, raw } }),
    // The same look-up the gateway makes at start (T-046 D13).
    browser: locateChrome(chromeHostInput({ platform: process.platform, homeDir: homedir(), env: process.env })),
    gatewayNotices: attached.kind === "ok" ? (attached.status.notices ?? []) : "unreachable",
  });
}

function printHelp(out: NodeJS.WriteStream = process.stdout): void {
  out.write(text.help(getDefaultConfigPath()));
}
