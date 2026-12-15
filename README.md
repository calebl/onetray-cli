# onetray-cli

Command-line client for [onetray](https://onetray.app): sign in with a device code and follow your tray from a terminal.

`onetray follow` prints each new tray item as it arrives, or appends it to a JSON Lines file. It keeps a cursor,
so after a restart, a sleep or a server outage it catches up from where it stopped without skipping anything.
The JSON Lines sink also avoids repeating the last delivered event; terminal output is at-least-once and may
repeat that event after a crash. Sign-ins are approved on the website, use short-lived tokens with a rotating
refresh token, and can be revoked from the Accounts page at any time.

## Install

Node.js 22.12 or newer is required. There are no runtime dependencies.

```sh
npm install -g github:calebl/onetray-cli
onetray --version
```

Or from a checkout:

```sh
git clone https://github.com/calebl/onetray-cli.git
cd onetray-cli
npm ci          # also builds dist/
npm link        # puts `onetray` on your PATH
```

## Sign in

```sh
onetray login
```

This starts a device login on `https://onetray.app` and prints a link and a code:

```
To sign in, open https://onetray.app/device and enter the code KQJM-TZPB
Waiting for approval (the code works for 10 minutes)...
Signed in as you@example.com on https://onetray.app (profile "default")
```

Open the link in any browser where you are signed in to onetray, check the code and the terminal's label, and
choose Approve. The terminal finishes on its own. It works over SSH and on machines without a browser.

- `--server <url>` signs in to another onetray server (https; plain http is accepted only for `localhost`).
- `--label <text>` sets how the sign-in is listed on Accounts (default: the host name and profile).

The sign-in is read only: it can read your new items and record how far it has read, nothing else. The access
token lasts an hour and is refreshed automatically, shortly before it ends or when the server refuses it; each
refresh replaces the refresh token too. A refresh token unused for 30 days ends, and then `onetray login` is
needed again.

```sh
onetray whoami      # who this profile is signed in as, the stream head, and each consumer's progress
onetray logout      # revoke this sign-in on the server and remove its tokens from this machine
```

## Profiles

Every command takes `-P, --profile <name>` (default `default`, or `$ONETRAY_PROFILE`). Each profile has its own
server, sign-in and cursors, so one machine can follow several accounts or servers:

```sh
onetray -P work login --server https://tray.example.com
onetray -P work follow
onetray profiles    # list profiles; * marks the selected one
```

Profile names are 1 to 64 letters, digits, dots, dashes or underscores, starting with a letter or digit.

## Follow

```sh
onetray follow                         # new items to the terminal
onetray follow --jsonl ~/tray.jsonl    # or append each event as one JSON line
```

Each event looks like this in the terminal:

```
#42 2026-12-15T10:02:11Z [basecamp] Pat Example mentioned you in Launch
  Final copy for the landing page
  Can you look at the hero text before Friday?
  https://3.basecamp.com/...
```

Progress and problems go to stderr, events to stdout. Text from the server is shown on single lines with control
characters removed. In the JSON Lines file each line is the event exactly as the server sent it:
`{"seq", "event", "via", "at", "item"}`.

| Option | Meaning |
| --- | --- |
| `--jsonl <file>` | append events to `<file>` (created 0600; an existing file must also be 0600) instead of printing them |
| `--consumer <name>` | the name this stream's cursor and acknowledgements are kept under (default: the host name) |
| `--from <seq\|head>` | start after event `<seq>`, or from now with `head`, replacing the saved cursor |

### Where it starts, and restarts

On start, follow takes the first of:

1. `--from`, when given;
2. the cursor saved on this machine for this profile and consumer;
3. the server's acknowledgement for this consumer (`onetray whoami` lists them), so a fresh install of the same
   consumer resumes where the old one stopped;
4. the stream's newest event: a brand-new consumer starts from now and does not replay history.

A saved cursor is used only when both its server and user match the current sign-in; changing either starts as a
new consumer instead of reusing another stream's position.

It then reads the events after the cursor, delivers each one, and saves the cursor after each delivery by
writing a temporary file and renaming it over the old one. A crash between delivery and the save replays only
that event. Terminal output may therefore print it again. The JSON Lines sink compares the replay with the last
complete record and skips an exact match, and drops a partial last line left by a crash mid-write. Use one JSONL
file per profile/server; stream identity is not stored in the file. Replay detection reads at most the last 1 MiB,
so a record larger than that is not deduplicated. When a read is complete it reports the cursor to the server
(`ack`), best effort.

Only one follow runs per profile and consumer at a time: a second one exits with an error. If a process dies
without removing its lock, the error names the stale lock file to remove before restarting. To run two sinks side
by side, give each its own `--consumer`:

```sh
onetray follow --consumer laptop-terminal
onetray follow --consumer laptop-archive --jsonl ~/tray.jsonl
```

### Gaps

A gap is never crossed silently. If the server ever stops keeping events that the cursor has not reached, follow
prints `FAILED` with the first event still kept and exits with code 4. Run it again with `--from <that seq>` to
accept the gap and continue.

### Running it unattended

follow retries network errors, rate limits and server errors on its own, with backoff, and stops after the
current read on SIGINT or SIGTERM. A systemd user service:

```ini
# ~/.config/systemd/user/onetray-follow.service
[Unit]
Description=Follow onetray

[Service]
ExecStart=%h/.local/bin/onetray -P default follow --jsonl %h/tray.jsonl
Restart=on-failure
RestartSec=30
# 3 (sign in again) and 4 (a gap) need a person; restarting would not help.
RestartPreventExitStatus=3 4

[Install]
WantedBy=default.target
```

## Dry run

`--dry-run` works with every command. follow then reads and logs only: it saves no cursor, sends no
acknowledgement, writes no file and takes no lock. `login --dry-run` and `logout --dry-run` say what they would do
without contacting the server. Authenticated dry runs use the current access token without refreshing it, so
no rotated credentials are written.

## Doctor

```sh
onetray doctor
```

checks the Node version, the profile file and its permissions, the tokens (by presence and end time only), the
state directory, cursors and locks, and that the server accepts the sign-in. With `--dry-run`, the state directory
writability probe is reported as not tested.

## Files

| What | Where |
| --- | --- |
| profile and tokens | `$XDG_CONFIG_HOME/onetray/profiles/<profile>.json` (default `~/.config/onetray/...`), mode 0600 |
| cursors and locks | `$XDG_STATE_HOME/onetray/<profile>/<consumer>.cursor`, `refresh.lock` and `follow-locks/<consumer>.lock` (default `~/.local/state/onetray/...`) |

`ONETRAY_CONFIG_DIR` and `ONETRAY_STATE_DIR` replace the `onetray` directories. Tokens are never printed or
logged; a profile or JSONL file that other users can read is refused until it is `chmod 600` again.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | done |
| 1 | an error (the message says which) |
| 2 | a usage error |
| 3 | the sign-in is missing, revoked or expired: run `onetray login` |
| 4 | the stream has a gap: see [Gaps](#gaps) |

## Development

```sh
npm ci
npm test        # builds, then runs the tests against a local fake server
```

The tests never contact a real server. The server's API is described in onetray's `docs/onetray.md`, section
"Command-line sign-ins".

## License

[MIT](LICENSE)
