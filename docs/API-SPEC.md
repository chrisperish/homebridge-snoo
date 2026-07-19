# homebridge-snoo — Implementation Specification

Unofficial Homebridge dynamic-platform plugin controlling the SNOO Smart Sleeper via the Happiest Baby cloud (AWS Cognito auth + REST device discovery + AWS IoT MQTT-over-WebSocket realtime/control). All protocol details below mirror the current `Lash-L/python-snoo` (v0.11.0, 2026-01) and the official Home Assistant `snoo` integration, which is the authoritative "known-working" behavior. Where the older `rado0x54/pysnoo` flow conflicts, this spec uses the current flow; the legacy flow is noted only where it matters defensively.

---

## 1. Authentication

### 1.1 Overview

Two-step auth. There is **no** Snoo-hosted OAuth login anymore (the legacy `https://snoo-api.happiestbaby.com/us/login/` password grant with client `snoo_client` is the OLD flow — do not implement it).

1. **AWS Cognito User Pool login** (USER_PASSWORD_AUTH) → yields `AccessToken`, `IdToken`, `RefreshToken`, `ExpiresIn` (3600 s).
2. **Snoo/PubNub authorize** — exchange the Cognito **IdToken** for a Snoo token (only needed if you implement the PubNub history fallback; not needed for MQTT or REST).

**Critical token rule:** every happiestbaby.com REST call and the MQTT WebSocket use the Cognito **IdToken** (`aws_id`) — *not* the AccessToken. The Snoo token (`snoo`) is used *only* as the PubNub `auth` key.

Hardcoded constants:

| Constant | Value |
|---|---|
| Cognito endpoint | `https://cognito-idp.us-east-1.amazonaws.com/` |
| Cognito App ClientId | `6kqofhc8hm394ielqdkvli0oea` |
| Cognito region | `us-east-1` (no User Pool ID needed for USER_PASSWORD_AUTH) |
| Snoo authorize URL | `https://api-us-east-1-prod.happiestbaby.com/us/me/v10/pubnub/authorize` |
| Devices URL | `https://api-us-east-1-prod.happiestbaby.com/hds/me/v11/devices` |
| Babies URL | `https://api-us-east-1-prod.happiestbaby.com/us/me/v10/babies` |
| PubNub origin | `https://happiestbaby.pubnubapi.com` |
| PubNub subscribe key | `sub-c-97bade2a-483d-11e6-8b3b-02ee2ddab7fe` |
| PubNub publish key | `pub-c-699074b0-7664-4be2-abf8-dcbb9b6cd2bf` |

### 1.2 Step 1 — Cognito login

```
POST https://cognito-idp.us-east-1.amazonaws.com/
```

Headers (exact):
```
x-amz-target:     AWSCognitoIdentityProviderService.InitiateAuth
accept-language:  US
content-type:     application/x-amz-json-1.1
accept-encoding:  gzip
user-agent:       okhttp/4.12.0
accept:           application/json
```

Body (raw JSON string):
```json
{
  "AuthParameters": { "PASSWORD": "<password>", "USERNAME": "<email>" },
  "AuthFlow": "USER_PASSWORD_AUTH",
  "ClientId": "6kqofhc8hm394ielqdkvli0oea"
}
```

Success response:
```json
{
  "AuthenticationResult": {
    "AccessToken": "...", "IdToken": "...", "RefreshToken": "...",
    "ExpiresIn": 3600, "TokenType": "Bearer"
  }
}
```

Failure: HTTP 400 with body `{"__type": "NotAuthorizedException", "message": "..."}` → surface as invalid-credentials; do NOT retry in a loop (risk of Cognito lockout).

### 1.3 Step 2 — Snoo/PubNub authorize (optional unless using PubNub fallback)

```
POST https://api-us-east-1-prod.happiestbaby.com/us/me/v10/pubnub/authorize
```

Headers (exact):
```
authorization:    Bearer <Cognito IdToken>
accept-language:  US
content-type:     application/json; charset=UTF-8
accept-encoding:  gzip
user-agent:       okhttp/4.12.0
accept:           application/json
```

