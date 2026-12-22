<p align="center">
  <img src="https://raw.githubusercontent.com/regaw-leinad/homebridge-winix-purifiers/main/assets/icon.png" alt="Winix" width="120">
</p>

<h1 align="center">Winix Air Purifiers for Homebridge</h1>

<p align="center">
  Control and monitor your Winix air purifiers in Apple Home, with changes showing up the moment they happen.
</p>

<p align="center">
  <a href="https://github.com/homebridge/homebridge/wiki/Verified-Plugins"><img src="https://img.shields.io/badge/homebridge-verified-blueviolet?style=for-the-badge&logo=homebridge" alt="Verified by Homebridge"></a>
  <a href="https://www.npmjs.com/package/homebridge-winix-purifiers"><img src="https://img.shields.io/npm/v/homebridge-winix-purifiers?style=for-the-badge&label=npm&logo=npm" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/homebridge-winix-purifiers"><img src="https://img.shields.io/npm/dt/homebridge-winix-purifiers?style=for-the-badge&logo=icloud" alt="npm downloads"></a>
</p>

## Highlights

- **Live updates.** Press a button on the purifier, change something in the Winix app, or let Auto mode ramp the fan up, and the Home app follows. No waiting on a poll.
- **Works with any Wi-Fi Winix purifier.** Each purifier gets the tiles it reports to Winix, so there is no supported-models list to wait on.
- **Finds your purifiers for you.** Sign in once and every purifier on the account is added, and new ones show up on their own.
- **Only the tiles you want.** Air quality, ambient light, Plasmawave, Auto, Sleep, child lock and the display light are each a switch in the settings.
- **Filter life and a change alert.** Uses the filter period Winix reports for your purifier, with an alert at the percentage you choose.
- **Looks after itself.** It stays signed in without you, and if the live connection drops, polling takes over and hands back when it returns.

