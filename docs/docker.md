# Running Symphony with Docker

> **Faster:** [`./install.sh`](install.md) with the mode *Docker lokal* or *Docker-Server* walks through steps 2 to 11
> interactively (Docker installation, token, `secrets/ssh_key`, Traefik values, BasicAuth) and writes `.env`. Every
> variable: [environment.md](environment.md).

This guide sets up Symphony with `docker compose` on a server behind an existing
[Traefik](https://doc.traefik.io/traefik/), describes day-to-day operation and helps with errors. The setup without
Docker is described in [Getting Started](getting-started.md).

The files for this are in the repository: `Dockerfile`, `docker-compose.yml`, `docker/entrypoint.sh`,
`docker/ssh_known_hosts`, `.dockerignore` and the template `.env.example`. To test the same image on your own machine
without Traefik, use `docker-compose.local.yml`: see [Local test setup without Traefik](#local-test-setup-without-traefik).

## Requirements

| What | Check with |
|---|---|
| **Docker Engine** with **Compose v2** | `docker --version`, `docker compose version` |
| **Traefik** running, with an **external Docker network**, an **HTTPS entrypoint** and a **cert resolver** or a **default certificate** (the last two only for HTTPS; in a trusted LAN plain HTTP works for the dashboard, not for Obsidian, see step 9) | `docker network ls`, Traefik configuration |
| **DNS record** for the dashboard domain pointing to the server | `dig symphony.example.com` |
| **GitHub Project board** and **GitHub token** with the scopes `repo` and `project` | [Getting Started](getting-started.md), steps 2 and 3 |

Note the names from Traefik: network (default in the Compose file: `traefik`), entrypoint (`websecure`) and cert
resolver (`letsencrypt`). You enter them in step 9. You create the board and token as described in
[Getting Started](getting-started.md); this is not repeated here.

## Step-by-step setup

All steps run on the server, except step 4 (local).

### 1. Clone the repository

```bash
git clone git@github.com:YOUR_USERNAME/symphony.git
cd symphony
```

### 2. Create `.env`

```bash
cp .env.example .env
chmod 600 .env
```

### 3. Set board, repository and GitHub token

Set `GITHUB_PROJECT_NUMBER`, `GITHUB_REPOSITORY` and `GITHUB_TOKEN` as in
[Getting Started](getting-started.md#4-create-env) (token: [step 3](getting-started.md#3-create-a-github-token)).
`GITHUB_TOKEN` stays in the Symphony process and is removed from the environment of agents and hooks.

### 4. Create Claude credentials

On a machine **with a browser** (not on the server), run:

```bash
claude setup-token
```

Add the printed token to the server's `.env`:

```dotenv
CLAUDE_CODE_OAUTH_TOKEN=…
```

Alternative: an `ANTHROPIC_API_KEY`. The entrypoint requires one of the two.

### 5. Create an SSH key

Symphony clones via SSH, the agent pushes via SSH. The key is the Docker secret `ssh_key` at `./secrets/ssh_key`
(the `secrets/` directory is in `.gitignore`):

```bash
mkdir -p secrets
ssh-keygen -t ed25519 -f secrets/ssh_key -N '' -C symphony@<server>
```

The secret is a bind mount of the host file and must be readable by the **UID in the container** (default `1000`, see
step 9). If the file belongs to another user, set the owner and a strict mode:

```bash
sudo chown "$(id -u):$(id -g)" secrets/ssh_key   # only if the container's UID/GID match the server user
chmod 400 secrets/ssh_key
```

The entrypoint copies the key to `~/.ssh/id_symphony` with mode `0600`. If it is at a path other than
`/run/secrets/ssh_key` in the container, set `SYMPHONY_SSH_KEY`.

### 6. Add the public key to GitHub

Add the contents of `secrets/ssh_key.pub` to GitHub. There are two ways:

- **Deploy key** (repository → *Settings → Deploy keys*, enable **Allow write access**): A deploy key applies to
  **one repository only** and needs write access, otherwise the agent cannot push. This fits when
  `GITHUB_REPOSITORY` names exactly one repository.
- **Machine user:** For multiple repositories, create a dedicated GitHub user, give it write access to these
  repositories and add the public key under its *Settings → SSH keys*. GitHub allows each deploy key only once, whereas
  a user key covers all repositories of that user.

Give the key only the permissions it needs, because the agent can reach it (see [Security](#security)).

### 7. Set the Git identity

The agents commit in the workspace; without an identity every commit fails:

```dotenv
GIT_USER_NAME=Symphony
GIT_USER_EMAIL=symphony@example.com
```

### 8. Set up the dashboard login

The dashboard has no login of its own; Traefik handles it. Generate an htpasswd line (bcrypt):

```bash
htpasswd -nbB admin 'MyPassword'
# without a local Apache:
docker run --rm httpd:2 htpasswd -nbB admin 'MyPassword'
```

Add the line to `.env`, **in single quotes and with every `$` single** (no `$$`). This way `docker compose` takes the
value literally, and Node reads it unchanged:

```dotenv
SYMPHONY_BASIC_AUTH='admin:$2y$05$…'
```

Alternatively, use an existing forward auth or middleware and set `SYMPHONY_TRAEFIK_MIDDLEWARES` instead of BasicAuth,
e.g. `authelia@docker` or `a@file,b@docker`. Without one of the two, every `docker compose` command aborts (fail
closed).

### 9. Set domain and Traefik values

```dotenv
SYMPHONY_DOMAIN=symphony.example.com   # required
TRAEFIK_NETWORK=traefik                # Traefik's external network
TRAEFIK_ENTRYPOINT=websecure           # HTTPS entrypoint
TRAEFIK_CERTRESOLVER=letsencrypt
```

The values after the `=` are the Compose file's defaults; set them to your names from the requirements.

**HTTP only in a LAN:** If your Traefik has no certificates (e.g. a home network with `*.docker.lan`), run the dashboard
without TLS on the HTTP entrypoint:

```dotenv
SYMPHONY_DOMAIN=symphony.docker.lan
TRAEFIK_NETWORK=docker_lan_network     # network Traefik is attached to
TRAEFIK_ENTRYPOINT=web                 # HTTP entrypoint (port 80)
TRAEFIK_TLS=false                      # no TLS on the router; TRAEFIK_CERTRESOLVER is then ignored
```

`TRAEFIK_TLS=false` is required: a router with TLS (the default) only answers TLS connections, even on the HTTP
entrypoint. Without this line `http://<SYMPHONY_DOMAIN>/` returns a 404 although the container is running. Note the
remarks under [Security](#security): over HTTP, login and data travel unencrypted. Obsidian (profile `brain`) does not
work over plain HTTP; for it you need the next variant.

**HTTPS in a LAN with a local CA:** Let's Encrypt cannot issue certificates for `.lan` names, but a wildcard
certificate from a local CA works, e.g. `mkcert docker.lan '*.docker.lan'`. Load it into Traefik as the default
certificate (file provider: `tls.stores.default.defaultCertificate`) and install the CA's `rootCA.pem` as a trusted CA
on every client. Then leave `TRAEFIK_CERTRESOLVER` set but empty, so the routers use the default certificate:

```dotenv
SYMPHONY_DOMAIN=symphony.docker.lan
TRAEFIK_NETWORK=docker_lan_network
TRAEFIK_ENTRYPOINT=websecure           # HTTPS entrypoint (port 443)
TRAEFIK_TLS=true
TRAEFIK_CERTRESOLVER=                  # empty: Traefik's default certificate, no resolver
```

`http://` then returns a 404 unless Traefik redirects it to `https://` (a `redirectScheme` middleware, or the
redirection of the HTTP entrypoint).

`UID` and `GID` (default `1000`) are build args. They determine the owner of the volumes and of the file
`./secrets/ssh_key`. Adjust them if your server user has a different ID (`id -u`, `id -g`):

```dotenv
UID=1001
GID=1001
```

Other optional values: `SYMPHONY_PORT` (default `4000`), `TZ` (default `Europe/Berlin`), `PHP_VERSION`
(default `8.4`, see [Common errors](#common-errors)) and `WITH_BROWSER` (default `true`). The image ships a headless
Chromium with Playwright (`PLAYWRIGHT_VERSION` in the `Dockerfile`) and the command `symphony-screenshot`, so agents
can take the UI screenshots a project asks for (the browser lives under `/opt/ms-playwright`, not on the `PATH`;
`docker exec symphony symphony-screenshot --check` tests it); `WITH_BROWSER=false` builds the image without them (about 600 MB
smaller). Both build args take effect on the next `docker compose up -d --build`.

For shell repositories the image also ships `shellcheck` and `bats` (Debian packages), so an agent can reproduce a red
`shellcheck` or `bats` CI job before it guesses. They are only the quick pre-check: the Debian versions can differ from
the ones in the project's CI. What counts is the project's own test image (for example the Ubuntu 24.04 test image of
tsv-server) and its CI job; when the two disagree, the CI result wins. Agents still get no Docker daemon and no GitHub
token: the end of a red job's log reaches them as `log_tail` from `get_issue` (see
[GitHub Projects](adapters/github-project.md)).

### 10. Dry run

```bash
docker compose run --rm symphony --dry-run
```

The command builds the image if needed, checks variables, token and board, and starts no agents. It also shows which
variable is missing (see [Common errors](#common-errors)).

### 11. Start

```bash
docker compose up -d --build
```

### 12. View logs

```bash
docker compose logs -f
```

### 13. Open the dashboard

Open `https://<SYMPHONY_DOMAIN>/` and log in with the credentials from step 8. With `TRAEFIK_TLS=false` (step 9) it is
`http://<SYMPHONY_DOMAIN>/`; a browser in HTTPS-only mode needs an exception for it.

## Local test setup without Traefik

`docker-compose.local.yml` runs the same image as `docker-compose.yml` on your own machine, for trying out a change
close to production before it goes to the server. It has no Traefik parts: no external network, no labels, no login.
Instead the dashboard is published on `127.0.0.1`.

| | `docker-compose.yml` | `docker-compose.local.yml` |
|---|---|---|
| Dashboard | through Traefik at `SYMPHONY_DOMAIN`, with BasicAuth or forward auth | `http://127.0.0.1:<SYMPHONY_PORT>/` (default `4000`), no login |
| Required in `.env` | steps 2 to 9 | steps 2 to 7: no `SYMPHONY_DOMAIN`, `TRAEFIK_*` or `SYMPHONY_BASIC_AUTH` |
| `WORKFLOW.md`, `roles/`, `model-costs.yml` | in the image (mounts optional) | mounted read-only, reloaded live without a rebuild |
| Container | `${COMPOSE_PROJECT_NAME:-symphony}` | `${COMPOSE_PROJECT_NAME:-symphony}-local` |
| Obsidian (profile `brain`) | through Traefik at `BRAIN_DOMAIN`, same login as the dashboard | `http://127.0.0.1:<BRAIN_PORT>/` (default `3000`), no login |

Like the production file, it overrides the host-specific values of `.env` (`SYMPHONY_PHP`, `SYMPHONY_LOG_DIR`,
`SYMPHONY_HOST` …), so the same `.env` serves `npm start` and the container.

### Setup and start

1. Do steps [2](#2-create-env) to [7](#7-set-the-git-identity) of the setup above on your machine: `.env` with board,
   repository and token, Claude credentials, `secrets/ssh_key` with its public key on GitHub and the Git identity.
2. Check the setup without starting agents, then start:

   ```bash
   docker compose -f docker-compose.local.yml run --rm symphony --dry-run
   docker compose -f docker-compose.local.yml up -d --build
   docker compose -f docker-compose.local.yml logs -f
   ```

3. Open `http://127.0.0.1:4000/` (or the port from `SYMPHONY_PORT`).
4. Stop with `docker compose -f docker-compose.local.yml down`. The volumes are kept; `down -v` deletes them, including
   the workspaces with unpushed work.

To leave out `-f` in every command, set the file for the shell session: `export COMPOSE_FILE=docker-compose.local.yml`.

### Things to watch

- **One board, one instance.** Two Symphony instances on the same board pick up the same issues and work against each
  other. While the local container runs, stop the instance on the server, or point `.env` at a test board and test
  repository (`GITHUB_PROJECT_NUMBER`, `GITHUB_REPOSITORY`). `scripts/handover.sh` does the stopping and moves the
  brain and the logs along ([Handing over to another machine](#handing-over-to-another-machine-handoversh)).
- **Same project name as production.** Compose names the project after the directory (`symphony`), for both files. The
  volumes are therefore called `symphony_state`, `symphony_claude` and so on, the same as those of `docker-compose.yml`.
  On a machine that also runs `docker-compose.yml` from this directory, add `-p symphony-local` to every command; the
  volumes are then called `symphony-local_*` and the production container stays untouched.
- **The dashboard has no login** and allows **Retry** (`SYMPHONY_ALLOW_REMOTE_CONTROL=true`). That is safe only
  because the port is bound to `127.0.0.1`; do not change the binding in `ports:` to `0.0.0.0` or a LAN address.
- **Live configuration:** `WORKFLOW.md` and `model-costs.yml` are single-file bind mounts, `roles/` (the role prompts
  `WORKFLOW.md` includes) is a directory mount. If your editor replaces one of the two files instead of writing it in
  place, the container keeps the old version; `docker compose -f docker-compose.local.yml
  restart` helps. A changed `.env` needs `up -d` (see [Changing the configuration](#changing-the-configuration)).

## Operation

### Update

```bash
git pull && docker compose up -d --build
```

This replaces the container: running agents are stopped, the **workspaces are kept** in the volume. Symphony picks up
issues whose card is still in an active column again after the start. Wait times from session limits are lost
afterwards, see [Troubleshooting](usage.md#troubleshooting).

### `stop_grace_period`

On `docker compose stop`, `down` and during an update, Docker sends `SIGTERM`. Symphony then stops its agents and waits
up to `hooks.timeout_ms` + 30 s for them and their `after_run` hooks. The Compose file sets
`stop_grace_period: 120s` for this; after that Docker kills the container. If `WORKFLOW.md` gets a long-running
`after_run` hook, increase the value in `docker-compose.yml`.

### Changing the configuration

- **`.env` changed:** `docker compose up -d` recreates the container with the new values. A plain
  `docker compose restart` does not re-read `.env`.
- **`WORKFLOW.md`, a role prompt in `roles/` or `model-costs.yml` changed:** They are in the image under `/app`. Rebuild
  with `docker compose up -d --build`. To avoid rebuilding, use the optional read-only mounts in `docker-compose.yml`
  (remove the comment characters):

  ```yaml
  - ./WORKFLOW.md:/app/WORKFLOW.md:ro
  - ./model-costs.yml:/app/model-costs.yml:ro
  - ./roles:/app/roles:ro
  ```

  Symphony then reloads them live. A bind mount of a single file follows the inode, though: if your editor replaces the
  file instead of overwriting it in place, the container sees the old version (the directory mount of `roles/` does
  not have this problem). In that case
  `docker compose restart` helps.

### Logs and transcripts

`docker compose logs -f` shows the live logs. The per-repository logs and transcripts are in the `state` volume, in the
container under `/home/symphony/.local/state/symphony` (`SYMPHONY_LOG_DIR`):

```bash
docker compose exec symphony ls /home/symphony/.local/state/symphony/repositories
docker compose exec symphony ls /home/symphony/.local/state/symphony/sessions
```

Structure and contents: [Logs, transcripts and workspaces](usage.md#logs-transcripts-and-workspaces).

### Volumes and backup

| Volume | Path in the container | Contents |
|---|---|---|
| `state` | `/home/symphony/.local/state/symphony` | per-repository logs, transcripts |
| `claude` | `/home/symphony/.claude` | Claude Code state |
| `workspaces` | `/home/symphony/symphony-workspaces` | one clone per issue, plus pnpm's shared store `.pnpm-store` |
| `composer-cache` | `/home/symphony/.cache/composer` | Composer cache, replaceable |
| `npm-cache` | `/home/symphony/.npm` | npm's download cache, replaceable |
| `brain` | `/home/symphony/brain` (also `/config/vault` in `obsidian`) | knowledge vault (`brain.enabled`) |
| `obsidian-config` | `/config` (`obsidian` container) | Obsidian settings and desktop profile (profile `brain`) |

Compose prefixes the project name (usually the directory name): the volume is named e.g. `symphony_state`. Check the
names with `docker volume ls`. Backing up a volume:

```bash
docker run --rm -v <volume>:/data:ro -v "$PWD":/backup debian:stable-slim tar czf /backup/<volume>.tgz -C /data .
```

What matters:

- **`state`** (statistics and logs) and **`claude`** (Claude state): back up.
- **`workspaces`:** can be cloned again, but contain **unfinished work** (unpushed commits, changes).
- **`composer-cache`:** does not need a backup.
- **`brain`:** back it up; it holds the knowledge vault.
- **`obsidian-config`:** optional; only Obsidian's settings.

### Transferring existing history to the server

If Symphony runs locally as well as in the container (or ran locally before), you can bring the local per-repository
logs (`repositories/`), transcripts (`sessions/`) and issue archives (`issues/`, agent detail view) from
`~/.local/state/symphony` into the server's `state` volume, so statistics and logs on the server cover both. The
script runs **locally** and connects via SSH:

```bash
scripts/push-history.sh --dry-run   # shows what would be added, changes nothing
scripts/push-history.sh
```

It stops the container on the server (`docker stop`), backs up the state there as `~/symphony-state-backup-<time>.tgz`,
**merges** the local history into the server's with `scripts/merge-history.ts` (shipped along, run in a one-off
container from the server's image), checks that everything arrived and starts the container again (also on an error):

- **Repository logs:** union of both files, each line once, ordered by time. Statistics count the runs of both machines.
- **Transcripts:** copied if missing on the server; a longer local copy replaces a shorter one; nothing is deleted.
- **Issue archives:** hold the last claim of an issue, so the newer one (`archived_at`) wins; on a tie the server's.
  Transcript paths of the local archives are rewritten to the container's state directory.

Nothing the server recorded is lost, and running the script again adds nothing twice, so you can push after every
local session. `--dry-run` transfers the history into a throwaway container and prints the numbers the merge would
add; the server container keeps running. With `--replace`, `repositories/`, `sessions/` and `issues/` on the server are
deleted first, so the server ends up with exactly the local history. Runtime state (`state/`), the change log
(`changes/`), workspaces, Claude state and Composer cache are not transferred. A locally running Symphony must be stopped first.
To move all logs between two Docker hosts, including the change log and the brain logs, use `scripts/handover.sh`
([below](#handing-over-to-another-machine-handoversh)).

| Variable | Default | Meaning |
|---|---|---|
| `SYMPHONY_CONTAINER` | `symphony` | Name of the container on the server (`docker ps -a`), with Compose usually `<project>-symphony-1` |
| `SYMPHONY_REMOTE` | – | SSH target (required, e.g. `user@host`) |
| `SYMPHONY_LOCAL_STATE` | `$SYMPHONY_LOG_DIR`, otherwise `~/.local/state/symphony` | local log directory |

The script reads the variables from the shell or from the `.env` in the repository directory **on the machine where
you run it** (the shell takes precedence), e.g. `SYMPHONY_CONTAINER=symphony-symphony-1`.

Options: `--replace` (replace instead of merge), `--yes` (no confirmation), `--no-backup`, `--dry-run`. The script uses one SSH connection for all steps, so a
password or passphrase is only asked for once.

To restore the backup if needed (on the server; stop the container first with `docker stop <container>` and start it
afterwards with `docker start <container>`):

```bash
docker run --rm -i --volumes-from <container> --entrypoint bash "$(docker inspect -f '{{.Config.Image}}' <container>)" \
  -c 'cd /home/symphony/.local/state/symphony && rm -rf repositories sessions issues && tar xzf -' < ~/symphony-state-backup-<time>.tgz
```

### Handing over to another machine (handover.sh)

When the server is busy, you can move Symphony to your own machine for a while and back again. Only one instance
works the board at a time (see [Things to watch](#things-to-watch)). The script runs **locally** and connects via SSH:

```bash
scripts/handover.sh status            # who is active, versions, how the two vaults relate
scripts/handover.sh pull --dry-run    # shows what would happen, changes nothing
scripts/handover.sh pull              # server -> this machine
scripts/handover.sh push              # this machine -> server
```

**pull** reads the version of the server's image and sets up the same tag as a git worktree next to the repository
(`../symphony-v1.5.1`). It fetches the server's `.env` from its Compose directory into that worktree and sets these
local values there:

- `COMPOSE_PROJECT_NAME`
- `COMPOSE_PROFILES` with `brain` added
- `SYMPHONY_BRAIN_OBSIDIAN_URL=http://127.0.0.1:<BRAIN_PORT>`
- `UID`/`GID`

**Settings of this machine** belong in `.env.host` next to the repository's `.env` (ignored by git). Since every pull
fetches the server's `.env` anew, edits in the worktree's `.env` are lost with the next one. Each `NAME=VALUE` line of
`.env.host` replaces that name in the fetched `.env`, with the value as written; the names in the list above are still
set by the script, which keeps `brain` in `COMPOSE_PROFILES` and takes `BRAIN_PORT` from `.env.host`. `push` copies no
`.env`, so the server never sees these values. Typical use are the [resource limits](#resource-limits) of a stronger or
weaker machine:

```bash
SYMPHONY_CPUS=6
SYMPHONY_MEM_LIMIT=12g
SYMPHONY_MAX_CONCURRENT_AGENTS=5
```

Agent slots set on the dashboard take precedence over `SYMPHONY_MAX_CONCURRENT_AGENTS`. They are part of the runtime
state, which a handover takes to the other side.

The previous `.env` is kept as `.env.bak`. It also fetches the server's `secrets/ssh_key` (and `.pub`), since only the
key GitHub knows for the server's repositories can clone them; a different local key is kept as `ssh_key.bak`. Then it
builds the image. Then it does the
following:

1. Stops the watchdog, Symphony and Obsidian on the server, which waits for running agents. It leaves
   `~/.symphony-handover` on the server, so the server stays stopped even after a reboot.
2. Backs up the local volumes to `~/symphony-handover-backups/<time>-<volume>.tgz`.
3. **Replaces** the local `brain` (vault) and `obsidian-config` with the server's.
4. **Merges** the server's `state` and `watchdog-state` (all logs) into the local ones.
5. Checks the vault's git HEAD and runs `git fsck`.
6. Starts `docker-compose.local.yml` with Obsidian. The dashboard is on `http://127.0.0.1:4000`, Obsidian on
   `http://127.0.0.1:3000`.

**push** stops the local stack and backs up the server volumes as `~/symphony-handover-backup-<time>.tgz` on the
server. It then replaces the server's vault and Obsidian settings with the local ones, merges the local logs into the
server's and checks the HEAD. Finally it starts the containers the pull stopped and removes the marker. The local
volumes are kept.

**Logs are never dropped.** Both directions merge with `scripts/merge-history.ts`, run in a one-off container from
the target image. The script handles each kind of file as follows:

| Files | Merge |
|---|---|
| `repositories/*.log`, `changes/*.jsonl`, `budget/rate-limits.jsonl`, `brain/access.jsonl`, watchdog `events.jsonl`, any other `*.log`/`*.jsonl` | union of the lines, each once, ordered by time (`ts=` or `at`) |
| `symphony.log` and `symphony.log.1` | the four files of both sides as one set of lines, written to `symphony.log` |
| `sessions/**` | missing transcripts copied, a longer one replaces a shorter one |
| `issues/*.json` | the newer `archived_at` wins |
| `state/*.json`, `heartbeat.json` | taken over from the side that ran last |
| anything else (e.g. `brain/clashes/*.json`) | copied when missing, never overwritten or deleted |

Running a handover again adds nothing twice. On the first pull, the history already in the local `symphony_state`
volume is merged as well, and it reaches the server with the next push.

**Safety:**

- A pull refuses when the local vault has commits the server lacks, which means a push is missing. A push refuses
  when the server's vault moved after the pull. In both cases `--force` replaces the vault anyway, and the backup
  keeps the old one.
- A push refuses while Symphony runs on the server.
- If a step fails after the stop, the script starts the side it stopped again. A failed pull starts the server, a
  failed push starts the local stack.
- A pull recreates the local containers (`docker compose create --force-recreate`; the volumes stay). A stopped
  container keeps the ID of the network it was created on, so after Compose recreated the `ci` network (new subnet,
  `docker network prune`) it would otherwise fail to start with `network <id> not found`.

Not transferred: the Claude home (`claude`) and the `workspaces`. Unpushed work of an agent that was stopped mid-issue
stays in the workspaces volume of the machine it ran on; the other machine clones the repository anew.

| Variable | Default | Meaning |
|---|---|---|
| `SYMPHONY_REMOTE` | – | SSH target (required, e.g. `user@docker.lan`) |
| `SYMPHONY_CONTAINER` | `symphony` | Name of the Symphony container on the server |
| `SYMPHONY_HANDOVER_DIR` | `../symphony-<tag>` | Local checkout that runs Symphony (created as a git worktree) |
| `SYMPHONY_HANDOVER_PROJECT` | `symphony` | Local Compose project, so the volumes are `<project>_brain` and so on |
| `SYMPHONY_HANDOVER_BACKUPS` | `~/symphony-handover-backups` | Local backup directory |
| `SYMPHONY_HANDOVER_CI_SUBNET` | server's `SYMPHONY_CI_SUBNET` | Subnet of the local `ci` network. Without it, `pull` keeps the server's value (or `172.31.250.0/24`) unless that overlaps a Docker network here (`Pool overlaps with other one`); then it picks the first free `10.250.N.0/24` |

Like push-history, the script reads them from the shell or from the `.env` in the repository directory. The script
finds the server's Obsidian and watchdog containers and their volumes through the Compose labels.

Options: `--dry-run`, `--yes` (no confirmation), `--no-backup`, `--force` (see above), `--version vX.Y.Z` (run a
different tag than the server's).

Requirements:

- An SSH key for the server: `ssh-copy-id user@docker.lan`.
- Your user on the server can run `docker` without `sudo`.
- `secrets/ssh_key` exists in the server's Compose directory.

To restore a volume from a local backup, stop the local stack first:

```bash
docker run --rm -i --user 0 -v symphony_brain:/data --entrypoint sh symphony:local \
  -c 'find /data -mindepth 1 -delete && tar xzf - -C /data' < ~/symphony-handover-backups/<time>-brain.tgz
```

### CI sidecars (profile `ci`)

For projects whose CI Symphony runs itself (lint, static analysis, tests on MySQL, a prod smoke test that builds an
image and starts it with `docker compose`), both Compose files have two optional services under the profile `ci`:

| Service | Image | Reached from `symphony` at | Purpose |
|---|---|---|---|
| `dind` | `docker:29-dind`, `privileged` | `tcp://docker:2376` (TLS, client certs in `/certs/client`) | Docker daemon for `docker build` and `docker compose` |
| `mysql` | `mysql:8.0` | `symphony-ci-mysql:3306` | Test databases `symphony_<key>` (one pair per workspace), in memory |

Without the profile neither service starts and nothing changes. To switch it on, set in `.env` (template in
`.env.example`):

```bash
COMPOSE_PROFILES=ci
SYMPHONY_CI_DOCKER_HOST=tcp://docker:2376
SYMPHONY_CI_DOCKER_CERT_PATH=/certs/client
SYMPHONY_MYSQL_HOST=symphony-ci-mysql
SYMPHONY_MYSQL_PORT=3306
SYMPHONY_MYSQL_USER=symphony
SYMPHONY_MYSQL_PASSWORD=<random>
SYMPHONY_CI_MYSQL_ROOT_PASSWORD=<random>
# SYMPHONY_CI_SUBNET=172.31.250.0/24
```

then `docker compose up -d`. `symphony` waits until both sidecars are healthy (`depends_on` with
`required: false`, so without the profile it does not wait). Details:

- **Docker:** The image ships the Docker CLI with the `compose` and `buildx` plugins (build arg `WITH_DOCKER_CLI`,
  default `true`), but no daemon and no socket. `DOCKER_HOST` is deliberately **not** in the container's environment:
  agents share it, and an agent should not reach the daemon by accident. A check script sets
  `DOCKER_HOST="$SYMPHONY_CI_DOCKER_HOST"`, `DOCKER_CERT_PATH="$SYMPHONY_CI_DOCKER_CERT_PATH"` and
  `DOCKER_TLS_VERIFY=1` for its own commands. The workspaces volume is mounted into `dind` at the same path
  (`/home/symphony/symphony-workspaces`): the daemon resolves bind mounts such as `./docker/prod:/etc/nginx` on its own
  filesystem, so the paths must match. Images, containers and build cache live in the `dind-data` volume; clean up
  with `docker compose exec dind docker system prune -af`.
- **MySQL:** Its data lives in a tmpfs (2 GB, counted in `mem_limit: 3g`): only test databases, so nothing survives a
  restart, and a Laravel suite with `RefreshDatabase` runs several times faster than on a disk-backed volume. On every
  start `docker/ci/mysql-init.sh` creates `SYMPHONY_MYSQL_USER`
  with `mysql_native_password` and `GRANT ALL ON \`symphony\_%\`.*`. `hooks/laravel-env.sh` with
  `SYMPHONY_LARAVEL_DB=mysql` then creates the databases per workspace, see
  [Optional: MySQL instead of SQLite](configuration.md#optional-mysql-instead-of-sqlite). `root` may log in only from
  inside the `mysql` container. The image's `mysql` client is MariaDB's, which since 11.4 rejects MySQL's self-signed
  server certificate; the image turns that verification off (`/etc/mysql/mariadb.conf.d/60-symphony-client.cnf`), the
  connection stays TLS. The server runs without binary log, doublewrite buffer and with
  `innodb_flush_log_at_trx_commit=0`: fast, but not crash-safe, a test database only. A changed user or password
  takes effect with the next start (`docker compose up -d mysql`).
- **Network:** The sidecars and `symphony` share the network `ci` with a fixed subnet (`SYMPHONY_CI_SUBNET`, default
  `172.31.250.0/24`). It must not overlap the networks a project creates inside `dind` (bandenhub's smoke test uses
  `172.30.250.0/24`) or networks on the host. The network exists without the profile too, with only `symphony`
  attached.
- **iptables:** `dind` picks the iptables backend the host kernel already uses (legacy or nf_tables). If it still fails
  with iptables errors at start (`docker compose logs dind`), set `DOCKER_IPTABLES_LEGACY=1` in its environment.
- **Name `symphony-ci-mysql`:** The `symphony` container is also on the Traefik network. If another project there has
  a service called `mysql`, Docker's DNS may answer with that one, and the checks would create and drop databases on
  a foreign server. So the sidecar has a name of its own on the `ci` network; keep `SYMPHONY_MYSQL_HOST` on it.
- **One run at a time:** the shipped `ci` and `prod-smoke` run through `checks/repo.sh --lock`, one run of each per
  repository at a time; parallel test suites on one host slow each other into their timeout.
  `SYMPHONY_CHECK_LOCK_SCOPE=host` serialises them across repositories too, `host-all` lets only one of them run on the
  host at a time (`ci` and `prod-smoke` share the lock), `SYMPHONY_CHECK_LOCK_WAIT_S` bounds the
  wait (see [repository checks](configuration.md#repository-checks-checksreposh)).
- **Resources:** `dind` is limited to 4 GB, `mysql` to 3 GB including its tmpfs (`SYMPHONY_DIND_MEM_LIMIT`,
  `SYMPHONY_MYSQL_MEM_LIMIT`; CPUs see [Resource limits](#resource-limits)). Image builds need disk space in `dind-data`.

Security: see [Security](#security) below; a privileged daemon is effectively root on the host for whoever reaches it.

### Obsidian (profile `brain`)

The `obsidian` service (`lscr.io/linuxserver/obsidian`) lets a human open the brain vault in the browser. It mounts the
`brain` volume at `/config/vault` and keeps its own settings in `obsidian-config` (`/config`).

- **Enable:** add `brain` to `COMPOSE_PROFILES` (`brain`, or `ci,brain`), set `BRAIN_DOMAIN` (e.g. `brain.docker.lan`) in
  `.env` and run `docker compose up -d`. Without the profile nothing starts; `docker compose up -d obsidian` works too.
  `BRAIN_DOMAIN` is not enforced (compose interpolates inactive profiles too); if it is empty, Traefik builds no router.
  The profile only starts Obsidian: Symphony fills the vault with `SYMPHONY_BRAIN_ENABLED=true` (`brain.enabled`), and
  `SYMPHONY_BRAIN_OBSIDIAN_URL=https://<BRAIN_DOMAIN>` links it from the dashboard page `/brain`.
- **Access:** only through Traefik, with the same login as the dashboard (middleware `symphony-auth`, or
  `SYMPHONY_TRAEFIK_MIDDLEWARES`). The service has no `ports:`.
- **HTTPS required:** the image's web client (Selkies) decodes the stream with WebCodecs, which browsers allow only in a
  secure context: `https://`, or `http://localhost`. Over `http://<BRAIN_DOMAIN>/` it stops with "This application
  requires a secure connection (HTTPS)". So the router always has `tls=true`, on its own entrypoint
  `BRAIN_TRAEFIK_ENTRYPOINT` (default `websecure`), with the same certificate source as the dashboard
  (`TRAEFIK_CERTRESOLVER`; empty for Traefik's default certificate, see step 9). The dashboard may stay on HTTP
  (`TRAEFIK_TLS=false`) meanwhile.
- **First start:** in Obsidian open the folder `/config/vault` as the vault. `.obsidian/` belongs to the human.
- **File ownership:** `PUID`/`PGID` follow `UID`/`GID` (default 1000), the same user as Symphony, so both write into
  the vault as one UID.
- **Update:** `docker compose pull obsidian && docker compose up -d obsidian`. If the UI does not start, the image docs
  suggest `security_opt: seccomp:unconfined` (not set by default, it weakens the isolation).
- **Local setup:** `docker-compose.local.yml` publishes it on `127.0.0.1:<BRAIN_PORT>` (default `3000`), without a login.
  `http://127.0.0.1` counts as a secure context, so no certificate is needed there.

### Blocked watchdog (profile `watchdog`)

The `watchdog` service runs the [Blocked watchdog](watchdog.md) from the same image (`command: ["watchdog"]`). It
mounts `state`, `workspaces` and `brain` read-only, has its own volumes `watchdog-claude` and `watchdog-state`, and
reaches the orchestrator over the `ci` network. Enable it with `watchdog` in `COMPOSE_PROFILES` or
`docker compose --profile watchdog up -d watchdog`; start with `SYMPHONY_WATCHDOG_MODE=observe`. Its evidence quotes the
orchestrator log from `SYMPHONY_LOG_FILE`, which the compose files set on the `symphony` service; that needs a recreate
of the `symphony` container (`docker compose up -d symphony`), which stops running agents, so pick a quiet moment.
The same recreate mounts `watchdog-state` read-only into `symphony`, so the dashboard shows "Watchdog läuft" from the
watchdog's heartbeat (see [the watchdog docs](watchdog.md#status-on-the-dashboard)).

### Resource limits

The AI work runs at Anthropic; the host carries what the agents run locally: `composer install`, npm, builds, the
entry checks and, with the profile `ci`, the CI runs in `dind` with MySQL. As a rule of thumb each parallel agent needs
about 1 CPU and 2 GB RAM, and one CI run can fill a small host on its own. Without limits one container can take the
whole host, the NAS or hypervisor underneath included.

Both compose files read the limits from `.env`; `0` means no limit, and a recreate (`docker compose up -d`) applies them:

| Variable | Default | Container |
|---|---|---|
| `SYMPHONY_CPUS`, `SYMPHONY_MEM_LIMIT` | `0`, `0` | `symphony`: agents, their builds, the fast entry checks |
| `SYMPHONY_DIND_CPUS`, `SYMPHONY_DIND_MEM_LIMIT` | `0`, `4g` | `dind` (profile `ci`): `ci` and `prod-smoke` |
| `SYMPHONY_MYSQL_CPUS`, `SYMPHONY_MYSQL_MEM_LIMIT` | `0`, `3g` | `mysql` (profile `ci`); its 2 GB tmpfs counts against the memory |

`cpus` above the CPUs of the host makes Docker refuse to start the container. The limits cap a container; they reserve
nothing, so their sum may exceed the host as long as not everything peaks at once.

What drives the load besides the limits:

- `SYMPHONY_TEST_PARALLEL` sets the test processes of the fast entry checks (Testing, Agent review),
  `SYMPHONY_CI_PARALLEL` those of the `ci` gate (unset: one process).
- `SYMPHONY_CHECK_LOCK_SCOPE` decides how many `ci` and `prod-smoke` runs share the host (see
  [one run at a time](#ci-sidecars-profile-ci)).
- `agent.max_concurrent_agents` and the column limits and slot reservations of `WORKFLOW.md`: on the Tasks page of the
  dashboard they can be changed at runtime, per host, without editing the file
  ([Agent slots set on the dashboard](configuration.md#agent-slots-set-on-the-dashboard)). Every `Agent review` slot can
  run the In review checks.
- `SYMPHONY_DISPATCH_ORDER=column_first` finishes issues close to done before new ones start: fewer open workspaces.
- Obsidian (profile `brain`) is a desktop in the browser and needs CPU and 1-2 GB RAM while it runs. The agents write
  the vault without it, so it can stay off and start on demand: `docker compose up -d obsidian`, later
  `docker compose stop obsidian`.

Starting points (`.env`; the slots on the dashboard):

| | Small host (3-4 threads, 12-16 GB) | Server (8 cores, 32 GB) |
|---|---|---|
| `SYMPHONY_CPUS` / `SYMPHONY_MEM_LIMIT` | `2` / `5g` | `4` / `10g` |
| `SYMPHONY_DIND_CPUS` / `SYMPHONY_DIND_MEM_LIMIT` | `1.5` / `4g` | `3` / `6g` |
| `SYMPHONY_MYSQL_CPUS` / `SYMPHONY_MYSQL_MEM_LIMIT` | `1` / `3g` | `2` / `3g` |
| `SYMPHONY_TEST_PARALLEL` | `1` | `2` |
| `SYMPHONY_CHECK_LOCK_SCOPE` | `host-all` | `host` |
| `COMPOSE_PROFILES` | `ci,watchdog` (Obsidian on demand) | `ci,brain,watchdog` |
| Agent slots / `Agent review` (dashboard) | 3-4 / 1 | 5 / 2 |

Check the result with `docker stats` while agents run.

### PHP and mutation testing

The image installs PHP with `mbstring`, `xml`, `curl`, `zip`, `intl`, `bcmath`, `sqlite3` and `gd`, and provides **neither
Xdebug nor PCOV** (`php -m` lists neither; checked with PHP 8.4). `pest --mutate` needs Pest 3+ and one of them, so Pest
mutation testing is unavailable in Laravel workspaces of this image and the [mutation score](results.md#test-evidence-at-lxl)
of an L/XL test result is not required. The rule switches on by itself once an image provides PCOV or Xdebug 3+. Adding one
is a separate maintenance issue (`pecl install pcov` or the `php-pcov` package, then rebuild).

## Common errors

| Symptom | Cause and fix |
|---|---|
| `Host key verification failed` | The `known_hosts` for GitHub are in the image (`/etc/ssh/ssh_known_hosts`, from `docker/ssh_known_hosts`). If the entry is outdated, update the file and rebuild. Do **not** disable `StrictHostKeyChecking`. |
| `Permission denied (publickey)` | The public key is missing on GitHub, or the deploy key belongs to another repository or has no write access (*Allow write access*). For multiple repositories use a machine user, see step 6. Test: `docker compose exec symphony ssh -T git@github.com`. |
| `GitHub token lacks a required scope` | The token lacks `project` (or `repo`). Create a classic token with `repo` and `project`, change `GITHUB_TOKEN`, then run `docker compose up -d`. |
| `network … declared as external, but could not be found` | The network from `TRAEFIK_NETWORK` does not exist. Check the name with `docker network ls` and set it in `.env`. |
| 404 or 502 via the domain | The container is not attached to the Traefik network: `TRAEFIK_NETWORK` must be the network Traefik is attached to as well (`docker network inspect <network>`). Also compare `SYMPHONY_DOMAIN`, `TRAEFIK_ENTRYPOINT` and `TRAEFIK_CERTRESOLVER` with the Traefik configuration and check the container status (`docker compose ps`). |
| 404 via `http://` although the container is `healthy` | The router has TLS (the default) but is attached to an HTTP entrypoint (`TRAEFIK_ENTRYPOINT=web`): it only answers TLS connections. For plain HTTP set `TRAEFIK_TLS=false` (step 9), otherwise use an HTTPS entrypoint. Then run `docker compose up -d`. |
| Traefik log: `the router symphony@docker uses a non-existent resolver: letsencrypt` | `TRAEFIK_CERTRESOLVER` names a resolver Traefik does not know (`docker logs traefik`). Set the name from the Traefik configuration, set it empty (`TRAEFIK_CERTRESOLVER=`) if Traefik serves a default certificate (step 9), or turn off TLS with `TRAEFIK_TLS=false` if your Traefik does not issue certificates. |
| Obsidian shows `Error: This application requires a secure connection (HTTPS). Please check the URL.` | It was opened over plain HTTP. Its web client needs a secure context, see [Obsidian](#obsidian-profile-brain): open `https://<BRAIN_DOMAIN>/`, with an HTTPS entrypoint in `BRAIN_TRAEFIK_ENTRYPOINT` and a certificate Traefik can serve (step 9), then run `docker compose up -d`. |
| `403 control_disabled` on retry | With a non-loopback binding, restarting is only allowed with `SYMPHONY_ALLOW_REMOTE_CONTROL=true`. `docker-compose.yml` sets it; if the container runs differently (e.g. with its own environment), set it there. |
| `403 forbidden_origin` on retry | The `Origin` header is missing or does not match the `Host`. The browser sets it itself; with `curl` you pass it: `-H 'Origin: https://<SYMPHONY_DOMAIN>'`, see [Dashboard and API](usage.md#dashboard-and-api). |
| `Permission denied` on volumes after changing `UID`/`GID` | The volumes still belong to the old ID. Change the owner in the volume, then restart: `docker run --rm -v <volume>:/data debian:stable-slim chown -R <UID>:<GID> /data` for each volume from the table above. `secrets/ssh_key` must also be readable by the new UID. |
| `symphony-entrypoint: missing required environment variables:` | The entrypoint names the missing variables: `GITHUB_TOKEN`, `GITHUB_PROJECT_NUMBER`, `GITHUB_REPOSITORY`, `GIT_USER_NAME`, `GIT_USER_EMAIL` and `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`. Add them to `.env`, then run `docker compose up -d`. |
| `symphony-entrypoint: SSH key not readable: …` | `./secrets/ssh_key` is missing or not readable by the UID in the container, see step 5. |
| Healthcheck `unhealthy` | The check requests `/api/v1/state` on `SYMPHONY_PORT`. Without `SYMPHONY_PORT` set, there is no check. The cause is in `docker compose logs`: usually a startup error or a different port in `.env` than in Traefik. During the first 60 s after start (`start-period`) it is not evaluated yet. |
| `Laravel Boost skipped: composer install failed` or Composer reports a PHP or extension version that does not match `composer.lock` | The image ships PHP 8.4 with the extensions `mbstring`, `xml`, `curl`, `zip`, `intl`, `bcmath`, `sqlite3` and `gd`. If the projects need a different version, set `PHP_VERSION` in `.env` (e.g. `8.3`) and rebuild: `docker compose up -d --build`. If another extension is missing, add it to the `Dockerfile` and rebuild. |
| A project's pre-commit hook fails because `gitleaks` is not installed | The image ships gitleaks (pinned in the `Dockerfile` as `GITLEAKS_VERSION`, with the SHA256 of each architecture's archive). An image built before that has none: rebuild with `docker compose up -d --build`. To move to another version, change `GITLEAKS_VERSION` and both checksums from the release's `gitleaks_<version>_checksums.txt`, then rebuild. |
| Agents report "no browser in the workspace" or `symphony-screenshot: command not found`, or Playwright fails with missing shared libraries | The image ships headless Chromium and Playwright unless it was built with `WITH_BROWSER=false`; an image built before that has none: rebuild with `docker compose up -d --build`. To move to another Playwright version, change `PLAYWRIGHT_VERSION` in the `Dockerfile` and rebuild (the matching browser and its system libraries are installed with it). If `docker exec symphony symphony-screenshot --check` answers `chromium … ok`, the browser is there and the agent looked in the wrong place (`which chromium`); the prompt tells it where to look. |
| `yarn: command not found`, or agents build assets with `npm` instead of the project's yarn | The image ships yarn through a pinned Corepack (`COREPACK_VERSION` and `YARN_VERSION` in the `Dockerfile`; `YARN_VERSION` is 1.22.22 and applies without a `packageManager` field). An image built before that has none: rebuild with `docker compose up -d --build`. A project with `packageManager: "yarn@…"` gets that version downloaded by Corepack into `COREPACK_HOME` (`/home/symphony/.cache/corepack`) on first use. That directory has no volume on purpose: a named volume would hide the pre-warmed yarn, and the cache is cheap to refill. |
| Agents run `npx pnpm` or call `node_modules/.bin` directly, or report `pnpm: command not found` | The image ships pnpm (`PNPM_VERSION` in the `Dockerfile`); an image built before that has none: rebuild with `docker compose up -d --build`. A project that pins another version in `packageManager` gets it downloaded by pnpm on first use. |
| Agents report `jq: command not found` (exit 127) when processing JSON in Bash | The image ships `jq` (next to `rg`, `node`, `php`); an image built before that has none: rebuild with `docker compose up -d --build`. `python3` is deliberately not installed (image size); the shared agent prompt in `WORKFLOW.md` tells agents to use `jq` or `node` instead. |

## Security

- **Non-root:** Symphony and the agents run in the container as the user `symphony` (UID/GID from the build args), not
  as root. `/app` belongs to root and is read-only for `symphony`: agents cannot modify Symphony itself.
- **`GITHUB_TOKEN`** stays in the Symphony process and is removed from the environment of agents and hooks. The checks
  additionally receive neither `ANTHROPIC_API_KEY` nor `CLAUDE_CODE_OAUTH_TOKEN`.
- **`CLAUDE_CODE_OAUTH_TOKEN` and the SSH key** are reachable by the agent. So give the key only the permissions it
  needs: one deploy key per repository, or a machine user that can only write to the repositories being worked on. No
  personal key.
- **Dashboard:** It is only reachable through Traefik with a login. The Compose file has no `ports:`, Symphony has no
  login of its own, and **Retry** is only possible with a matching `Origin` (protection against CSRF). Keep the login
  (BasicAuth or forward auth): without it, anyone on the network could restart workers.
- **HTTP only (`TRAEFIK_TLS=false`):** The BasicAuth password, the dashboard data and the retry request travel
  unencrypted over the network. Use this only in a trusted LAN, never over the internet; there HTTPS with a certificate
  remains mandatory.
- **Obsidian (profile `brain`):** Only reachable through Traefik over HTTPS with the dashboard login, no `ports:`. It is a
  whole desktop in the browser, so keep it in a trusted LAN. Whoever opens it can edit the whole vault.
- **No Docker socket:** Do not mount `/var/run/docker.sock` into the container. Whoever can reach it has root on the
  host.
- **Profile `ci` (Docker-in-Docker):** The `dind` sidecar runs `privileged`. Whoever reaches its daemon
  (`tcp://docker:2376` with the client certs in `/certs/client`) is effectively root on the host. The certs are mounted
  read-only into `symphony`, and agents and checks run there as the same user (UID 1000): an agent can read them and
  use the daemon too. Keeping `DOCKER_HOST` out of the container's environment prevents accidents,
  but it is not a security boundary. Switch the profile on only for boards whose issues you trust as much as shell
  access to the host.
- **Trust:** Issue texts are untrusted input. Only work on boards whose issues you trust. More details:
  [Security](usage.md#security).

← [Documentation](index.md) · Back: [Getting Started](getting-started.md)