Body (send verbatim; values are app-fingerprint metadata):
```json
{
  "advertiserId": "",
  "appVersion": "1.8.7",
  "device": "panther",
  "deviceHasGSM": true,
  "locale": "en",
  "os": "Android",
  "osVersion": "14",
  "platform": "Android",
  "timeZone": "America/New_York",
  "userCountry": "US",
  "vendorId": "eyqurgwYQSqmnExnzyiLO5"
}
```

Response: read `resp.snoo.token` → store as the Snoo/PubNub token.

Token bundle to keep in memory (mirror of python-snoo `AuthorizationInfo`):
```ts
interface AuthorizationInfo {
  snoo: string;       // PubNub auth key (step 2)
  awsAccess: string;  // Cognito AccessToken (unused in practice)
  awsId: string;      // Cognito IdToken — Bearer for REST + MQTT ws header
  awsRefresh: string; // Cognito RefreshToken
}
```

### 1.4 Refresh

Same Cognito endpoint and the **same headers as login** (python-snoo defines an alternate iOS-UA refresh header set but never uses it — do not use it either):

```json
{
  "AuthParameters": { "REFRESH_TOKEN": "<awsRefresh>" },
  "AuthFlow": "REFRESH_TOKEN_AUTH",
  "ClientId": "6kqofhc8hm394ielqdkvli0oea"
}
```

- Response `AuthenticationResult` has new `AccessToken` + `IdToken`; `RefreshToken` is usually **absent** — keep the existing one if not returned. Default `ExpiresIn` to 3600 if missing.
- **Schedule refresh at `max(ExpiresIn - 300, 0)` seconds** (~55 min).
- Refresh does NOT re-run the pubnub/authorize step; keep the existing `snoo` token.
- **After each refresh, tear down and re-establish all MQTT connections** with the fresh IdToken (the ws `token` header is the credential; a stale token means the socket dies or commands stop working).
- If REFRESH_TOKEN_AUTH fails (refresh token revoked/expired — they last ~30 days by Cognito default), fall back to full password login with the stored credentials.

---

## 2. REST Endpoints

All happiestbaby.com REST calls use these headers:
```
authorization:    Bearer <Cognito IdToken>
accept-language:  US
content-type:     application/json; charset=UTF-8
accept-encoding:  gzip
user-agent:       okhttp/4.12.0
accept:           application/json
```

### 2.1 List devices (device discovery — the core call)

```
GET https://api-us-east-1-prod.happiestbaby.com/hds/me/v11/devices
```

Response is an object with a `"snoo"` key holding an array of devices:

```json
{
  "snoo": [
    {
      "serialNumber": "SN123456789",
      "firmwareVersion": "v1.14.27",
      "babyIds": ["<babyId>"],
      "name": "Snoo",
      "deviceType": 1,
      "presence": { },
      "presenceIoT": { },
      "awsIoT": {
        "awsRegion": "us-east-1",
        "clientEndpoint": "xxxxxxxxxxxxxx-ats.iot.us-east-1.amazonaws.com",
        "clientReady": true,
        "thingName": "<iot-thing-name>"
      },
      "lastSSID": { },
      "provisionedAt": "2025-01-01T00:00:00.000Z"
    }
  ]
}
```

- Unique device ID = `serialNumber` (seed for the HomeKit UUID).
- `awsIoT.clientEndpoint` + `awsIoT.thingName` drive the MQTT connection — **they are per-device and per-account; never hardcode them.**
- `deviceType`, `presence`, `presenceIoT`, `lastSSID`, `provisionedAt`, `awsIoT` may be null/absent — treat all except `serialNumber`, `firmwareVersion`, `name`, `babyIds` as optional. If `awsIoT` is missing or `clientReady` is false, log a warning and skip MQTT for that device (see gaps §7).
- The response may contain other top-level keys besides `"snoo"` (other Happiest Baby products); ignore them.

