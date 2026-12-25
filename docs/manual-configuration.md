# Manual configuration

Most people should use the plugin's settings screen in the Homebridge UI, which signs in and fills all of this in for you. This page is for HOOBS, which doesn't support the settings screen, and for anyone editing `config.json` by hand.

## config.json

Add this to the `platforms` section:

```json
{
  "platforms": [
    {
      "platform": "WinixPurifiers",
      "exposeAirQuality": true,
      "exposeAmbientLight": true,
      "exposePlasmawave": false,
      "exposeAutoSwitch": false,
      "exposeSleepSwitch": false,
      "exposeDisplayLight": false,
      "exposeChildLock": false,
      "exposeVirtualChildLock": false,
      "exposePollutionLamp": false,
      "exposeUV": false,
      "filterReplacementIndicatorPercentage": 10,
      "liveUpdates": true,
      "liveReportIntervalSeconds": 300,
      "pollIntervalSeconds": 90,
      "deviceRefreshIntervalMinutes": 60,
      "auth": {
        "username": "your-email@domain.com",
        "password": "<encrypted-winix-password>",
        "userId": "f470ce5f-6b8e-44b4-a6db-b7f4d4c6f851"
      },
      "deviceOverrides": [
        {
          "deviceId": "123ABC456DEF_abc123xyz",
          "serialNumber": "WNXAI12345678",
          "nameDevice": "Living Room Air Purifier"
        },
        {
          "deviceId": "789XYZ987VWX_xyz789abc",
          "nameDevice": "Bedroom Air Purifier",
          "nameAutoSwitch": "My Auto Switch"
        }
      ]
    }
  ]
}
```

## Properties

| Name | Default | Note |
|------|---------|------|
| `platform` | `"WinixPurifiers"` | Must be `"WinixPurifiers"` for the plugin to load this config. |
| `exposeAirQuality` | `false` | Add an air quality sensor. |
| `exposeAmbientLight` | `false` | Add an ambient light sensor. |
| `exposePlasmawave` | `false` | Add a PlasmaWave switch. |
| `exposeAutoSwitch` | `false` | Add a switch for Auto mode. |
| `exposeSleepSwitch` | `false` | Add a switch for Sleep mode. |
| `exposeDisplayLight` | `false` | Add the display as a dimmable light, on purifiers with display brightness. Counts as a light in HomeKit. |
| `exposeChildLock` | `false` | Add a Child Lock switch, on purifiers with a child lock. |
| `exposeVirtualChildLock` | `false` | Add a [Virtual Child Lock](../README.md#virtual-child-lock) switch, on purifiers without a child lock. |
| `exposePollutionLamp` | `false` | Add a switch for the air quality indicator light, on purifiers with one. |
| `exposeUV` | `false` | Add a UV switch, on purifiers with UV. |
| `filterReplacementIndicatorPercentage` | `10` | Filter life at or below this turns on the change-filter alert. |
| `liveUpdates` | `true` | Receive changes from Winix as they happen. Falls back to polling whenever the live connection is not working. |
| `liveReportIntervalSeconds` | `300` | With live updates on, how often to ask each purifier for a full reading. Minimum 60. |
| `pollIntervalSeconds` | `90` | How often to poll Winix when live updates are off or not working. Minimum 90, because Winix rate limits each purifier. |
| `deviceRefreshIntervalMinutes` | `60` | How often to check the Winix account for added or removed purifiers. |
| `auth.username` | | Your Winix account email. |
| `auth.password` | | Your Winix account password, encrypted. See [Encrypting your password](#encrypting-your-password). |
| `auth.userId` | | Your Winix user ID. See [Getting your user ID](#getting-your-user-id). |
| `deviceOverrides[].deviceId` | | The ID of the purifier the override applies to. |
| `deviceOverrides[].serialNumber` | `"WNXAI00000000"` | Serial number shown in the Home app. |
| `deviceOverrides[].nameDevice` | The name in the Winix app | Name of the purifier. |
| `deviceOverrides[].nameAirQualitySensor` | `"Air Quality"` | Name of the air quality sensor. |
| `deviceOverrides[].nameAmbientLightSensor` | `"Ambient Light"` | Name of the ambient light sensor. |
| `deviceOverrides[].namePlasmawaveSwitch` | `"PlasmaWave"` | Name of the PlasmaWave switch. |
| `deviceOverrides[].nameAutoSwitch` | `"Auto Mode"` | Name of the Auto switch. |
| `deviceOverrides[].nameSleepSwitch` | `"Sleep"` | Name of the Sleep switch. |
| `deviceOverrides[].nameDisplayLight` | `"Display Light"` | Name of the display light. |
| `deviceOverrides[].nameChildLock` | `"Child Lock"` | Name of the Child Lock switch. |
| `deviceOverrides[].nameVirtualChildLock` | `"Virtual Child Lock"` | Name of the Virtual Child Lock switch. |
| `deviceOverrides[].namePollutionLamp` | `"Pollution Lamp"` | Name of the Pollution Lamp switch. |
| `deviceOverrides[].nameUV` | `"UV"` | Name of the UV switch. |

## Encryption key

Your Winix password and login token are stored encrypted. Set the `WINIX_ENCRYPTION_KEY` environment variable for Homebridge to your own secret, or they are encrypted with a default key that is the same for everyone. The [Homebridge wiki](https://github.com/homebridge/homebridge/wiki) covers setting environment variables.

## Encrypting your password

The password in `config.json` is stored encrypted. The settings screen does this for you. By hand, use the script in this repository. You need Node.js 22 or newer.

1. Clone the repository and install its dependencies:

   ```bash
   git clone https://github.com/regaw-leinad/homebridge-winix-purifiers.git
   cd homebridge-winix-purifiers
   yarn
   ```

2. Run the script with your Winix password and your encryption key:

   ```bash
   npm run encrypt-password <winix-password> <your-encryption-key>
   ```

   The key must be the same value you set as `WINIX_ENCRYPTION_KEY` for Homebridge.

3. Paste the output into `auth.password`.

## Getting your user ID

The settings screen fills in `auth.userId` when you sign in. Without it, [this comment](https://github.com/regaw-leinad/homebridge-winix-purifiers/issues/16#issuecomment-2241786391) explains how to get the value.

## HOOBS

Install the plugin from the HOOBS interface, then follow this page. HOOBS doesn't support the plugin's settings screen.
