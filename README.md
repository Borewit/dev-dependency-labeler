[![CI](https://github.com/Borewit/dev-dependency-labeler/actions/workflows/ci.yml/badge.svg)](https://github.com/Borewit/dev-dependency-labeler/actions/workflows/ci.yml)

# Dev dependency labeler

A GitHub Action that labels Dependabot npm, Yarn and pnpm pull requests of a library by whether they change what its users install.
By default:

- `dependencies`: a runtime update, which changes, or may change, what users of the package install.
- `dev-dependencies`: a development update, which only affects the repository itself, such as its tests and build tools.

Release-note tools such as [Release Drafter](https://github.com/release-drafter/release-drafter) can then leave
development-only updates out of the release notes.

Unlike Dependabot's own `dependency-type`, this also covers transitive and grouped updates.

## Usage

```yaml
name: Dependabot pull request
on:
  pull_request:
  # Run manually to label all open Dependabot pull requests
  workflow_dispatch:

permissions:
  contents: read
  pull-requests: write

# Runs for one pull request take turns, so an older run cannot overwrite the labels of a newer push.
# A manual run is not in those groups; it rechecks each pull request's head just before labeling it.
concurrency:
  group: dependabot-labels-${{ github.event.pull_request.number || 'all' }}
  cancel-in-progress: false

jobs:
  label:
    runs-on: ubuntu-latest
    if: github.event_name == 'workflow_dispatch' || github.event.pull_request.user.login == 'dependabot[bot]'
    steps:
      - uses: Borewit/dev-dependency-labeler@v0.2.0
```

No checkout is needed.

On a pull request event, the action labels that pull request.
On any other event, such as `workflow_dispatch` or `schedule`, it labels every open Dependabot pull request,
for example to relabel existing ones after adding the workflow.

### Inputs

Each label input takes a comma- or newline-separated list. An empty value means no labels.

| Input                       | Default               | Description                                                        |
| --------------------------- | --------------------- | ------------------------------------------------------------------ |
| `github-token`              | `${{ github.token }}` | Token with `pull-requests: write` permission                       |
| `runtime-labels`            | `dependencies`        | Labels to add to an update that changes what users install         |
| `runtime-remove-labels`     | `dev-dependencies`    | Labels to remove from such an update                               |
| `development-labels`        | `dev-dependencies`    | Labels to add to an update that does not change what users install |
| `development-remove-labels` | `dependencies`        | Labels to remove from such an update                               |

For a runtime update, the labels are removed before the others are added,
so a failed write cannot leave a label that hides the update from release notes.

### Outputs

| Output  | Description                                                                                           |
| ------- | ----------------------------------------------------------------------------------------------------- |
| `scope` | `runtime` or `development`; empty if the pull request was skipped or no pull request was in the event |

### Release Drafter

```yaml
exclude-labels:
  - dev-dependencies
```

## How it classifies

npm does not publish lockfiles, so users of a package install what its `package.json` asks for.
The runtime fields are `dependencies`, `optionalDependencies`, `peerDependencies`, `peerDependenciesMeta` and the bundled dependencies.
An update is a runtime update if any of these holds:

- A runtime field of `package.json` changes.
- A dependency Dependabot updates is listed in a runtime field, also when only the lockfile changes.
- The pull request changes a file other than `package.json`, `package-lock.json`, `yarn.lock` or `pnpm-lock.yaml`.
  This includes `npm-shrinkwrap.json`, which is published.
- The update cannot be read, for example without Dependabot's commit metadata. The workflow log then shows a warning.

Anything else is a development update, including updates of packages that are not listed in `package.json` at all.
In a workspace, the root `package.json` counts, together with every `package.json` the update changes.

The action is meant for libraries. An application that deploys with its lockfile also runs the transitive dependencies of its runtime dependencies.

Pull requests that are not from Dependabot, or that update another ecosystem such as GitHub Actions, are left alone.

## Security

The action reads `package.json` files through the GitHub API, as data.
It never checks out, installs or runs code from the pull request.
When the pull request has a newer push by the time the labels are written, the run leaves them alone.
With the `concurrency` group from the example, runs for one pull request do not overlap.
A manual run can overlap with them, which leaves only the moment between that last check and the label writes.

## License

[MIT](LICENSE.txt)