### 2.2 Babies (optional; not required for the four HomeKit services)

- `GET .../us/me/v10/babies` → JSON **array** of baby objects.
- `GET .../us/me/v10/babies/{babyId}` → single baby object.

Baby shape (fields the API is known to send):
```json
{
  "_id": "…", "babyName": "…", "sex": "…",
  "birthDate": "…", "createdAt": "…", "updatedAt": "…",
  "disabledLimiter": false, "pictures": [], "breathSettingHistory": [],
  "settings": {
    "carRideMode": false, "daytimeStart": 7,
    "minimalLevel": "baseline", "minimalLevelVolume": "lvl-1",
    "motionLimiter": false, "responsivenessLevel": "lvl0",
    "soothingLevelVolume": "lvl-1", "weaning": false
  }
}
```
These settings are **read-only** via known API surface (no writer exists in python-snoo).

### 2.3 No REST state endpoint

There is **no plain REST GET for live device state**. State is push-only via MQTT (primary). The only pollable last-known-state source is PubNub history:

```
GET https://happiestbaby.pubnubapi.com/v2/history/sub-key/sub-c-97bade2a-483d-11e6-8b3b-02ee2ddab7fe/channel/ActivityState.{serialNumber}?pnsdk=PubNub-Kotlin%2F7.4.0&l_pub=0.064&auth={snooToken}&requestid={uuid}&include_token=true&count=1&include_meta=false&reverse=false&uuid=android_{random24chars}_{uuid}
```

Returns the most recent `ActivityState` message (same JSON shape as MQTT status, §3.3). Use this once at startup to seed initial state before the first MQTT push arrives, and as a fallback if MQTT is down. Requires the `snoo` token from auth step 2 as `auth=`.

---

## 3. Realtime: AWS IoT MQTT over WebSocket

### 3.1 Connection (per device)

```
URL:        wss://{device.awsIoT.clientEndpoint}:443/mqtt
Transport:  MQTT over WebSockets, TLS
Protocol:   MQTT 3.1 (MQIsdp) — NOT 3.1.1, NOT 5
WS upgrade header:  token: <Cognito IdToken>       ← the actual credential
MQTT username:      "?SDK=iOS&Version=2.40.1"      ← literal string
MQTT password:      (none)
Client ID:          unique per connection, e.g. `HB_${randomUUID()}` (HA uses "HA_<uuid4>")
Connect timeout:    10 s;  keepalive: 60 s (paho default)
```

