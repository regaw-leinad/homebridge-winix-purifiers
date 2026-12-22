# Reporting a bug

Check [Troubleshooting](https://github.com/regaw-leinad/homebridge-winix-purifiers#troubleshooting) first. If that doesn't cover it, [open a bug report](https://github.com/regaw-leinad/homebridge-winix-purifiers/issues/new?template=bug-report.yml). For questions, use [Discussions](https://github.com/regaw-leinad/homebridge-winix-purifiers/discussions).

## What a report needs

| | Where to find it |
| --- | --- |
| **What happened** | What you did, what you expected, what happened instead, and when it started |
| **Plugin version** | The plugin's card in the Homebridge UI, or `npm ls -g homebridge-winix-purifiers` |
| **Purifier model** | The Winix app or the label on the purifier, for every model affected |
| **Logs** | The Homebridge UI's log viewer. Copy the lines from around the problem as text |
| **Separate Winix account** | Whether Homebridge has [its own Winix account](separate-winix-account.md) or shares the one in the Winix app |

Also useful: whether Live Updates is on, how Homebridge runs (Docker, Raspberry Pi image, HOOBS and so on), and the Homebridge and Node.js versions from the UI's status page.

## Debug info

The plugin's settings have a "Debug info for a bug report" link. It shows your settings and, for each purifier, the model, what Winix says the model supports and what the purifier reports right now. Click Copy and paste it into the report.

It leaves out your Winix login, device IDs and the names you gave your purifiers.

## Debug logs

Debug logs show what Winix answered. Turn on Homebridge's debug mode in the Homebridge UI's settings, restart, and make the problem happen again. Turn it off afterwards.

## Before you post

Remove passwords, tokens, your email and device IDs from logs. If you paste your config instead of the debug info, leave out the `auth` block.

## Filing from the command line or with an AI agent

Issues created with `gh issue create` or the API skip the form, so put the same things in the body under these headings, and add the `bug` label:

```markdown
### What happened

### Plugin version

### Purifier model

### Logs

### Does Homebridge use its own Winix account?

### Debug info
```

Paste log lines as they are. A guess at the cause is welcome, but keep it separate from the logs.
