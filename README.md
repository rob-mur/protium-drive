# protium-drive

An unofficial third-party client that works with Proton Drive. It serves your Proton Drive over
local WebDAV through the official Proton Drive SDK, so stock `rclone mount` can mount it.

> This is a third-party application not officially supported by Proton.
> It is not made, endorsed or reviewed by Proton AG, and it uses no Proton
> logos or design elements. **Proton may still limit or block an unknown
> client** at any time, even one that follows every rule below.

`protium-drive --help` is the full reference for every command and flag. This README
shows how to use them together.

## Install

The flake builds a package that pins its own Bun and rclone. You need Nix with flakes, and
FUSE 3 on the computer: rclone mounts with `fusermount3`, which must be on `PATH` (on NixOS,
`/run/wrappers/bin/fusermount3`).

Install the `stable` tag. It names the release that was last promoted. Main's tip has not
been released yet. Nix reads a bare `ref=stable` as the branch `refs/heads/stable`, which
does not exist, so write the tag in full.

The repository is private, so Nix fetches it over ssh. The URL works only when the forge
accepts an ssh key of yours: add your public key to your account on forgejo.clarob.uk first.

Into your Nix profile:

```sh
nix profile add "git+ssh://forgejo@forgejo.clarob.uk:2222/rob/protium-drive?ref=refs/tags/stable"
protium-drive --version
```

A Nix older than the rename of `install` to `add` spells it `nix profile install`.

protium-drive was called proton-drive-mount before. The package still installs
`bin/proton-drive-mount` as a link to `bin/protium-drive`, and the flake still has the
`proton-drive-mount` package and app. An existing install keeps its login and key cache: the
state folder (`~/.local/state/proton-drive-mount`) and the keyring item keep the old name.

Or as an input of your own flake, for NixOS or home-manager:

```nix
inputs.protium-drive.url = "git+ssh://forgejo@forgejo.clarob.uk:2222/rob/protium-drive?ref=refs/tags/stable";

# then, in your configuration:
home.packages = [ inputs.protium-drive.packages.${pkgs.stdenv.hostPlatform.system}.default ];
```

## Sign in, once on each computer

```sh
protium-drive auth login
```

Run it and follow what it prints. Keep the command running until it exits; it then has saved
the session.

Proton limits each sign-in link to about 10 minutes. When a link times out, `auth login` prints a
new link, up to 3 links in about 30 minutes, as Proton's own apps do. When the third link times
out, it exits 1; run it again.

Each computer needs its own `auth login`. The session is saved on that computer only, in
`~/.local/state/proton-drive-mount/session.json` (`$XDG_STATE_HOME/proton-drive-mount`, or the
folder you give with `--state-dir`). Do not copy the session file to another computer; sign in
there instead.

To check the saved session:

```sh
protium-drive auth status
```

## Mount

```sh
protium-drive mount ~/ProtonDrive
```

`mount` starts the WebDAV serve and `rclone mount` with the tested settings, and mounts all of
"My files" at `~/ProtonDrive`. It creates the folder if it does not exist. It refuses (exit 2)
a folder that is not empty. Give `--root PATH` to mount only one folder inside "My files".

The mount logs `info: Mounting <url> at <folder>` when it starts rclone, then one
`info: Mounted at <folder>` line when the folder is mounted. Both go to stderr. A mount that a
killed run left on the folder does not count: the line waits for the new mount. If rclone ends
before the folder is mounted, there is no `Mounted at` line, and `mount` exits with an error.

Ctrl-C or SIGTERM stops the mount, and rclone unmounts the folder. A stop by SIGTERM, as
`systemctl stop` sends, exits 0.

A write waits in the cache folder until it reaches the Drive, and a stop does not wait for
it. The mount logs each file not yet on the Drive when it stops. The next mount with the same
cache folder, `--state-dir` and `--root` uploads it, also after a crash.

While it runs, the mount logs how many uploads are pending, at info, once a minute:

```
info: 3 uploads pending
info: 1 upload pending
info: 0 uploads pending
```

It logs the first count a minute after it mounts, also when it is 0. After that, it logs a count
each minute while some uploads are pending, and one `0 uploads pending` when all of them are on
the Drive. Before you stop the mount, wait for `0 uploads pending`.

The mount uploads a file 2 seconds after the last program closes it. When a program opens the
file again before the upload starts, the 2 seconds start again.

`df ~/ProtonDrive` shows your Proton storage: the size is your plan's storage, and the available
space is what is left of it. The numbers can be up to 10 minutes old, because the serve asks
Proton for them at most once every 10 minutes. rclone keeps them for `--dir-cache-time` on top.