In Node, use `mqtt` (mqtt.js):
```ts
import mqtt from 'mqtt';
const client = mqtt.connect(`wss://${dev.awsIoT.clientEndpoint}:443/mqtt`, {
  protocolVersion: 3,           // MQTT 3.1 → protocolId 'MQIsdp'
  protocolId: 'MQIsdp',
  username: '?SDK=iOS&Version=2.40.1',
  clientId: `HB_${randomUUID()}`,
  wsOptions: { headers: { token: auth.awsId } },  // ws upgrade header
  connectTimeout: 10_000,
  keepalive: 60,
  reconnectPeriod: 0,           // manage reconnect yourself (token must be fresh)
  clean: true,
});
```

This is AWS IoT custom-authorizer-style auth: no SigV4, no Cognito Identity Pool. Because the `token` header is fixed at upgrade time, **reconnects must be built with the current IdToken** — hence `reconnectPeriod: 0` and a manual reconnect routine that always reads the latest token (and triggers a token refresh first if it's near expiry).

### 3.2 Topics

| Purpose | Topic |
|---|---|
| Status (subscribe) | `{thingName}/state_machine/activity_state` |
| Commands (publish) | `{thingName}/state_machine/control` |

QoS 0 is fine (python-snoo uses defaults).

### 3.3 Status message shape

Every message on `activity_state` is one JSON document:

```json
{
  "left_safety_clip": 1,
  "right_safety_clip": 1,
  "rx_signal": { "rssi": -50, "strength": 100 },
  "sw_version": "v1.14.27",
  "event_time_ms": 1234567890123,
  "system_state": "normal",
  "event": "status_requested",
  "state_machine": {
    "up_transition": "LEVEL1",
    "down_transition": "NONE",
    "since_session_start_ms": 123456,
    "sticky_white_noise": "off",
    "weaning": "off",
    "time_left": -1,
    "session_id": "1234567890",
    "state": "BASELINE",
    "is_active_session": true,
    "hold": "off",
    "audio": "on"
  }
}
```

Field semantics:

- `left_safety_clip` / `right_safety_clip`: integer; **1 = clip fastened, 0 = unfastened** (treat any nonzero as fastened; code defensively — see §7).
- `event` enum: `timer`, `cry`, `command`, `safety_clip`, `long_activity_press`, `activity`, `power`, `status_requested`, `sticky_white_noise_updated`, `config_change`, `restart`. Treat unknown values as informational only — never crash on a new enum value.
- `state_machine.state` enum (`SnooStates`): `BASELINE`, `LEVEL1`, `LEVEL2`, `LEVEL3`, `LEVEL4`, `ONLINE` (= stopped/idle), `PRETIMEOUT`, `TIMEOUT`, `SUSPENDED`, `WEANING_BASELINE`, `GLOBAL_SETTINGS`, `UNRECOVERABLE_SUSPENDED`, `UNRECOVERABLE_ERROR`, `NONE`, `MANUAL`.
- `hold`: `"on"` / `"off"` — level-lock (prevents auto level-up on crying).
- `is_active_session`: boolean — baby-session active.
- `time_left`: seconds; `-1` = no timer running.
- **Current level is DERIVED from transitions**, not sent directly. Replicate python-snoo's derivation exactly:

```ts
function deriveLevel(sm: { up_transition: string; down_transition: string }):
  'stopped'|'baseline'|'level1'|'level2'|'level3'|'level4'|'unknown' {
  if (sm.up_transition === 'NONE' && sm.down_transition === 'NONE') return 'stopped'; // ONLINE
  if (sm.up_transition === 'LEVEL1') return 'baseline';
  if (sm.up_transition === 'LEVEL2') return 'level1';
  if (sm.up_transition === 'LEVEL3') return 'level2';
  if (sm.up_transition === 'LEVEL4') return 'level3';
  if (sm.down_transition === 'LEVEL3') return 'level4';
  return 'unknown';
}
```

Prefer falling back to `state` when derivation yields `unknown` (e.g. `state === 'BASELINE'` → baseline).

### 3.4 Command payloads (publish to `{thingName}/state_machine/control`)

Timestamp: `const ts = Math.floor(Date.now() / 1000 * 1e7);` — **unix seconds × 10^7** as an integer (python: `int(now.timestamp() * 10_000_000)`).

| Action | Payload |
|---|---|
| Start soothing | `{"ts": ts, "command": "start_snoo"}` |
| Stop | `{"ts": ts, "command": "go_to_state", "state": "ONLINE", "hold": "off"}` |
| Set level | `{"ts": ts, "command": "go_to_state", "state": "BASELINE"\|"WEANING_BASELINE"\|"LEVEL1"\|"LEVEL2"\|"LEVEL3"\|"LEVEL4", "hold": "on"\|"off"}` |
| White noise on/off | `{"ts": ts, "command": "set_sticky_white_noise", "state": "on"\|"off", "timeout_min": 15}` (5–180, step 5) |
| Request a status push | `{"ts": ts, "command": "send_status"}` |

- **Hold/lock is not a standalone command** — it is the `hold` field of `go_to_state`. To toggle hold, re-send `go_to_state` with the *current level* and the desired `hold` value (this is exactly what HA's switch entity does).
- Known-but-unimplemented command strings: `set_weaning`, `custom_get_history` (payload shapes unknown — do not use).
- After connecting/subscribing, immediately publish `send_status` to get a state push (device also pushes on every event/change).
- Command guard: if the device's MQTT client isn't connected, wait up to 30 s for it before failing the command (python-snoo behavior); on failure throw and map to HomeKit `SERVICE_COMMUNICATION_FAILURE`.

### 3.5 Legacy PubNub (fallback knowledge only)

Pre-v0.7 python-snoo published commands to PubNub channel `ControlCommand.{serialNumber}` and subscribed `ActivityState.{serialNumber}` (same JSON, same command payloads, publish/subscribe keys in §1.1, `auth_key` = snoo token). Do not implement as primary; keep the PubNub history GET (§2.3) as the only PubNub usage (startup seed / poll fallback).

---

## 4. Homebridge Plugin Skeleton

### 4.1 package.json

```json
{
  "name": "homebridge-snoo",
  "displayName": "SNOO Smart Sleeper",
  "type": "module",
  "version": "0.1.0",
  "description": "Homebridge plugin for the SNOO Smart Sleeper (unofficial Happiest Baby cloud API)",
  "license": "Apache-2.0",
  "keywords": ["homebridge-plugin", "snoo", "happiest baby"],
  "main": "dist/index.js",
  "engines": {
    "node": "^22.10.0 || ^24.0.0",
    "homebridge": "^1.8.0 || ^2.0.0"
  },
  "scripts": {
    "build": "rimraf ./dist && tsc",
    "lint": "eslint . --max-warnings=0",
    "prepublishOnly": "npm run lint && npm run build",
    "watch": "npm run build && npm link && nodemon"
  },
  "dependencies": {
    "mqtt": "^5.0.0"
  },
  "devDependencies": {
    "@types/node": "^25.6.0",
    "homebridge": "^2.0.0",
    "rimraf": "^6.1.3",
    "typescript": "^6.0.3",
    "eslint": "^10.3.0",
    "typescript-eslint": "^8.59.2",
    "@eslint/js": "^10.0.1",
    "nodemon": "^3.1.14"
  }
}
```

Rules: `"homebridge-plugin"` keyword is mandatory for discovery; `homebridge` is devDependency only (host injects the API); project is ESM (`"type": "module"`) so **all relative imports use `.js` extensions**. `mqtt` is the only runtime dependency (use built-in `fetch` for REST).

### 4.2 tsconfig.json

```json
{
  "compilerOptions": {
    "target": "ES2022",
    "lib": ["DOM", "ES2022"],
    "rootDir": "src",
    "module": "nodenext",
    "moduleResolution": "nodenext",
    "strict": true,
    "declaration": true,
    "skipLibCheck": true,
    "outDir": "dist",
    "sourceMap": true,
    "allowSyntheticDefaultImports": true,
    "esModuleInterop": true,
    "forceConsistentCasingInFileNames": true
  },
  "include": ["eslint.config.js", "src"]
}
```

### 4.3 Registration

`src/settings.ts`:
```ts
export const PLATFORM_NAME = 'SnooPlatform';   // == config.json "platform" and config.schema.json pluginAlias
export const PLUGIN_NAME = 'homebridge-snoo';  // == package.json "name"
```

`src/index.ts` (ESM default export, 2-arg registerPlatform):
```ts
import type { API } from 'homebridge';
import { SnooPlatform } from './platform.js';
import { PLATFORM_NAME } from './settings.js';