Running Home Assistant too? See [Winix Air Purifiers for Home Assistant](https://github.com/regaw-leinad/homeassistant-winix-purifiers).

## Before you start

> [!IMPORTANT]
> **Use a separate Winix account for Homebridge.** Winix allows one active session per account, so sharing an account between the Winix app and Homebridge keeps logging one of them out.
>
> 1. Create a second Winix account with a different email.
> 2. In the Winix app, share your purifiers from your main account to the new one.
> 3. Use the new account when you set up this plugin.
>
> It's a tedious one-time step, and it saves you from fixing logins over and over. The [wiki has it step by step](https://github.com/regaw-leinad/homebridge-winix-purifiers/wiki/Alternate-Winix-Account:-Creating-and-Linking).

## Installation

In the Homebridge UI, open **Plugins**, search for **Winix Air Purifiers** and select **Install**.

Needs Node.js 22 or newer and Homebridge 1.7 or newer, including Homebridge 2.

## Setup

Open the plugin's settings in the Homebridge UI, sign in with your Winix account, and restart Homebridge. Every purifier on the account is added on its own.

<p align="center">
  <img src="https://raw.githubusercontent.com/regaw-leinad/homebridge-winix-purifiers/main/assets/link-account.gif" alt="Linking a Winix account in the plugin settings">
</p>

> [!TIP]
> Set the `WINIX_ENCRYPTION_KEY` environment variable for Homebridge to your own secret. Your Winix password and login token are stored encrypted, and without this variable they are encrypted with a default key that is the same for everyone. The [Homebridge wiki](https://github.com/homebridge/homebridge/wiki) covers setting environment variables.

Using HOOBS, or editing `config.json` by hand? See [Manual configuration](https://github.com/regaw-leinad/homebridge-winix-purifiers/blob/main/docs/manual-configuration.md).

## What you get

Each purifier is one accessory. The air purifier tile is always there. The rest are off until you turn them on in the settings, and a tile is skipped on purifiers that don't have the feature.

| Tile | In the Home app | Setting |
|------|-----------------|---------|
| Air purifier | Power, Auto or Manual, and fan speed: Sleep, Low, Medium, High, Turbo | Always on |
| Filter | Filter life remaining and a change-filter alert, on the purifier tile | Always on |
| Air quality | Air quality sensor, with PM2.5 when the purifier measures it | Air Quality Sensor |
| Ambient light | Light sensor, in lux | Ambient Light Sensor |
| Plasmawave | Switch | Plasmawave Switch |
| Auto | Switch for Auto mode, handy for scenes and automations | Auto Switch |
| Sleep | Switch for Sleep mode | Sleep Switch |
| Display light | Dimmable light for the purifier's display: off, low, medium, high | Display Light |
| Child lock | Switch | Child Lock Switch |

## Options

| Option | Default | What it does |
|--------|---------|--------------|
| Filter Replacement Indicator Percentage | 10 | Filter life at or below this turns on the change-filter alert. |
| Live Updates | On | Listens for changes from Winix as they happen. Turn it off to use polling only. |
| Live Report Interval | 300 seconds | With live updates on, how often each purifier is asked for a full reading. Minimum 60. |
| Poll Interval | 90 seconds | How often to ask Winix for status when polling. It can be raised but not lowered, because Winix rate limits status requests per purifier. |
| Device Refresh Interval | 60 minutes | How often to check your Winix account for added or removed purifiers. |

Each purifier can also have its own names and serial number under **Device Overrides**.

## How updates work

The plugin keeps a live connection to Winix, the same one the Winix app uses. Winix pushes a message whenever a purifier changes, and the Home app shows it right away. Every 5 minutes the plugin also asks each purifier for a full reading, to pick up slow drift in the sensors.

If the live connection can't be opened or stays down, the plugin polls instead (every 90 seconds by default) and switches back on its own when the connection returns. Changes you make from the Home app always show immediately.

A purifier that is unplugged or off Wi-Fi shows **No Response** instead of its last state.

## Troubleshooting

<details>
<summary><b>I keep getting logged out, or purifiers stop responding</b></summary>

This is usually the one-session limit. Use a [separate Winix account](#before-you-start).

</details>

<details>
<summary><b>A purifier shows No Response</b></summary>

Winix reports it isn't connected, usually because it's unplugged or off Wi-Fi. Check the purifier in the Winix app.

</details>

<details>
<summary><b>The switches are all named "Switch"</b></summary>

Restart Homebridge. The Home app sometimes shows generic names the first time an accessory is added.

</details>

<details>
<summary><b>There is no Auto/Manual control in the Home app</b></summary>

The Home app changes the purifier's controls once an accessory has more than one tile, for example with the air quality sensor turned on. Turn on the **Auto Switch** setting to get Auto as its own tile. There is more in [this issue](https://github.com/regaw-leinad/homebridge-winix-purifiers/issues/1).

</details>

<details>
<summary><b>I can't move a purifier into a room with the same name</b></summary>

Move it to a room with a different name first, then to the one you want. For example, a purifier named "Bedroom" goes to "Living Room", then to "Bedroom".

</details>

<details>
<summary><b>Child lock or the display light won't change</b></summary>

Like the Winix app, both only work while the purifier is on.

</details>

<details>
<summary><b>The log shows "Winix API transient" warnings</b></summary>

Those are brief Winix outages or rate limits. Purifiers keep their last state and recover on their own.

</details>

## Related projects

- [homeassistant-winix-purifiers](https://github.com/regaw-leinad/homeassistant-winix-purifiers): the same purifiers in Home Assistant.
- [winix-api](https://github.com/regaw-leinad/winix-api): the TypeScript library this plugin is built on.

## Acknowledgments

- [@banzalik](https://github.com/banzalik) wrote the first [Winix C545 Homebridge plugin](https://github.com/banzalik/homebridge-winix-c545).
- [@hfern](https://github.com/hfern) wrote the [Python driver and CLI for the Winix C545](https://github.com/hfern/winix), which this plugin's [authentication](https://github.com/regaw-leinad/winix-api) is heavily based on.
- [@jonnyborbs](https://github.com/jonnyborbs) for invaluable testing and feedback.
- [@martinianodl](https://github.com/martinianodl) discovered the separate Winix account setup.
- [@shyawnkarim](https://github.com/shyawnkarim), all around good guy and the first tester.

## License

[Apache 2.0](LICENSE)