When your Proton storage is full, Proton refuses each upload. The serve answers 507, and the
mount logs one warning for each refused try, for example:

```
warn: PUT /Photos/new.jpg: Proton storage is full: ...
```

Nothing is lost: the write stays in the cache and counts as a pending upload. rclone tries it
again, at longer and longer intervals, up to every 5 minutes. Once you free space on Proton, the
next try uploads it.

Proton also refuses some writes for a reason you can fix: a file larger than your plan allows,
a folder that holds as many items as Proton allows, or a new folder too deep in the tree. An
upload that Proton refuses for one of these reasons also stays in the cache as a pending upload,
and rclone tries it again. The mount logs one warning for each refused try, with the path, Proton's code and
Proton's reason, for example:

```
warn: PUT /Photos/big.mov: Proton refused the write (code 200003): ...
```

An upload that moves no bytes for 4 minutes fails with 504, and rclone tries it again. An
upload that waits behind other uploads fails only when none of them moves for 4 minutes. If
you run `serve` with your own rclone, give rclone `--timeout 1h`, as `mount` does. Then rclone
does not end a slow upload before the serve answers. Give rclone the serve's token too, as
`bearer_token` (see [Security model](#security-model)).

## Cache settings

| Flag | Default | What it does |
|---|---|---|
| `--dir-cache-time DURATION` | `30s` | How long the mount trusts a folder listing before it asks again, so how soon a change from another device shows. Give a long time, such as `1000h`, for a mount that only this computer changes. |
| `--vfs-cache-max-size SIZE` | `6G` | The most file content the mount keeps on disk, such as `512M` or `6G`, or `off` for no limit. rclone drops a cached file it has not used for 1h. |
| `--cache-dir DIR` | rclone's own: `$RCLONE_CACHE_DIR`, else `$XDG_CACHE_HOME/rclone` (`~/.cache/rclone`) | Where the mount keeps its cache, including writes not yet on the Drive. |

For example:

```sh
protium-drive mount ~/ProtonDrive --dir-cache-time 5m --vfs-cache-max-size 20G \
  --cache-dir ~/.cache/proton-drive-mount
```

A `--dir-cache-time` that is not a duration stops `mount` with exit 2 before it serves
anything. To change a setting of the user service, edit its `ExecStart=` line, then run
`systemctl --user daemon-reload` and `systemctl --user restart protium-drive`.

## Run it as a user service

protium-drive ships no unit file. This is an example systemd user unit; copy it to
`~/.config/systemd/user/protium-drive.service`, or write the same in your home-manager
config (`systemd.user.services.protium-drive`).

```ini
[Unit]
Description=Proton Drive at ~/ProtonDrive

[Service]
Type=exec
# With `nix profile add`. From a flake input, use the package's bin/protium-drive.
ExecStart=%h/.nix-profile/bin/protium-drive mount %h/ProtonDrive --cache-dir %h/.cache/proton-drive-mount
# Optional: only for units that must start after the folder is mounted (After=protium-drive.service).
#ExecStartPost=/bin/sh -c 'until mountpoint -q %h/ProtonDrive; do sleep 1; done'
Restart=on-failure
RestartSec=10s
# Exit 3 means the session needs a new login. A restart cannot fix that.
RestartPreventExitStatus=3
# SIGTERM goes to mount only. mount stops rclone itself, so the folder unmounts.
KillMode=mixed
# Give mount time to unmount before systemd kills everything.
TimeoutStopSec=45s

[Install]
WantedBy=default.target
```

Then:

```sh
systemctl --user daemon-reload
systemctl --user enable --now protium-drive
journalctl --user -u protium-drive -f
```

The unit has no `ExecStop=`. `systemctl --user stop protium-drive` sends SIGTERM, which
unmounts the folder, and `mount` exits 0.

The unit must be able to find `fusermount3` on its `PATH`. On NixOS, the user manager's `PATH`
has `/run/wrappers/bin`. If it does not on your system, add an `Environment=PATH=...` line.

## Switch from another mount

A mount from another backend, such as rclone's `protondrive` backend, keeps each write in its
own cache until it uploads it. protium-drive cannot take over that cache. If you stop the
old mount while it still has files to upload and then start protium-drive, those files do
not reach the Drive. Empty the old mount's upload queue first.

Before you start, install protium-drive and run `auth login` with the same Proton account,
as the user that will run the mount. The examples below use an old mount of the rclone remote
`proton:` at `/mnt/proton`. Use your own names.

1. Stop every program that writes to the mount. Keep the old mount running.
2. Wait until the old mount has uploaded all its files. If it runs with rclone's remote control
   (`--rc`), ask it:

   ```sh
   rclone rc vfs/stats
   ```

   Wait until `diskCache` shows `"uploadsQueued": 0` and `"uploadsInProgress": 0`. A file waits
   in the queue for `--vfs-write-back` after it closes, so this can take a few seconds. If
   `"erroredFiles"` is not 0, a file did not upload: read the old mount's log and fix that first.
   If the remote control serves more than one mount, add `fs=proton:` (`rclone rc vfs/list`
   names them).
3. Stop the old mount: stop its service, or its rclone process. Disable the service, so that it
   does not start again on the same folder.
4. Look in the old mount's cache for files not yet uploaded. This check also works when the old
   mount ran without `--rc`. rclone keeps a record of each cached file under `vfsMeta` in its
   cache folder (its `--cache-dir`, by default `~/.cache/rclone` of the user that ran it), and
   marks a file that is not yet uploaded `"Dirty": true`:

   ```sh
   grep -rlE '"Dirty": *true' ~/.cache/rclone/vfsMeta/proton
   ```

   No output means that no write waits. If it names a file, do not start protium-drive:
   start the old mount again and go back to step 2.
5. Start protium-drive on the same folder, for example with the user service above:
   `protium-drive mount /mnt/proton`.

When the switch works, you can remove the old cache (`~/.cache/rclone/vfs/proton` and
`~/.cache/rclone/vfsMeta/proton`) to free its disk space.

What `mount` checks itself when it starts:

- The mountpoint must be an empty folder. It refuses (exit 2) a folder that is not empty, so it
  refuses a folder where the old mount still runs and shows your files.
- If the mountpoint is a symlink, `mount` mounts on the folder it points to and names that
  folder in its `Mounting` and `Mounted at` lines. It refuses (exit 2) a symlink whose target does
  not exist.
- If a killed mount left the folder mounted ("Transport endpoint is not connected"), it unmounts
  the folder with `fusermount3 -u -z` and continues. The killed mount's cache stays on disk.
- It uploads the writes an earlier protium-drive mount left, when the cache folder,
  `--state-dir` and `--root` are the same.

What you must check, because `mount` does not:

- That the old mount's cache has no file not yet uploaded (steps 2 and 4). `mount` does not read,
  upload or remove another backend's cache, also when it is in the same `--cache-dir`, and it does
  not tell you that such a cache exists.
- That no program writes to the folder while you switch (step 1).
- That the old mount does not run anywhere else with the same remote, such as on another folder.

## Sign in again

When Proton refuses the saved session, at the start or while it runs, `mount` and `serve` exit
3. The service then stays stopped, and `journalctl --user -u protium-drive` tells you to
run `auth login`.

```sh
systemctl --user stop protium-drive
protium-drive auth logout        # optional: auth login replaces the session anyway
protium-drive auth login
systemctl --user restart protium-drive
```

## Security model

- The serve listens on `127.0.0.1` only, unless you give `--host`. It answers only requests
  that name `localhost`, `127.0.0.1`, `::1` or the listen address, so a web page cannot reach it
  by a DNS name.
- `mount` makes a new credential each run and gives it to rclone in rclone's environment, never
  on a command line. The port refuses every request without it, so another program or user on
  the computer cannot use the mount's port.
- A standalone `serve` refuses (401) every request that does not carry
  `Authorization: Bearer TOKEN`. By default TOKEN is the content of `serve-credential` in the
  state folder. The first `serve` makes that file with a new random token and mode 0600, and
  later runs use the same token. The serve logs the path of the file when it starts. Give your
  WebDAV client the same token, for example rclone's `bearer_token`. To use a token of your own,
  give `--credential-file PATH`: TOKEN is the content of the file, with the whitespace around it
  trimmed. The token never goes on the command line, where other users can read it with `ps`.
  The serve does not start (exit 1) if the file is missing or empty, or if group or other can
  use it. Make the file with `chmod 600`. `mount` ignores this option.
- `serve --no-credential` answers every request that names a loopback address, with no token.
  Then any program or user on the computer can use your Drive through the port. The serve
  refuses (exit 2) `--no-credential` together with `--credential-file`, or with a `--host` that
  is not loopback. With another `--host`, the token and your files cross the network without
  encryption, and the serve logs a warning.
- The session file `session.json` has mode 0600, in a state folder with mode 0700. Only you can
  read it. It holds the refresh token and the key password, so anyone who can read it has full
  access to your Proton account.
- Unlocking a node key can take about 0.4 s of CPU. To skip that work after a restart,
  `serve` and `mount` keep unlocked node keys in `key-cache.json` in the state folder, with
  mode 0600. Each key is encrypted with AES-256-GCM under a secret that your desktop keyring
  holds, as the item `proton-drive-mount` / `key-cache`, so the file is of no use without
  that keyring. If no keyring is reachable, for example on a host with no Secret Service,
  the unlocked keys stay in memory only and every key is unlocked again after a restart.
- `auth logout` deletes the session file, the saved listings, `key-cache.json` and its
  keyring item. It does not call Proton, so Proton keeps the session until it expires.
  Revoke it in your Proton account settings to end it sooner.

## Uninstall

```sh
systemctl --user disable --now protium-drive        # unmounts ~/ProtonDrive
journalctl --user -u protium-drive -n 50            # check that no file is "not yet on the Drive"
protium-drive auth logout
rm ~/.config/systemd/user/protium-drive.service
systemctl --user daemon-reload
rm -r ~/.local/state/proton-drive-mount             # the state folder
rm -r ~/.cache/proton-drive-mount                   # the cache folder you gave with --cache-dir
nix profile remove protium-drive                    # the name "nix profile list" shows
```

Do not remove a shared `~/.cache/rclone`: other rclone remotes can use it. Give `--cache-dir`,
as the example unit does, so that you can remove the cache folder whole.

A file still in the cache folder is lost when you remove the folder. Start the mount again and
let it upload first.

## Exit status

| Status | Meaning |
|--------|---------|
| 0 | Success. |
| 1 | An error. For example, another protium-drive process holds the state directory: `auth login` and `auth logout` refuse while a `serve` or `mount` runs, and name its process id. |
| 2 | Usage error. |
| 3 | Needs login. `serve` or `mount` found no session, or Proton refused the stored session at the start or while it ran. Run `protium-drive auth login`, then start it again. |
| 130 | Interrupted. |

A user service should not restart on 3: with systemd, set `RestartPreventExitStatus=3`.

## Rules every change keeps

From the [SDK README](https://github.com/ProtonDriveApps/sdk#usage-guidelines-for-personal-projects):

- All Drive calls go through `@protontech/drive-sdk`; login and keys use Proton's account module,
  vendored unchanged in `vendor/`.
- The API host is Proton's official one, and nothing can change it.
- Every request identifies this client honestly:
  `x-pm-appversion: external-drive-protiumdrive@<version>-<channel>`. Never send a Proton or
  rclone client name, and never change the value to get around a block.
- Event-based sync, no recursive polling; back off on 429.
- `--help` and `auth login` print the third-party notice above.

No automated test reaches Proton. The suite runs against a fake Drive; a live test against a real
account is run by hand.

## Development

```sh
devenv shell                # bun, rclone, actionlint, and cd-pipeline's cd-run and built-ins
cd-run ci:commit            # what a merge request's ci:commit runs
```

The product grows one ticket at a time, each one scenario first, through
[cd-pipeline](https://forgejo.clarob.uk/rob/continuous-delivery).

| Path | Lane | What |
|---|---|---|
| `src/` | implementation | The product. Unit tests sit beside the code as `*.test.ts`. |
| `flake.nix`, `nix/`, `package.json`, `bun.lock`, `patches/`, `vendor/` | implementation | The build: what a consumer gets at a rev. |
| `spec/` | frozen | The acceptance suite: cucumber-js 13 under Bun. Features in `spec/features/`, the DSL layer (the `DriveWorld`) in `spec/steps/`, the Send arm in `spec/support/send/`. |
| `spec/frozen.lock.json` | frozen | Each scenario's expected status. |
| `fake-drive/` | frozen | The test-only Receive arm. |
| `cd-pipeline/`, `.forgejo/`, `tasks/`, `devenv.*` | pipeline | The pipeline: freeze manifest, release toolchain, workflows, verb tasks. |

`cd-pipeline/freeze-manifest.json` decides each path's lane, and the freeze gate refuses a
commit that touches two of frozen, implementation and pipeline.

Run one scenario against a built package:

```sh
nix build .#default
(cd spec && bun install)
PDM_BINARY=$PWD/result/bin/protium-drive PDM_REVISION=$(git rev-parse HEAD) \
  bun spec/node_modules/.bin/cucumber-js --config spec/cucumber.mjs --tags '@id:binary-reports-its-revision'
```

## License

protium-drive is licensed under AGPL-3.0-only; see `LICENSE`. `vendor/` keeps its MIT code © Proton AG, with its license files.
