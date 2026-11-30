# Publishing OmniCopilot

Two stores, two accounts, two CLIs. Both consume the same `.vsix` produced by `npm run package`
/ `npm run vsix` — there is no store-specific build.

| Store | Who's it for | CLI | Account |
| --- | --- | --- | --- |
| **VS Code Marketplace** | VS Code stable & Insiders | [`@vscode/vsce`](https://www.npmjs.com/package/@vscode/vsce) | Azure DevOps (Microsoft) |
| **Open VSX Registry** | Cursor, Windsurf, VSCodium, Theia, code-server, Gitpod, Antigravity, Kiro, IBM Bob | [`ovsx`](https://www.npmjs.com/package/ovsx) | Eclipse Foundation |

Microsoft's terms forbid other products from consuming the Marketplace or redistributing its
`.vsix` files — that's why forks default to Open VSX instead. Publish to **both** or users on
non-Microsoft VS Code forks never see the extension.

---

## 0. The usual way: the `Publish` workflow

`.github/workflows/publish.yml` publishes one tagged version to both stores and attaches the same
`.vsix` to the GitHub release. It is started by hand, from the tag:

1. Bump `version` in `package.json` and `package-lock.json`, add the `CHANGELOG.md` entry, merge.
2. Tag the merged commit and push the tag:
   `git tag -a vX.Y.Z <commit> -m "X.Y.Z" && git push origin vX.Y.Z`.
3. GitHub → **Actions** → **Publish** → **Run workflow** → *Use workflow from* → **Tags** →
   `vX.Y.Z`.

The workflow has two jobs. The first holds no publishing rights: it refuses anything that is not
a `vX.Y.Z` tag on `main`, checks that the tag is the version in `package.json` and that
`CHANGELOG.md` has a section headed exactly `## X.Y.Z`, runs the same checks as CI, and packages
once. The second publishes that package to the Marketplace and to Open VSX, in that order, and
creates the GitHub release with the notes of that version.

Nothing is published when the Open VSX token is missing or the Marketplace step fails. Both
publish steps skip a version that is already in the store, so a run that stopped half way can be
finished: fix what stopped it, then use **Re-run failed jobs** on that run. That publishes the
package the run already built, to the store that was left out.

### One-time setup

**Marketplace: Trusted Publishing, no token.** The workflow signs in with GitHub OIDC
(`vsce publish --oidc`), so no Marketplace token is stored anywhere. The Marketplace credential
it receives lasts 15 minutes. The owner of the `CheaperInference` publisher creates the policy once:

1. Open https://marketplace.visualstudio.com/manage, select the `CheaperInference` publisher, then
   **Trusted Publishing**, and expand **Create**.
2. Fill in the fields:

   | Field | Value |
   | --- | --- |
   | Policy name | `Release workflow` |
   | Repository owner | `cheaper-inference` |
   | Repository | `OmniCopilot` |
   | Workflow | `publish.yml` |
   | Environment | `marketplace` |

3. Select **Create**.

The policy exists only on that page, where **Manage** lists each policy with its **Last used** time
and a **Delete** button: `vsce` 4.1 has no command that creates or lists one. While the publisher
has no policy that matches the run, the Marketplace step fails with
`401 Unauthorized: The token could not be exchanged for the specified publisher`.

The **Environment** field is optional on the Marketplace side. Left empty, the policy is not
restricted to an environment, so the tag rule of the `marketplace` environment (below) no longer
decides which runs can publish. When the publisher had one policy of each kind, the Marketplace
used the one with the field empty, so keep only the policy that names the environment.

**The `marketplace` environment: this is what restricts a publish to version tags.** A
manually started workflow runs the workflow file of the ref it is started from, so the tag
check inside the file cannot be the guard: a branch could remove it. Create the environment the
publish job declares and restrict it:

1. Settings → Environments → **New environment**, named `marketplace`.
2. **Deployment branches and tags** → *Selected branches and tags* → add a **tag** rule `v*`,
   and no branch rule.
3. Optional: **Required reviewers**, so that a publish waits for an approval.

**Open VSX: one environment secret.** In that same environment, **Add environment secret**
named `OVSX_PAT`, holding the Open VSX access token (section 2). Keep it in the environment,
not as a repository secret: a run from a branch cannot use the environment, so it cannot read
the token.

**CI as a required check.** `.github/workflows/ci.yml` runs on every pull request, but a red
run does not block a merge until the job `Types, lint, tests, translations, package` is added
as a required status check to the `Protect default branch` ruleset (Settings → Rules).

**Status:** the workflow published its first version, 1.5.3, on 2026-11-29. 1.5.2 was published by
hand (sections 1 and 2): the publisher had no policy yet, and both attempts of its run stopped at
the 401 above. The policy that published 1.5.3 was created with the **Environment** field empty.
On 2026-12-02 it was replaced by the one in the table, and a re-run of the `v1.5.3` publish job
passed with only that policy on the publisher. Such a re-run tests a policy without publishing: the
token is exchanged first, and both publish steps then skip the version that is already in the
stores. `--oidc` needs `@vscode/vsce` 4.x; the workflow runs that version for the publish step only,
and packages with the version in `package-lock.json`. `ovsx` 1.4 also has a `--trusted-publishing`
option; it is not set up here, Open VSX still uses the token.

The sections below are the manual way: what the workflow does, and the fallback if it fails.

---

## 1. VS Code Marketplace (`vsce`)

### One-time setup — Personal Access Token (PAT)

The token is **not** created on the Marketplace management page
(`marketplace.visualstudio.com/manage/...`) — that page has no token screen. It lives on a
separate site:

1. Go to **https://dev.azure.com** and sign in with the account that owns the `CheaperInference`
   publisher.
2. User settings (gear icon, top right) → **Personal access tokens** → **+ New Token**.
3. **Organization: "All accessible organizations"** — this is not optional. A token scoped to a
   single org returns `401` on publish even though it looks valid everywhere else.
4. **Show all scopes** → **Marketplace → Manage** → Create. Copy it now; it is shown once.
5. First time on Azure DevOps? It asks you to create an *organization* before issuing tokens —
   any name works, it's unrelated to the publisher.

Global Azure DevOps PATs **retire on 2026-12-01**, according to the
[VS Code publishing guide](https://code.visualstudio.com/api/working-with-extensions/publishing-extension)
as read on 2026-11-23. A postponement to 2027-01-27 has been reported, but that guide did not
show it, so plan for December. After the retirement this manual way stops working for the
Marketplace: use the `Publish` workflow (section 0). The guide documents
`vsce publish --azure-credential` for Azure Pipelines with a managed identity, not for GitHub
Actions.

### Publish

```bash
npx vsce login CheaperInference   # interactive: pastes the PAT into the OS keychain, once
npx vsce publish               # bumps nothing — publishes package.json's current version
```

Or non-interactively (CI, or handing a token to an agent): `VSCE_PAT=<token> npx vsce publish`.
Prefer `vsce login` when a human is present — the token then never appears in a chat/log
transcript. If a token *did* travel through a chat or CI log, rotate it on dev.azure.com after
publishing.

Sanity-check a token before publishing: `npx vsce verify-pat CheaperInference`.

### Verifying the publish landed

**The extension's own page (`marketplace.visualstudio.com/items?itemName=...`) can 404 for a
few minutes after a successful publish** — that's CDN propagation, not a failure. To confirm
immediately, hit the gallery API directly:

```bash
curl -s -X POST "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json;api-version=7.2-preview.1" \
  -d '{"filters":[{"criteria":[{"filterType":7,"value":"CheaperInference.omnicopilot"}],"pageSize":1,"pageNumber":1}],"flags":914}'
```

`filterType: 7` means "look up by extension id".

**Careful: that endpoint caches too.** After the 1.0.1 publish it kept answering `1.0.0`
for well over ten minutes while the release was already live. The authoritative check is

```bash
npx vsce show CheaperInference.omnicopilot     # lists every published version
```

and the definitive one is fetching the artifact itself — a `200` here means the version
exists on the CDN, whatever any page or query says:

```bash
curl -sIL -o /dev/null -w '%{http_code}\n' \
  https://marketplace.visualstudio.com/_apis/public/gallery/publishers/CheaperInference/vsextensions/omnicopilot/<version>/vspackage
```

Do not re-publish because a page still shows the old version — you will only get
"already exists". Open VSX, by contrast, reflected the new version in about a minute.

---

## 2. Open VSX Registry (`ovsx`)

Open VSX stays on the `diegosouzapw` namespace (`diegosouzapw/omnicopilot`). The Publish workflow
publishes a second package there, `omnicopilot-X.Y.Z-openvsx.vsix`, with the publisher
`diegosouzapw`.

### One-time setup — namespace + token

1. Create an account at **https://open-vsx.org** (GitHub login) if you don't have one.
2. Generate an access token from your Open VSX profile → **Access Tokens**.
3. Claim the namespace once: `npx ovsx create-namespace diegosouzapw -p <token>`.

### ⚠️ Publisher Agreement — required before ANY version becomes visible

> **Status: signed** (2026-08-17). Signing it retroactively activated the 1.0.0
> that had been published-but-invisible, so this is a one-time step — later
> releases publish normally. Kept here because the failure mode is silent and
> the error message does not mention the agreement.

`ovsx publish` can report `🚀 Published diegosouzapw.omnicopilot v1.0.0` and still leave the
extension **invisible** on the registry. Re-running the publish then fails with:

```
Error: Extension diegosouzapw.omnicopilot 1.0.0 is already published, but currently
isn't active and therefore not visible.
```

This means the publisher has not signed the **Eclipse Foundation Open VSX Publisher
Agreement** — a one-time, browser-only step; it cannot be done via the CLI or a token:

1. Log in at **https://open-vsx.org** with GitHub.
2. Profile menu → **"Log in with Eclipse"** — connects (or creates) an Eclipse Foundation
   account.
3. Back on the Open VSX profile page, a **"Show Publisher Agreement"** button appears. Read it
   and click **Agree**.
4. The already-published version activates automatically — no need to `ovsx publish` again.

### Publish

```bash
npx ovsx publish -p <token>     # same .vsix pipeline as vsce; runs vscode:prepublish first
```

### Verifying the publish landed

```bash
curl -s "https://open-vsx.org/api/diegosouzapw/omnicopilot"
```

`{"error":"Extension not found: ..."}` means either it hasn't propagated yet (rare — Open VSX
indexes fast) or, far more likely if you just got the "already published, but ... isn't active"
error, that the Publisher Agreement above hasn't been signed yet.

---

## 3. After both stores are live

- **Regenerate and swap the GitHub release asset** so the `.vsix` people download from
  `github.com/cheaper-inference/OmniCopilot/releases` matches what's on both stores:

  ```bash
  npx vsce package -o omnicopilot-<version>.vsix
  gh release upload v<version> omnicopilot-<version>.vsix --clobber
  gh release delete-asset v<version> <old-asset-name> --yes   # if the filename changed
  ```

- Bump `package.json` `version`, add a `CHANGELOG.md` entry, tag (`git tag v<version>`), commit
  and push **before** running either publish command — both CLIs publish whatever version is
  currently in `package.json`.
- Marketplace and Open VSX are independent registries with independent version state; a
  `vsce publish` does not touch Open VSX and vice versa. Re-run both for every release.
