# Security Policy

## Supported versions

Only the latest release gets security fixes.

| Version | Supported |
| ------- | --------- |
| 0.1.x   | yes       |
| older   | no        |

## Reporting a vulnerability

Please report it privately through GitHub's
[private vulnerability reporting](https://github.com/MmuradC/llama-cpp-integrations/security/advisories/new)
(the **Security** tab, **Report a vulnerability**), not in a public issue.

Include what you found, how to reproduce it, and which version and system you used.
You can expect an answer within a week. If the report is accepted, a fix is released
as soon as it is ready and you are credited in the changelog, unless you prefer not to be.

## What the panel protects, and what it does not

The panel backend has no login page, but it has a token. It is meant for one person's machines:

- By default it listens on `127.0.0.1` only.
- Running commands, reading or writing files on a device, changing API keys and
  restarting the panel are only accepted from this machine. The remote-model relay
  (`/v1/chat/completions`) is only accepted from loopback, where `llama-server` calls it.
- Requests whose `Host` is an unknown name (DNS rebinding) or whose `Origin` is a site
  not in `allow_origins` are refused.

- Every request that is not from this machine (another computer, or a reverse proxy
  that keeps the public `Host` or sends forwarding headers) must carry the panel token
  as `Authorization: Bearer <token>`. It is `PANEL_TOKEN`, or a random value stored in
  `mcp-secrets/panel-token` (mode 0600) on first start. Only `/api/health` and CORS
  preflights are open.

With `install.py --listen` (or `panel_host`) the panel answers other machines. Whoever
has the token can read and change your synced chats and group settings, list the folders of
the devices you added, add SSH devices and confirm or abort pending file writes. The
token travels in clear text over plain HTTP, so only listen on a network you trust,
such as your own Tailscale tailnet, never on a public address, and put TLS in front of
it if the network is shared. Treat the token like a password: anyone who reads it (a
shell history, a shared link with `#panel-token=`) has the same access.
