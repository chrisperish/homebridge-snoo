<p align="center">
  <img src="https://raw.githubusercontent.com/homebridge/branding/latest/logos/homebridge-wordmark-logo-vertical.png" width="150" alt="Homebridge">
</p>

<h1 align="center">homebridge-snoo</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/homebridge-snoo"><img src="https://img.shields.io/npm/v/homebridge-snoo.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/homebridge-snoo"><img src="https://img.shields.io/npm/dt/homebridge-snoo.svg" alt="npm downloads"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="license"></a>
</p>

<p align="center">
  Control the <b>SNOO Smart Sleeper</b> bassinet (Happiest Baby) from Apple Home and Siri.
</p>

---

> [!WARNING]
> **This is an unofficial plugin.** It uses the same reverse-engineered cloud API as
> [python-snoo](https://github.com/Lash-L/python-snoo) and the official
> [Home Assistant SNOO integration](https://www.home-assistant.io/integrations/snoo/).
> Happiest Baby does not sanction third-party API use and can change or break the API at
> any time. This project is not affiliated with, endorsed by, or supported by Happiest Baby.

> [!IMPORTANT]
> **Safety first.** These commands rock a bassinet with a real baby in it. The plugin is
> deliberately conservative: it never retries a start command, only starts soothing when
> the SNOO reports it is stopped, and always reconciles HomeKit against the device's own
> status reports instead of assuming a command worked. The SNOO's built-in limits
> (weaning mode, motion limiter, preemie mode) are always respected — the plugin cannot
> override them. Never rely on any home-automation product for infant safety.

## Features

- 🍼 **Start / stop soothing** from the Home app, Siri, or automations
- 🎚️ **Set the soothing level** (baseline through level 4) as a fan speed — *"Hey Siri, set the SNOO to 60%"*
- 🔒 **Hold / level lock** as a HomeKit lock — prevent automatic level-ups on crying
- 📎 **Safety-clip sensor** — get notified if a clip is unfastened
- 👶 **Session sensor** — occupancy reflects whether a soothing session is active
- ⚡ **Realtime updates** pushed over the SNOO's own live channel (AWS IoT), typically within a second of the Happiest Baby app — no polling
- 🔍 **Auto-discovery** of every bassinet on your account — config is just email + password

## How it appears in HomeKit

Each SNOO becomes one accessory with up to four services:

| HomeKit service | SNOO function | Behavior |
|---|---|---|
| **Fan (v2)** | Motion | On/Off starts and stops soothing. Speed maps to level: 20% = baseline, 40% = level 1, 60% = level 2, 80% = level 3, 100% = level 4. |
| **Lock** | Hold (level lock) | Locked = hold on. The SNOO stays at the current level instead of escalating when the baby cries. |
| **Contact Sensor** | Safety clips | *Open* when either swaddle clip is unfastened. |
| **Occupancy Sensor** | Baby session | *Occupied* while a soothing session is active. |

The lock and both sensors can be disabled individually if you prefer a leaner accessory.

### Automation ideas

- *"If the safety clip opens while the SNOO is running, send everyone a critical notification."*
- *"When the baby session starts, dim the nursery lights."*
- *"Hey Siri, set the SNOO to 40%"* after a diaper change instead of opening the app.

## Requirements

- [Homebridge](https://homebridge.io) v1.8 or later (v2 ready)
- Node.js 20, 22, or 24 (per the Homebridge support matrix)
- A Happiest Baby account with at least one SNOO — **US region accounts only** (the same limitation as every third-party SNOO integration; the API constants below are for `us-east-1`)

## Installation

Search for **snoo** on the *Plugins* tab of the [Homebridge UI](https://github.com/homebridge/homebridge-config-ui-x) and click *Install*, or:

```bash
npm install -g homebridge-snoo
```

## Configuration

The Homebridge UI provides a full settings form. For manual configuration, add a platform block:

```json
{
  "platforms": [
    {
      "platform": "SnooPlatform",
      "name": "SNOO",
      "email": "you@example.com",
      "password": "your-happiest-baby-password",
      "enableSafetyClipSensor": true,
      "enableOccupancySensor": true,
      "enableHoldLock": true,
      "pollFallbackSeconds": 0
    }
  ]
}
```

| Option | Type | Default | Description |
|---|---|---|---|
| `platform` | string | — | Must be `SnooPlatform`. |
| `name` | string | `SNOO` | Display name for the platform in logs. |
| `email` | string | — | **Required.** Happiest Baby account email. |
| `password` | string | — | **Required.** Happiest Baby account password. |
| `enableSafetyClipSensor` | boolean | `true` | Expose the safety-clip contact sensor. |
| `enableOccupancySensor` | boolean | `true` | Expose the baby-session occupancy sensor. |
| `enableHoldLock` | boolean | `true` | Expose the hold/level-lock lock mechanism. |
| `pollFallbackSeconds` | integer | `0` | If the realtime connection is down, poll the last known state this often (seconds). `0` disables the fallback. |

> [!TIP]
> Rather than putting your main account credentials in Homebridge, create a **dedicated
> caregiver account** in the Happiest Baby app and share your bassinet to it. You can
> revoke it at any time without touching your own login.

## Troubleshooting

**"SNOO login failed — check email/password"**
The Cognito login was rejected. Verify the credentials work in the Happiest Baby app. The
plugin deliberately does *not* retry failed logins in a loop (repeated failures can lock
the account), so restart Homebridge after fixing the config.

**Accessory shows "No Response"**
Usually a dropped realtime connection; the plugin reconnects automatically with backoff.
Check the Homebridge log in debug mode (`homebridge -D`) for `SNOO MQTT` lines. Setting
`pollFallbackSeconds` (e.g. `60`) keeps state fresh during longer outages.

**Controls do nothing / "This device has no AWS IoT endpoint"**
Very old SNOO units that never migrated to Happiest Baby's AWS backend can't be commanded
through this plugin (state polling still works). Run the Happiest Baby app once so the
device updates and registers.

**Everything broke after working fine for months**
Happiest Baby occasionally changes the unofficial API (they migrated PubNub → AWS in the
past, which broke every third-party library). Check the
[python-snoo](https://github.com/Lash-L/python-snoo) issue tracker — this plugin mirrors
its protocol, documented in [docs/API-SPEC.md](docs/API-SPEC.md).

## Limitations

- No sleep analytics, session history, or journaling (out of scope by design).
- White-noise timer and per-baby settings (weaning, motion limiter, responsiveness) are not exposed; manage them in the app. When weaning mode is on, the plugin automatically sends the correct weaning-baseline command.
- Cloud only — the SNOO has no local API, so an internet outage means no control (like the official app).
- One Happiest Baby account per Homebridge instance.

## Development

```bash
git clone https://github.com/chrisperish/homebridge-snoo.git
cd homebridge-snoo
npm install
npm run build     # compile to dist/
npm run lint      # eslint
npm run watch     # build, link into a local homebridge, restart on change
```

The full wire protocol (auth, REST, realtime topics and payloads) is documented in
[docs/API-SPEC.md](docs/API-SPEC.md).

## Credits

- [Lash-L/python-snoo](https://github.com/Lash-L/python-snoo) and the
  [Home Assistant SNOO integration](https://www.home-assistant.io/integrations/snoo/) —
  the reverse-engineering this plugin's protocol layer is ported from.
- [rado0x54/pysnoo](https://github.com/rado0x54/pysnoo) — the original SNOO API research.
- The [Homebridge](https://homebridge.io) team for the platform and plugin template.

## License

[Apache-2.0](LICENSE)