export default (api: API) => {
  api.registerPlatform(PLATFORM_NAME, SnooPlatform);
};
```

### 4.4 Dynamic platform lifecycle

```ts
export class SnooPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly accessories: Map<string, PlatformAccessory> = new Map();
  private readonly discoveredCacheUUIDs: string[] = [];

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.api.on('didFinishLaunching', () => this.discoverDevices());
    this.api.on('shutdown', () => this.teardown()); // close MQTT clients, cancel refresh timer
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.accessories.set(accessory.UUID, accessory); // stash only; runs BEFORE didFinishLaunching
  }

  private async discoverDevices() {
    // 1. login (Cognito) — on auth failure: log.error and return, keep cached accessories (no unregister)
    // 2. GET /hds/me/v11/devices
    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(device.serialNumber);
      const existing = this.accessories.get(uuid);
      if (existing) {
        existing.context.device = device;
        this.api.updatePlatformAccessories([existing]);
        new SnooAccessory(this, existing);
      } else {
        const accessory = new this.api.platformAccessory(device.name || 'SNOO', uuid);
        accessory.context.device = device;   // persisted to disk
        new SnooAccessory(this, accessory);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
      this.discoveredCacheUUIDs.push(uuid);
    }
    // stale cleanup — ONLY when discovery succeeded:
    for (const [uuid, accessory] of this.accessories) {
      if (!this.discoveredCacheUUIDs.includes(uuid)) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }
  }
}
```

Rules: register new accessories only after `didFinishLaunching`; UUID seeded from `serialNumber`; **never unregister cached accessories when discovery fails** (network/auth outage must not wipe the user's HomeKit automations).

v1.8/v2.0 compatibility: use only `api.hap.Service`/`api.hap.Characteristic` via platform props, `onGet`/`onSet`, `updateCharacteristic`, `HapStatusError`, and register/unregister APIs — no `updateReachability`, no `BatteryService`, no `getValue()`, no `Characteristic.Units` enum access.

### 4.5 Accessory: services and characteristic mapping

One accessory per SNOO with four services. Multiple services on one accessory need `Name` set and (for sensors of same type) unique subtypes.

**AccessoryInformation:**
```ts
accessory.getService(Service.AccessoryInformation)!
  .setCharacteristic(Characteristic.Manufacturer, 'Happiest Baby')
  .setCharacteristic(Characteristic.Model, 'SNOO Smart Sleeper')
  .setCharacteristic(Characteristic.SerialNumber, device.serialNumber)
  .setCharacteristic(Characteristic.FirmwareRevision, device.firmwareVersion);
