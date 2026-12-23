---
name: release
description: Release aemdm from main and verify the GitHub Actions trusted-publishing workflow and npm registry.
argument-hint: "<major|minor|patch>"
allowed-tools: Bash(git *) Bash(gh *) Bash(node *) Bash(npm version *) Bash(npm view *) Bash(npm config *) Bash(npm run *) Bash(npm test *) Read Edit Grep Glob
---

# Release

Release a new version of `aemdm` from the merged `main` branch. `$ARGUMENTS` must be `major`, `minor`, or `patch`. If it is missing or invalid, ask the user which bump to use.

## Safeguards

- A request to release authorizes the release, but do not include uncommitted changes or unmerged PRs unless the user explicitly agrees. Never silently commit, stash, discard, or overwrite their work.
- Inspect staged, unstaged, and untracked files. Stop and ask how to handle tracked changes or existing staged changes. Leave unrelated untracked files alone, and check that none would enter the npm package.
- Confirm `gh` is signed in to the intended GitHub account and that Git pushes authenticate as an account with access to the repository. Do not print credentials or change global credential settings without permission. If authentication fails, report it and complete the appropriate sign-in; do not assume the active `gh` account is also Git's credential.
- Stop on errors. Never force-push, move an existing tag, repeat a successful publish, or assume a network error means a version is unpublished. Do not publish manually with an npm token: the GitHub release triggers trusted publishing.
- The publish workflow installs `npm@latest`, so its npm version can change. Review install warnings and failures for npm 12's dependency-script, Git, and remote-URL restrictions; do not blanket-allow scripts or sources to make a release pass.

## 1. Check the release source

1. Run `git status --short`, `git branch --show-current`, `git remote -v`, and `gh auth status`. Check the most recent merged changes and the latest GitHub release.
2. Release from the repository's `main` branch at the intended merged commit. Fetch and compare against `origin/main`; if it is behind, diverged, or otherwise unexpected, stop and resolve with the user rather than overwriting work. Check the version and lockfile agree.
3. Read `package.json` and compute the requested semver bump. The CLI reads its version from `package.json`; it does not have a separate hard-coded version to edit. `README.md` needs a change only if it actually contains an obsolete version reference.
4. Check whether the proposed `vX.Y.Z` tag, GitHub release, or npm package version already exists. Investigate any existing or pending release instead of overwriting or publishing it again. Distinguish an npm 404 from authentication, connectivity, or registry errors.

## 2. Bump and validate

1. Update `package.json` and `package-lock.json` together, for example with `npm version X.Y.Z --no-git-tag-version` using the calculated version. Review the diff: the root package versions must agree, and unrelated dependency or user changes must not be included.
2. Run:
   ```bash
   npm run lint
   npm run build
   npm test
   npm run pack:check
   ```
   Stop if any check fails. Inspect the dry-run package contents, especially if there are untracked files. Do not include secrets, local config, or unrelated files.
3. Review the exact release diff and stage only the intended version files. Commit as `Bump version to X.Y.Z`, then push `main`. If a push is rejected, report it and resolve the authentication or branch issue without force-pushing.
4. Verify the pushed commit is the intended commit on `origin/main`. Find its CI run with `gh run list --workflow ci.yml --commit <full-commit-sha>` and wait for it with `gh run watch <run-id> --exit-status`. Confirm all CI jobs passed before creating the release.

## 3. Publish the GitHub release

1. Prepare concise release notes from the merged changes. Review them for sensitive information, environment identifiers, and credentials; call out meaningful behavior changes.
2. After confirming the tag does not exist, create the release targeting the exact pushed commit. Replace all placeholders with the reviewed values:
   ```bash
   gh release create vX.Y.Z --target <full-commit-sha> --title vX.Y.Z --notes '<reviewed release notes>'
   ```
   GitHub creates the tag at that commit if it does not already exist. Do not create a second release or tag if the result is uncertain; check GitHub first.
3. The published GitHub release triggers `.github/workflows/publish.yml`. It uses npm trusted publishing (OIDC), the `npm` environment, and provenance. Locate the `publish.yml` run for this release tag and commit, and wait with `gh run watch <run-id> --exit-status`. If it fails, is cancelled, or requires approval, report the actual state and investigate before taking further action.

## 4. Verify npm and report

1. A successful workflow is not by itself proof that the package is available. Query the public registry, for example:
   ```bash
   npm view aemdm@X.Y.Z version --prefer-online
   npm view aemdm dist-tags --json --prefer-online
   ```
   Confirm the version exists and the `latest` tag points to it. npm can accept a publish while processing it for several minutes. Wait and recheck for a reasonable bounded period; if it is still unavailable, report it as pending, not published and installable. Do not republish just because propagation is delayed.
2. If an install or `npx` check selects an older version or rejects the new one, inspect `npm config get min-release-age`. A local release-age policy can delay installation even when the registry has the version; do not change the user's npm configuration without permission.
3. Report the GitHub release URL, version, CI and publishing workflow results, and verified npm availability. If anything is pending or failed, say exactly what remains. Leave unrelated work untouched.
