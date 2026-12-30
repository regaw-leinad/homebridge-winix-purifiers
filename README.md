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
  <a href="https://github.com/regaw-leinad/homebridge-winix-purifiers"><img src="https://img.shields.io/github/stars/regaw-leinad/homebridge-winix-purifiers?style=for-the-badge&logo=github" alt="GitHub stars"></a>
</p>

- **Live updates.** Changes made on the purifier or in the Winix app show up in the Home app right away.
- **No rate limit errors (429).** Status arrives over a live connection, not through the requests Winix limits.
- **Scenes and automations that just work.** Set several things on a purifier at once and all of them take effect.
- **Commands that stick.** Each change is checked on the purifier and sent again if it didn't take.
- **Any Wi-Fi Winix purifier.** Each one gets tiles for the features it has, with no supported-model list to wait on.
- **Automatic discovery.** Every purifier on the Winix account is added, and ones you add later are picked up too.
- **Accurate status.** A purifier that is unplugged or off Wi-Fi shows as No Response, not as its last state.

Working well for you? [A star on GitHub](https://github.com/regaw-leinad/homebridge-winix-purifiers) helps other Winix owners find it.

## Getting started

> [!IMPORTANT]
> **Use a separate Winix account for Homebridge.** Winix allows one active session per account, so sharing one with the Winix app keeps logging you out. [Here's how to set one up.](https://github.com/regaw-leinad/homebridge-winix-purifiers/blob/main/docs/separate-winix-account.md)

1. In the Homebridge UI, open **Plugins**, search for **Winix Air Purifiers** and install it.
2. Open the plugin's settings and sign in with your Winix account.
3. Restart Homebridge.

Using HOOBS or editing `config.json` by hand? See [manual configuration](https://github.com/regaw-leinad/homebridge-winix-purifiers/blob/main/docs/manual-configuration.md).

## What you get

Each purifier shows up as an air purifier with power, Auto or Manual, fan speed, filter life and a change-filter alert.

The rest are optional and turned on in the plugin's settings. A tile is skipped on purifiers that don't have the feature.

| Tile | In the Home app |
|------|-----------------|
| Air quality | Air quality sensor, with PM2.5 and PM10 when the purifier measures them |
| Ambient light | Light sensor |
| PlasmaWave | Switch |
| Auto, Sleep | A switch for each mode, handy in scenes and automations |
| Display light | Dimmable light for the purifier's display |
| Child lock | Switch |
| Persistent child lock | A setting, for purifiers with a child lock. Locks the purifier again when it clears its child lock by turning off |
| Virtual child lock | Switch, for purifiers without a child lock |
| Pollution lamp | Switch for the air quality indicator light |
| UV | Switch |

<details>
<summary><b>How the persistent child lock works</b></summary>

Some purifiers clear their child lock when they are turned off, so a locked purifier that an automation or the Winix app turns off comes back unlocked. With the setting on, the child lock is put back as soon as the purifier clears it.

- It only puts back a lock that was on when the purifier turned off.
- Unlocking still works. Turn the child lock off in the Home app or the Winix app, or hold the lock button on the purifier while it is running, and it stays unlocked.
- A purifier that is off can still be turned on with its power button. It comes on locked.
- On a purifier that keeps its child lock through turning off, the setting has nothing to do.

</details>

<details>
<summary><b>How the virtual child lock works</b></summary>

For a purifier that has no child lock and whose buttons get pressed by small hands. While the switch is on, the purifier is kept at the power, mode, fan speed and PlasmaWave it had when you turned the switch on. A change made with its buttons is put back a few seconds later.

- Changes from the Home app, scenes and automations still work, and become the settings that are kept.
- It does not stop the press. The purifier changes, then changes back.
- Changes from the Winix app are put back too. They look the same as a button press.
- In Auto, the purifier still picks its own fan speed. When it drops to Sleep speed in a dark room and turns PlasmaWave off, that is left alone too.
- It can't put back the Wi-Fi button. A purifier taken off Wi-Fi shows as No Response until someone presses that button again.

</details>

## Live device updates

The plugin listens to Winix the same way the Winix app does, so a change on the purifier shows in the Home app right away. If that connection drops, the plugin checks each purifier every 90 seconds instead and switches back on its own. Both can be changed in the plugin's settings.

## Troubleshooting

<details>
<summary><b>I keep getting logged out, or purifiers stop responding</b></summary>

This is usually the one-session limit. Use a [separate Winix account](#getting-started). If you already do, open the plugin's settings and select **Reauthenticate with Winix**.

</details>

<details>
<summary><b>A purifier shows No Response</b></summary>

Winix reports it isn't connected. The Homebridge log says which kind: "Wi-Fi was turned off at the purifier" means the purifier closed the connection itself, which is what its Wi-Fi button does, so press that button again. "Lost its connection to Winix" means it went silent, usually because it's unplugged or the network dropped.

</details>

<details>
<summary><b>Changes take a while to show up</b></summary>

Check the Homebridge log. "Live updates from Winix are not available" means the live connection is down, so purifiers are checked on the polling interval until it returns. "Live updates from Winix are back" means changes arrive right away again.

</details>

<details>
<summary><b>The log says a purifier is not answering live update requests</b></summary>

If the Winix app can still reach that purifier, turn off **Live Updates** in the plugin's settings and [open an issue](https://github.com/regaw-leinad/homebridge-winix-purifiers/issues) with your model.

</details>

<details>
<summary><b>The switches are all named "Switch"</b></summary>

Restart Homebridge.

</details>

<details>
<summary><b>There is no Auto/Manual control in the Home app</b></summary>

The Home app changes the purifier's controls once an accessory has more than one tile. Turn on the **Auto Switch** setting to get Auto as its own tile. More in [this issue](https://github.com/regaw-leinad/homebridge-winix-purifiers/issues/1).

</details>

<details>
<summary><b>I can't move a purifier into a room with the same name</b></summary>

Move it to a room with a different name first, then to the one you want.

</details>

## More

- [Using a separate Winix account](https://github.com/regaw-leinad/homebridge-winix-purifiers/blob/main/docs/separate-winix-account.md): the step-by-step.
- [Manual configuration](https://github.com/regaw-leinad/homebridge-winix-purifiers/blob/main/docs/manual-configuration.md): every option, `config.json`, password encryption and HOOBS.
- [Reporting a bug](https://github.com/regaw-leinad/homebridge-winix-purifiers/blob/main/docs/reporting-a-bug.md): what to include and where to find it.
- [Winix Air Purifiers for Home Assistant](https://github.com/regaw-leinad/homeassistant-winix-purifiers): the same purifiers in Home Assistant.
- [winix-api](https://github.com/regaw-leinad/winix-api): the TypeScript library this plugin is built on.

## Acknowledgments

Thanks to [@banzalik](https://github.com/banzalik) for the first [Winix C545 plugin](https://github.com/banzalik/homebridge-winix-c545), [@hfern](https://github.com/hfern) for the [Python Winix driver](https://github.com/hfern/winix) the authentication is based on, [@martinianodl](https://github.com/martinianodl) for finding the separate account setup, and [@jonnyborbs](https://github.com/jonnyborbs) and [@shyawnkarim](https://github.com/shyawnkarim) for testing.

## License

[Apache 2.0](LICENSE)
