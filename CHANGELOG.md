# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).
While the version is `0.x`, breaking changes and major features bump the minor version (`0.1.x` to `0.2.0`); small features and fixes bump the patch version (`0.1.1` to `0.1.2`).

## [0.3.0] - 2026-12-31

### Added
- Send files in Telegram direct chats — the agent reads PDFs, images and text files, and can reopen them for 7 days.
- Drag and drop photos into `sponge chat`.
- The agent can open PDF and image files on your computer.
- See and change the default model with `/model` in Telegram direct chats.

### Fixed
- You are told when a fallback model answers and when your own model is back.
- `sponge chat` keeps what you are typing when an approval window opens or you press ↓.

### Changed
- File tools now need macOS 15.2 or later.

### Removed
- `sponge security audit`: the old flag name `--fix` no longer does anything — use `--how-to-fix`.

### Security
- `sponge setup` moves API keys and the Telegram token out of the config file into the macOS keychain (or a separate file) — if you go back to an older version afterwards, enter them again.
- File tools and file sending refuse a path that was swapped for a link after it was checked.

## [0.2.0] - 2026-12-28

### Added
- Photo understanding in Telegram direct chats.
- Turn built-in skills on and off, with a short description for each.
- Gemini on Google's current SDK.

### Fixed
- Stop and timeouts now end everything a shell started.
- Smoother CLI: no flicker, whole-emoji editing, command output preview.

### Changed
- `sponge security audit`: clearer severity levels, and `--fix` is now `--how-to-fix`.
- macOS: the agent's shell can no longer use unix sockets — run Docker from your own terminal.

### Security
- Stronger sandbox against cache tampering — if you run sponge as a service, run `sponge gateway install` again.
- API keys are kept away from helper programs and masked in logs.
- Forwarded Telegram messages are never treated as your commands.

## [0.1.3] - 2026-12-23

### Added
- Shorter chat answers and scheduled results that start with the answer.

### Fixed
- `sponge chat` no longer repeats long content in the scrollback or erases your earlier shell output.
- Pasting long or multi-line text into `sponge chat` works, and one Ctrl+C exits.
- One-time schedules wait for your site approval instead of being refused.
- Long tool results are no longer lost: Claude Code models read them in full, and command errors are remembered in later turns.
- Slow Chrome starts no longer fail, and a Gateway stopped during startup stays stopped.

### Changed
- Scheduled runs send only their last 5 runs to the model, which uses fewer tokens.

## [0.1.2] - 2026-12-22

### Added
- When you schedule a job that needs a site you have not permanently approved, sponge asks for that approval right away.
- `sponge gateway status` shows the Gateway's state with a character face next to the key status lines.
- Anthropic API calls log their token usage, including cache reads and writes, to `gateway.log`.

### Fixed
- Long answers are no longer cut at 8,192 tokens on Anthropic models; the limit is now the model's own maximum.
- When an answer is cut because the conversation is full, sponge compacts it right away and you only need to say "continue".
- Claude replies that mix thinking and text no longer fail with a 400 error after a tool call.
- `/compact`, background tasks and `status` use the same default model as your chat, and `/model` changes apply to them without a restart.
- Shell commands you allow once return promptly at the time limit, and on macOS everything they started is stopped.
- Model versions such as 5.10 are recognized as newer than 5.9.
- Schedule checks explain more clearly which sites will be blocked and why, including sites opened in a logged-in window.
- The agent no longer says a profile update is waiting for approval when it has already been saved.
- `browser_responses` lists only the responses received by the current page.
- `/project` help now says that `delete` without a name lets you choose a project.

### Changed
- The built-in `opus` and `sonnet` aliases and fallback models now point to Claude 5.6.
- `/model` refreshes the model lists of remote providers and shows only the two latest versions of each Claude family.
- The terminal interface now runs on Ink 8 and opens without waiting for keyboard detection.
- Telegram connection errors are logged with their underlying cause, and a single failure after waking from sleep is no longer a warning.
- The README now says that sponge is for macOS and that Windows has not been tested.

## [0.1.1] - 2026-12-20

### Added
- `sponge setup` checks your API key as you enter it.
- `sponge --version` prints the installed version.

### Changed
- Clearer messages for wrong API keys and expired logins, and clearer `sponge setup` and `sponge doctor` text.

### Fixed
- Outdated models after switching providers, and OpenAI chats being compacted too early.
- API keys are masked more reliably, including Google's new `AQ.` format.

## [0.1.0] - 2026-12-19

### Added
- Initial release.
