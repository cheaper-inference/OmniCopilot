# OmniCopilot agent guide

This file is the source of truth for project rules. Keep tool-specific operating instructions in the corresponding assistant file.

## Quick Start

- Work from the extension root. `package.json` is the extension manifest and `package-lock.json` is the npm lockfile.
- Install, build, lint, test, and packaging commands are **not verified**. The manifest excerpt ends partway through the VS Code command contributions. Read the complete `scripts` block and CI definition before running checks.
- For an extension-host smoke test, use an OmniRoute server you control. Open Copilot Chat, choose **Manage Models… → OmniRoute**, and enable a model. Use **Save & Test** in the connection panel when configuring a server.

## Project overview

OmniCopilot is a TypeScript VS Code extension that exposes the OmniRoute catalog through VS Code's language-model provider API. It also provides a connection panel, status-bar indicator, and commands for configuring coding CLIs.

## Repository map

| Path | Contents |
| --- | --- |
| `package.json`, `src/extension.ts` | Extension contributions and activation entry point. |
| `src/provider.ts`, `src/client.ts`, `src/convert.ts` | Model provider, server client, and conversion code. |
| `src/requestParams.ts`, `src/requestError.ts`, `src/retry.ts` | Request options, error handling, and retry code. |
| `src/catalogFilter.ts`, `src/modelInfo.ts`, `src/reasoning.ts` | Catalog filtering, model metadata, and reasoning options. |
| `src/connection.ts`, `src/panel.ts`, `src/statusBar.ts`, `src/diagnostics.ts` | Connection state, UI, and troubleshooting. |
| `src/agentsWindow.ts`, `src/cliBridge.ts` | Agents window integration and coding CLI configuration. |
| `l10n/`, `package.nls*.json` | Runtime strings and localized manifest strings. |
| `media/walkthrough/`, `assets/` | Onboarding walkthroughs and extension assets. |
| `scripts/`, `esbuild.mjs`, `vitest.config.mts` | Localization utilities, bundling, and test configuration. |
| `test/`, `.github/workflows/` | Tests and CI/publishing definitions. |

## Coding conventions

- Use strict TypeScript. `tsconfig.json` targets ES2022 with Node16 module resolution and checks unused declarations and missing returns.
- For changes to requests or model metadata, trace the contract from the provider to the client. Preserve tool calls, streaming, and capability checks. Send default reasoning effort only for reasoning-capable models and preserve picker overrides.
- Keep Agents window registration opt-in and scoped to its session type. Check the regular chat picker when changing registration.
- Keep localized manifest keys in `package.nls*.json` and runtime strings in `l10n/`. Review the scripts in `scripts/` when adding keys or changing catalogs.
- Read `docs/CATALOG.md` for catalog changes and `docs/PUBLISHING.md` for packaging or publishing changes.

## Testing

- Vitest configuration and `test/*.test.ts` are present. Start with the tests for the module you changed. Use `test/vscode.mock.ts` to cover VS Code API interactions.
- For connection changes, cover URL changes, global and workspace credentials, and the refresh path. For text changes, inspect `test/l10n.test.ts` and `test/l10nLib.test.ts`.
- The smoke test covers extension-host behavior that mocks cannot exercise. Check the connection panel and model picker after provider or onboarding changes.
- `.github/workflows/ci.yml` is listed. Job commands and required checks are **not verified** in the bundle.

## Environment and security

- `package.json` declares `engines.vscode` as `^1.104.0`. The README documents newer VS Code versions for specific features, including the reasoning picker. Check compatibility for the API surface your change uses.
- Read the server URL from user settings, including the user settings of a remote window. Preserve the rule that workspace settings cannot redirect requests.
- Store server keys in VS Code SecretStorage. Preserve separate workspace and global keys, server approval per key, and confirmation before passing a workspace key to a coding CLI.
- Never commit live `.env` files, API keys, publishing tokens, or other credentials. Keep them out of logs, fixtures, settings, and VSIX contents.

## Git workflow and hard rules

- Start each development task in its own Git worktree on a dedicated branch. Confirm the base with the operator and keep the shared checkout on its existing branch.
- Never use `git stash`, `git stash pop`, `git reset --hard`, or `git push --force`. Use `git show <base>:<path>` or `git diff <base> -- <path>` to compare with the base.
- Preserve other sessions' changes and worktrees. Stage only files that belong to the task and run the applicable checks with hooks enabled.
- Keep commit messages free of AI attribution, including AI `Co-Authored-By` trailers and “Generated with” footers.
- Confirm the base tip is green in CI before opening a PR. Run the checks required by CI on the task branch and report checks blocked by an inherited failure.
- At the end of development, commit all task changes and push the task branch to the remote within the task's authorization. Verify that the remote branch contains the final commit and that the worktree is clean. Then run `git worktree remove` on your completed worktree.
- Keep the worktree if validation, publishing, or remote confirmation is pending. Report the pending step.
