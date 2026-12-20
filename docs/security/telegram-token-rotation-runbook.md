# Telegram bot token rotation and revocation runbook (cra_harvester)

Scope: the Telegram bot token committed in the public repo `cmiller9851-wq/cra_harvester`.
Never paste the token into chat, tickets, logs, or commits. Store it only in a secret store.

## 1. Revoke the exposed token now (Telegram @BotFather)
1. Open Telegram, go to @BotFather, send `/mybots`.
2. Select the harvester bot (@cra_harvester_bot).
3. Tap **API Token**, then **Revoke current token**, and confirm.
4. BotFather immediately invalidates the old token everywhere, including every public GitHub commit, fork, cache, and running process that still uses it.
5. Copy the new token directly into the secret store in step 2. Do not paste it anywhere else.

Revocation is the only step that actually neutralizes the exposure. Removing the token from files or history does not, because public history may already have been copied.

## 2. Store the new token in the secret store
- Runtime hosts (Replit Secrets / Render Environment / Fly secrets): set `TELEGRAM_BOT_TOKEN` to the new token, and set `TELEGRAM_ORIGIN_ID` to the numeric owner chat ID used by `local_trap.py` and `listener.py`.
  - Fly: `fly secrets set TELEGRAM_BOT_TOKEN=<paste at prompt> TELEGRAM_ORIGIN_ID=<owner chat id> --app <app>`
  - Render: Dashboard, service, Environment, add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ORIGIN_ID`.
  - Replit: Tools, Secrets, add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ORIGIN_ID`.
- GitHub Actions: no workflow in this repo uses the Telegram token today. If one ever needs it: repo Settings, Secrets and variables, Actions, New repository secret, name `TELEGRAM_BOT_TOKEN`, and reference it only as `${{ secrets.TELEGRAM_BOT_TOKEN }}`.
- Legacy names `TELEGRAM_TOKEN` and `BOT_TOKEN` (and `CHAT_ID`) are still accepted from the environment for compatibility. Prefer the new names.
- After the new token is in place, restart the bot processes. Verify the bot responds to its owner, and that a request with the old token gets 401 from Telegram (do not print either token).

## 3. Remove the token from source and, optionally, from history
- Push and merge the local branch `security/rotate-telegram-token` (fail-closed env-only loading, attached_assets redacted, regression test). Requires Cory's go-ahead.
- History scrub (optional after revocation, destructive, requires Cory's explicit confirmation):
```bash
git clone --mirror https://github.com/cmiller9851-wq/cra_harvester.git cra_harvester-scrub.git
cd cra_harvester-scrub.git
git filter-repo --replace-text ../telegram-replacements.txt   # file maps the literal token to ***REDACTED_TELEGRAM_TOKEN***; build it locally from the secret store, never commit it
git push --force --mirror origin
```
  Force-pushing rewrites every branch and needs branch protection lifted temporarily. Old commits can remain reachable through GitHub pull-request refs and caches, so ask GitHub Support to purge cached views if needed. Coordinate with anyone holding clones.
- Delete the old local copies on the box that still contain the literal (`/workspace/tri-demo-xref/cra_harvester`, `/workspace/app-assembly/github/cra_harvester`, `/workspace/app-assembly/node-runs/cra_harvester`, `/workspace/money-trace/repos/cra_harvester`, `/workspace/script-map/gh/cra_harvester__local_trap.py`) only with Cory's go-ahead.

## Runtime behavior after the fix
- `bot.py`, `local_trap.py`, `listener.py`: read the token only from the environment; exit 1 with a message that never contains the token if it is missing, empty, or malformed. `local_trap.py` and `listener.py` also exit 1 if the origin chat ID is not set.
- `server/harvest.ts`: reads the token only from the environment, disables Telegram if it is missing or malformed, and redacts polling and harvest error logs.
- `tests/test_telegram_zero_exposure.py`: checks fail-closed exits, redaction, and that no tracked file contains a token-shaped literal.