```
Update `FirmwareRevision` from `sw_version` in status messages.

**Fanv2 — motion (primary service).** Required char `Active`; use `RotationSpeed` for levels.

```ts
const fan = accessory.getService(Service.Fanv2) || accessory.addService(Service.Fanv2);
fan.setCharacteristic(Characteristic.Name, `${device.name} Motion`);
fan.getCharacteristic(Characteristic.RotationSpeed)
   .setProps({ minValue: 0, maxValue: 100, minStep: 20 });
```

Level ⇄ speed mapping (5 running levels, step 20):

| Speed | Level | `go_to_state` state |
|---|---|---|
| 0 | stopped | `ONLINE` |
| 20 | baseline | `BASELINE` (or `WEANING_BASELINE` when `weaning === "on"`) |
| 40 | level1 | `LEVEL1` |
| 60 | level2 | `LEVEL2` |
| 80 | level3 | `LEVEL3` |
| 100 | level4 | `LEVEL4` |

- `Active` onSet: `ACTIVE(1)` → publish `start_snoo`; `INACTIVE(0)` → `go_to_state ONLINE hold:off`.
- `RotationSpeed` onSet: snap incoming float to nearest step; 0 → stop; else `go_to_state <level>` carrying the **current** hold value. Debounce: HomeKit sends Active + RotationSpeed nearly simultaneously when sliding from off — coalesce writes within ~100 ms and let the level write win.
- Status → push: `Active` = `deriveLevel(...) !== 'stopped' ? 1 : 0`; `RotationSpeed` = mapped speed. States with no level meaning (`PRETIMEOUT`, `TIMEOUT`, `SUSPENDED`, `MANUAL`, error states) → keep last speed, set `Active` from `is_active_session` or leave unchanged; never throw.
- Do **not** register `onGet` handlers that hit the network; return cached state, and push all changes via `updateCharacteristic`. On command failure: `throw new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);`

**LockMechanism — hold (level lock).**
```ts
const lock = accessory.getService(Service.LockMechanism) || accessory.addService(Service.LockMechanism);
lock.setCharacteristic(Characteristic.Name, `${device.name} Level Lock`);
```
- `LockCurrentState` (read/notify): `hold === "on"` → `SECURED(1)`, else `UNSECURED(0)`. (`JAMMED=2`, `UNKNOWN=3` available — use `UNKNOWN` before first status.)
- `LockTargetState` onSet: publish `go_to_state` with the current derived level and `hold: value === SECURED ? "on" : "off"`. If currently stopped, either reject with `HapStatusError` or no-op and snap the target back to UNSECURED via `updateCharacteristic` (hold is meaningless when stopped).
- On status: update both target and current so the lock never shows in-flight forever.

**ContactSensor — safety clip.** One combined sensor (fastened = both clips = contact detected):
```ts
const clip = accessory.getService('Safety Clip')
  || accessory.addService(Service.ContactSensor, 'Safety Clip', 'safety-clip');
