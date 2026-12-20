# Changelog

All notable changes to this project are documented in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).
While the version is `0.x`, breaking changes and new features bump the minor version and fixes bump the patch version.

## [Unreleased]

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
