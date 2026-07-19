# Vision: homebridge-snoo

A Homebridge plugin that exposes the SNOO Smart Sleeper bassinet (Happiest Baby) to Apple HomeKit, using the unofficial SNOO cloud API. No maintained Homebridge plugin exists today — Home Assistant has an official integration, but HomeKit users have no direct path.

## Goals

- Control basic SNOO functions from the Home app and Siri.
- Surface live status (running, level, baby state) as HomeKit accessories.
- Simple config: email + password in Homebridge UI, auto-discover bassinets on the account.

## Non-goals (v1)

- Sleep analytics, session history, or journaling.
- Subscription-gated features beyond what the API exposes to the account.
- Local/offline control (the SNOO is cloud-only; there is no local API).

## The unofficial API

Reverse-engineered by the community (see `pysnoo`, `pysnoo2`, and the Home Assistant `snoo` integration):

- **Auth**: AWS Cognito (formerly OAuth password grant against `snoo-api.happiestbaby.com`). Token refresh required.
- **Device/account data**: REST endpoints for account, devices, and current session.
- **Real-time state + commands**: AWS IoT / MQTT (formerly PubNub) — publishes status events (level changes, session start/stop) and accepts commands (`start_snoo`, `go_to_state` with level, lock/unlock).

Known capabilities to build on:

| Function | Direction |
|---|---|
| Start / stop soothing | command |
| Set level (baseline → level 4) | command |
| Weaning mode / hold level | command |
| Lock / unlock (weight-sensitive controls) | command |
| Session active + current level | status |
| Left/right safety-clip status | status |

## HomeKit mapping

HomeKit has no "bassinet" category, so map to standard services:

- **Fan (v2) service** — the core control. On/Off = start/stop; Rotation Speed = level (0/25/50/75/100 ≈ baseline–level 4). This gives Siri "set the SNOO to 50%".
- **Lock Mechanism or Switch** — the button-lock toggle.
- **Contact / Occupancy Sensor** — session active ("baby in bassinet, running").
- **Contact Sensors (optional)** — safety-clip left/right, for automations like "notify me if a clip is unbuckled while running".

## Architecture

- TypeScript, Homebridge dynamic platform plugin (`homebridge-snoo` on npm).
- `SnooApi` module: Cognito auth + token refresh, REST client, MQTT subscriber. Port logic from `pysnoo2`/HA integration rather than re-reverse-engineering.
- Push updates from MQTT drive characteristic updates (no polling loop); REST poll as fallback every ~60s.
- Config schema for Homebridge UI X (email, password, optional per-accessory toggles).

## Risks

- **Unofficial API**: Happiest Baby can change auth or endpoints at any time (they've done so before — PubNub → AWS migration broke earlier libraries). Track the HA integration for fixes.
- **Subscription gating**: Happiest Baby locked some app features behind a premium subscription; API behavior may differ for non-subscribers.
- **Safety**: commands rock a bassinet with a baby in it. Fail closed — surface errors clearly, never retry start commands blindly, respect the device's own preemie/weaning limits.
- **ToS**: unofficial API use is not sanctioned; personal-use project.

## Milestones

1. **Spike**: authenticate, list devices, read current session state from a real SNOO.
2. **Status-only plugin**: expose session/level as read-only sensors.
3. **Control**: start/stop + level via Fan service; lock toggle.
4. **Polish**: MQTT push updates, reconnect/backoff, config UI schema, publish to npm and Homebridge verified list.