```
- `ContactSensorState`: both `left_safety_clip` and `right_safety_clip` truthy → `CONTACT_DETECTED(0)`; either unfastened → `CONTACT_NOT_DETECTED(1)`.
- Optionally set `StatusFault` = 1 when `system_state` is not `"normal"` / state is `UNRECOVERABLE_*`.

**OccupancySensor — active session.**
```ts
const occ = accessory.getService('Baby Session')
  || accessory.addService(Service.OccupancySensor, 'Baby Session', 'baby-session');
```
- `OccupancyDetected`: `state_machine.is_active_session === true` → `OCCUPANCY_DETECTED(1)` else `OCCUPANCY_NOT_DETECTED(0)`.
- Use `StatusActive` = MQTT-connected flag on both sensors (optional).

### 4.6 config.schema.json

```json
{
  "pluginAlias": "SnooPlatform",
  "pluginType": "platform",
  "singular": true,
  "headerDisplay": "Unofficial plugin for the SNOO Smart Sleeper. Uses your Happiest Baby app credentials. Consider a dedicated account shared from your main account.",
  "schema": {
    "type": "object",
    "required": ["name", "email", "password"],
    "properties": {
      "name": {
        "title": "Name",
        "type": "string",
        "default": "SNOO"
      },
      "email": {
        "title": "Happiest Baby Email",
        "type": "string",
        "required": true,
        "format": "email",
        "x-schema-form": { "type": "email" }
      },
      "password": {
        "title": "Happiest Baby Password",
        "type": "string",
        "required": true,
        "x-schema-form": { "type": "password" }
      },
      "enableSafetyClipSensor": {
        "title": "Expose Safety Clip Contact Sensor",
        "type": "boolean",
        "default": true
      },
      "enableOccupancySensor": {
        "title": "Expose Baby Session Occupancy Sensor",
        "type": "boolean",
        "default": true
      },
      "enableHoldLock": {
        "title": "Expose Level Lock (hold)",
        "type": "boolean",
        "default": true
      },
      "pollFallbackSeconds": {
        "title": "PubNub history poll interval when MQTT is down (seconds, 0 = off)",
        "type": "integer",
        "default": 0,
        "minimum": 0,
        "maximum": 3600
      }
    }
  }
}
```

Do not add a `platform` key (injected automatically); `pluginAlias` must equal `PLATFORM_NAME`.

### 4.7 Connection-manager behavior (src/snooApi.ts)

- Single auth session for the platform; per-device MQTT clients keyed by `serialNumber`.
- Refresh timer: `ExpiresIn - 300` s → REFRESH_TOKEN_AUTH → rebuild every MQTT connection with the new IdToken.
- Manual MQTT reconnect with exponential backoff (e.g. 1 s → 2 → 4 → … cap 5 min, with jitter); each attempt uses the *current* IdToken; on reconnect re-subscribe and publish `send_status`.
- On MQTT down: optionally poll PubNub history (config-gated); mark characteristics stale by throwing `HapStatusError` only from explicit `onGet`s, or simply keep last-known values (preferred; HomeKit sensors have no error affordance worth fighting).
- Startup order: login → devices → create accessories → seed state via PubNub history (or first `send_status` response) → connect MQTT.
- Never log passwords/tokens. Log full status JSON only at debug level.

---

## 5. Confidence and Gaps — code defensively around these

**High confidence (verbatim from working python-snoo/HA source):** Cognito endpoint/ClientId/headers/bodies; refresh flow and timing; IdToken (not AccessToken) as Bearer everywhere; devices/babies REST paths and shapes; MQTT endpoint construction, ws `token` header, username string, MQTT 3.1, topics, command payloads, `ts` format; status JSON field names and enums; level-derivation algorithm; PubNub keys and history URL.

**Uncertain — handle defensively:**

1. **Safety-clip polarity.** Field type is `int` in python-snoo, but neither python-snoo nor HA currently exposes it as an entity, so 1=fastened is inferred, not proven. Log observed values at debug; make polarity trivially flippable in one function.
2. **MQTT 3.1 vs mqtt.js.** aiomqtt/paho `V31` maps to `protocolVersion: 3` + `protocolId: 'MQIsdp'` in mqtt.js. If CONNACK fails, try `protocolVersion: 4` ('MQTT' 3.1.1) — the broker is AWS IoT, which normally speaks 3.1.1; the 3.1 choice mimics the app but may not be load-bearing.
3. **WS `token` header handling on reconnect.** mqtt.js reuses `wsOptions` per attempt but the object is captured at connect time — build a fresh client per reconnect so the header always carries the latest IdToken. Whether the server kills sockets at token expiry (~1 h) is unverified; assume it may and treat the 55-min refresh cycle as the reconnect heartbeat.
4. **`awsIoT` block availability.** May be absent, `clientReady: false`, or missing `thingName` for older/unmigrated devices (which may still live on PubNub only). If so: log clearly, fall back to PubNub history polling for state, and reject commands with `SERVICE_COMMUNICATION_FAILURE` (or, as a stretch, implement legacy PubNub publish to `ControlCommand.{serialNumber}`).
5. **Enum growth.** New `event`, `state`, `system_state` values can appear with firmware updates. Every enum switch needs a default branch that logs-and-continues. Parse status JSON with a tolerant parser (unknown keys ignored, missing optional keys defaulted).
6. **Devices response envelope.** Only the `"snoo"` array is documented; guard `resp?.snoo ?? []` and validate each entry has `serialNumber` before creating an accessory.
7. **Cognito refresh token lifetime** (~30 days default) — refresh will eventually fail permanently; must fall back to password login. Cap password-login retries (e.g., 3 attempts, then hourly) to avoid account lockout.
8. **All constants are unofficial** (ClientId `6kqofhc8hm394ielqdkvli0oea`, PubNub keys, vendorId, appVersion fingerprint) and can be rotated by Happiest Baby without notice. Keep them in one `constants.ts`. US/us-east-1 only; non-US accounts are unsupported (as in python-snoo).
9. **`hold` semantics when stopped** and behavior of `go_to_state` while in `PRETIMEOUT`/`TIMEOUT`/`SUSPENDED` are unverified on hardware — treat command failures/no-ops as non-fatal and reconcile UI from the next status push rather than assuming the write took effect (i.e., optimistic update + confirm-on-status, reverting if no confirming status within ~10 s).
10. **`WEANING_BASELINE` vs `BASELINE`.** When `state_machine.weaning === "on"`, baseline level commands should send `WEANING_BASELINE`; derivation treats both as "baseline" for speed mapping.
11. **`send_status` responsiveness** — assumed to trigger an immediate push; if no status arrives within ~10 s of subscribe+send_status, fall back to PubNub history for the seed.
12. **PubNub history response envelope** is the standard PubNub v2 history array-of-arrays (`[[msg,...], startTT, endTT]` with `include_token=true` wrapping each entry as `{message, timetoken}`); the status JSON may also be nested — search the entry for an object containing `system_state` (python-snoo filters on that key) rather than assuming exact nesting.
