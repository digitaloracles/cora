# Releasing Cora

How a Cora server release is made, published and rolled out to spaces. This is the single source for the procedure; [`AGENTS.md`](AGENTS.md) points here, and the public [Versioning](https://usecora.space/docs/versioning) page summarizes it for people who run Cora. The native apps (macOS and iOS) follow [`RELEASING.md` in digitaloracles/cora-app](https://github.com/digitaloracles/cora-app/blob/main/RELEASING.md).

## Version numbers

- Semantic versioning, `MAJOR.MINOR.PATCH`. Before 1.0: **minor** = new features or changed behaviour (a minor release may change configuration; the steps go under *Upgrade notes*), **patch** = fixes only. **Major** = a change that needs a newer app or a data migration that cannot run on its own; from 1.0 it also marks a breaking change to the configuration or API.
- The version lives in `package.json` and `package-lock.json`. The tag is the same number with a `v`: `v0.6.0`.
- A published tag is never moved or deleted. A mistake is fixed by the next patch release.
- Everything merged on `main` after the latest tag belongs to the next release.

## What a release is

1. **One Linear issue per release** (team NOT), listing the issues and pull requests it carries. It stays open until the served version is verified.
2. **Release pull request on `main`** that sets the new version (`npm version X.Y.Z --no-git-tag-version`, which updates `package.json` and `package-lock.json`) and adds the matching section to [`CHANGELOG.md`](CHANGELOG.md) for the GitHub Release. Never a release from a branch or from a commit that is not on `main`.
3. **Changelog** in the cora-website repository, in a pull request of the same version: the entry in `cloud/docs/changelog.md` (date of the tag; *New*, *Improved*, *Fixed*, and *Upgrade notes* when a step is needed after updating), the row in its table, and the "current release" line in `cloud/docs/introduction.md`.
4. **Gate**: the tests that cover the release's changes pass on the release commit, run on the agent's own computer and never as the whole suite (owner's rule, 2/12/2026: see [Testing before a merge or deploy](AGENTS.md#testing-before-a-merge-or-deploy)), and the QA gate is passed on a running candidate before the tag.
5. **Tag and GitHub Release**: after the merge, the server release workflow tags that `main` commit as `vX.Y.Z` and publishes a GitHub Release with the bundled server, the changelog entry as its notes and a link to `https://usecora.space/docs/changelog`. The changelog and the documentation go live on usecora.space together with the release.
6. **Rollout** to spaces, only from the tag (see below).
7. **Done** only after the served version is verified on each space that was updated: `version` in `/api/state` equals the tag, `/healthz` answers `ok`, and the journeys the release changed work on the served build.

A hotfix follows the same path as a patch release. Fixes are never deployed to a space as a cherry-pick on top of a release.

## Updating spaces

Every space runs a tagged release. Each space owner chooses in Settings → Updates (NOT-169) how a new release reaches it:

| Mode | What happens |
| --- | --- |
| **Manual** | The owner checks for releases and installs them on request. |
| **Notify** | Settings shows that a new release is available, with its notes. The update runs only when the owner presses **Update**. |
| **Automatic** | The space updates itself in a nightly window, when no turn is running. |

A space whose updates need the owner's explicit approval uses **Notify**. Local spaces created by the macOS app are updated together with the app.

**Update now** starts at the next updater tick, including when agents are working. Active turns
are interrupted at restart and picked up from their saved traces once the new version is healthy.
Automatic updates wait for an idle space within the nightly window.

Every update:

1. backs up the database and the current source in `<home>/backups` (release backups are kept for `releaseDays`, 3 by default);
2. installs the tagged release (`npm ci`), switches to it and restarts the service;
3. checks the version and commit from `/healthz` before enabling traffic;
4. rolls back to the previous release, with the backup, if the check fails, and records the outcome in the activity log.

The separate updater switches to the new release's updater code after a healthy startup.
Spaces on a version whose updater still waits for idle turns can take the first upgrade during
an idle period or install the tagged bundle from the host.

To bootstrap an existing self-managed space, deploy a tagged bundle with the usual host script and set up its separate updater. See [Updating](deploy/ON-PREM.md#updating) for host settings.

## Rolling back

The previous release stays on disk. Rolling back means deploying the previous tag again, and restoring the backup taken before the update only if the release changed data. "Roll back" from the space owner is executed at once.

## Compatibility with the apps

The server reports its `version` and `build` in `/api/state` and `serverInfo.version` over MCP. The version handshake with the apps (each app sends its version, the server answers with the minimum app version it supports) is NOT-168. A release that needs a newer app bumps the major version and ships the server first, so older apps can be told to update.
