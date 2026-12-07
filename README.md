# nix-composite-action

GitHub Composite Action for Nix setup with cache integration.

Install Nix by [install-nix-action](https://github.com/cachix/install-nix-action)
and push store paths to [niks3](https://github.com/Mic92/niks3)
via [niks3-action](https://github.com/Mic92/niks3-action).

Read-only substituters such as Cachix are not configured by this action.
List them in `flake.nix` under `nixConfig.extra-substituters` and
`nixConfig.extra-trusted-public-keys`, and they will be picked up by the
Nix daemon thanks to `accept-flake-config = true` on GitHub-hosted runners.
Writes are concentrated on niks3 because pushing the same store paths to
multiple caches wastes bandwidth and risks the Nix daemon racing on the
same artifacts.

## Usage

```yaml
name: check

on:
  push:
    branches: [master, main]
  pull_request:
  merge_group:

permissions: {}

concurrency:
  group: ${{ github.workflow }}-${{ github.ref }}
  cancel-in-progress: true

jobs:
  nix-flake-check:
    name: nix-flake-check
    runs-on: ubuntu-26.04
    permissions:
      contents: read # read-only access to repository contents
      id-token: write # required for OIDC authentication with niks3
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: ncaq/nix-composite-action@v4.2.0
      - run: nix flake check
```

## Inputs

| Name                  | Description                                    | Required | Default   |
| --------------------- | ---------------------------------------------- | -------- | --------- |
| `free-disk-space`     | Free disk space on GitHub-hosted Linux only    | No       | `false`   |
| `show-runner-info`    | Show runner hardware and OS info by fastfetch  | No       | `true`    |
| `extra-nix-config`    | Append nix.conf settings                       | No       | `""`      |
| `niks3-endpoint`      | niks3 server endpoint URL                      | No       | See below |
| `niks3-drain-timeout` | Seconds to wait for the upload daemon to drain | No       | `3600`    |

## Behavior

### Free disk space

This step is disabled by default.
Only a few workflows actually run out of disk space,
while the step adds a significant fixed time to every job.
Set `free-disk-space: true` in workflows that run out of disk space.

```yaml
- uses: ncaq/nix-composite-action@v4.2.0
  with:
    free-disk-space: true
```

When enabled on GitHub-hosted Ubuntu runners,
[jlumbroso/free-disk-space](https://github.com/jlumbroso/free-disk-space)
removes pre-installed software
before Nix installs to enlarge the root partition where `/nix/store` lives.

Only the fast removals of large directories (Android SDK, .NET, Haskell) are enabled.

- `docker-images`
- `large-packages`
- `preinstalled-runtimes`
- `swap-storage`

are kept disabled.

The step is a no-op on self-hosted or non-Linux runners.

### Nix installation

Uses [cachix/install-nix-action](https://github.com/cachix/install-nix-action) to install Nix.
On GitHub-hosted runners, `accept-flake-config = true` is automatically
set so that `flake.nix` cache configurations are respected.
Read-only substituters such as Cachix should be declared in `flake.nix`
under `nixConfig.extra-substituters` instead of being configured by this action,
which avoids the cachix-action daemon racing with niks3 over post-build-hook pushes.

### Runner info

GitHub-hosted runners are now provisioned not only from Azure but also from AWS,
so the CPU and other hardware can differ between jobs even with the same label.
To help compare run times and investigate failures,
[fastfetch](https://github.com/fastfetch-cli/fastfetch) from this action's flake
prints the runner's OS, host, BIOS, CPU, GPU, memory, and disk information.
The host and BIOS lines are a clue to which cloud the runner came from.

Since every job fetches fastfetch,
the flake builds it from `fastfetch-unwrapped` of nixpkgs without the shell completions,
which shrinks the closure from about 431 MiB to about 40 MiB.
It also leaves out the optional libraries from the build inputs,
so that fastfetch is built without the corresponding features
instead of pulling large build dependencies such as EFL, ImageMagick, and ZFS.
This does not change the output.
Only the GPU module would use some of them, such as Vulkan and OpenCL,
as a fallback when PCI detection finds no GPU,
but the action runs the binary without the nixpkgs wrapper that makes them loadable anyway.
Like niks3, the build is not on `cache.nixos.org`
and is substituted from `https://niks3-public.ncaq.net`,
populated by the CI of this repository.

The output is plain text without a logo or colors,
so it reads the same in the web log viewer, downloaded raw logs, and `gh run view --log`.
It is also added to the job summary inside a collapsed `<details>` block.
Network information such as IP addresses,
and the host name and user name of self-hosted runners, are not printed
because logs of public repositories are readable by anyone.

The step continues on error since it is informational only.
Set `show-runner-info: false` to disable it.

### niks3

Configured via [Mic92/niks3-action](https://github.com/Mic92/niks3-action)
with OIDC authentication.
This is the only writable cache.
On self-hosted runners where the daemon cannot reach the hook path,
niks3 falls back to store scan automatically
when `trusted-users` excludes the runner.
Cache push is automatically skipped for pull requests from forks.

The niks3 binary is built from this action's own flake
and passed to niks3-action via `niks3-bin`,
instead of letting niks3-action download it from GitHub release assets,
which are frequently unavailable.
The flake builds niks3 from the upstream repository
at the commit of the release that the pinned niks3-action expects,
because nixpkgs lags behind the upstream releases.
Renovate updates niks3-action and the pinned niks3 commit in the same pull request.
The build is usually substituted from `https://niks3-public.ncaq.net`,
which is listed in `nixConfig` of this action's flake
and populated by the CI of this repository.
The substituter takes effect where the flake config is accepted,
as on GitHub-hosted runners.
Elsewhere niks3 is built from source,
which is cheap since niks3 is written in Go.

`niks3-endpoint` defaults to `https://niks3-private.ncaq.net` in private repositories
and to `https://niks3-public.ncaq.net` otherwise,
decided by `github.event.repository.private`.
niks3-public only accepts pushes from public repositories,
so private repositories push their builds to niks3-private
and read them back in later runs.

The post step waits for the upload daemon to drain before the job ends.
niks3-action defaults to 600 seconds and kills the daemon after that,
which silently drops every store path still queued.
Heavy builds produce the most upload work and are therefore the most likely to hit the limit,
yet they are also the ones whose cache is most expensive to lose,
so `niks3-drain-timeout` raises the wait to 3600 seconds.
Lower it if a stuck upload blocking the job for an hour is worse for you than losing the cache.

### Reading a cache that requires authentication

niks3-private holds builds of private repositories,
so it requires authentication for reads as well as writes.
niks3-action authenticates its pushes with a GitHub OIDC token,
but it does not give Nix any credentials for reading the cache as a substituter.
Without them niks3 answers 401,
and Nix stops using the substituter for a while.

The `oidc-netrc` action in this repository,
called by this action before niks3-action,
fills that gap.
When the substituter advertised by the server's `/api/cache-config`
rejects an anonymous read,
it fetches an OIDC token for the server's OIDC audience
and writes a netrc entry `machine <substituter host> login nix password <token>`,
which niks3 accepts as HTTP Basic auth.
For a cache that serves reads without authentication, such as niks3-public,
it does nothing.

- The netrc is written under `RUNNER_TEMP`
  and set as `netrc-file` in a `nix.conf` added to `NIX_USER_CONF_FILES`,
  the same way niks3-action sets `post-build-hook`.
  Nix forwards the setting to the nix-daemon, which honors it for trusted users,
  so neither `sudo` nor changing `/etc/nix/netrc` is needed,
  and no token is left on self-hosted runners after the job.
  The credentials of the netrc already in effect are copied into it
  so that they keep working during the job.
  If that netrc exists but the runner user cannot read it,
  as with a root-only `/etc/nix/netrc` on a self-hosted runner,
  the step fails instead of silently dropping those credentials.
  Make the netrc readable by the runner user, or point `netrc-file` to a readable one.
- GitHub OIDC tokens expire in about 5 minutes,
  so a background process fetches a new token 2 minutes before the current one expires
  and replaces the netrc atomically by renaming a temporary file.
  Nix reads the netrc for every transfer,
  so the new token is used from the next request.
- Its post step stops the background process and removes the netrc.
  Composite actions cannot have post steps,
  which is why this part is a separate JavaScript action.
  It is written in TypeScript without a build step or dependencies,
  since Node.js 24 of the runner strips the types and runs it directly.
  It is set up before niks3-action, so its post step runs after niks3-action's,
  and the netrc stays valid while the upload daemon drains.

Reading needs `id-token: write` in the job, as pushing does.
Pull requests from forks get no OIDC token,
so they cannot read such a cache, and the action warns about it.

## License

Apache-2.0
