/**
 * Shapes of the data the SNOO cloud sends us, plus the small pure functions
 * that interpret them. Field names mirror the wire format exactly (snake_case
 * and all) so payloads can be traced against docs/API-SPEC.md and the
 * python-snoo source without mental translation.
 *
 * Everything the API sends is treated as optional/untrusted: firmware updates
 * have added fields and enum values before, and the plugin must degrade
 * gracefully rather than crash a Homebridge instance over a new value.
 */

/** The token bundle for one authenticated session. */
export interface AuthorizationInfo {
  /** "snoo" token from pubnub/authorize — only used as the PubNub history auth key. */
  snoo?: string;
  /** Cognito AccessToken. Returned by login but not actually used by any known endpoint. */
  awsAccess: string;
  /** Cognito IdToken — the bearer credential for REST and the MQTT WebSocket upgrade. */
  awsId: string;
  /** Cognito RefreshToken. Lives ~30 days; refresh responses usually omit it, so it is long-lived state. */
  awsRefresh: string;
}

/** Per-device AWS IoT connection details, provisioned by Happiest Baby's backend. */
export interface SnooAwsIot {
  awsRegion?: string;
  /** IoT broker hostname, e.g. "xxxx-ats.iot.us-east-1.amazonaws.com". */
  clientEndpoint?: string;
  /** False for devices that haven't migrated off PubNub — no MQTT for them. */
  clientReady?: boolean;
  /** IoT thing name; the root of both MQTT topics. */
  thingName?: string;
}

/** One bassinet as returned by the devices endpoint. */
export interface SnooDevice {
  /** The only guaranteed-stable unique ID; seeds the HomeKit accessory UUID. */
  serialNumber: string;
  firmwareVersion?: string;
  name?: string;
  babyIds?: string[];
  awsIoT?: SnooAwsIot | null;
}

/** The `state_machine` block inside every status message. */
export interface StateMachine {
  /** Next level up if the baby keeps crying — the current level is derived from this. */
  up_transition?: string;
  /** Next level down when the baby calms. */
  down_transition?: string;
  since_session_start_ms?: number;
  sticky_white_noise?: string;
  /** "on" while weaning mode is active (affects which baseline command to send). */
  weaning?: string;
  /** Seconds remaining on a timed state; -1 = no timer. */
  time_left?: number;
  session_id?: string;
  /** e.g. BASELINE, LEVEL1..4, ONLINE (= stopped). New values appear with firmware updates. */
  state?: string;
  /** Observed as both boolean and string on the wire — use isActiveSession() to read it. */
  is_active_session?: boolean | string;
  /** "on" = hold/level-lock engaged (no automatic level-ups). */
  hold?: string;
  audio?: string;
}

/** A full status document, pushed on the activity_state topic and returned by PubNub history. */
export interface ActivityState {
  /** 1 = fastened (inferred polarity — see clipFastened). */
  left_safety_clip?: number;
  right_safety_clip?: number;
  sw_version?: string;
  event_time_ms?: number;
  /** "normal" in healthy operation; anything else is surfaced as a HomeKit fault. */
  system_state?: string;
  /** What triggered this push: timer, cry, command, safety_clip, status_requested, ... */
  event?: string;
  state_machine?: StateMachine;
}

/** The plugin's normalized view of "how fast is it rocking". */
export type SnooLevel =
  | 'stopped'
  | 'baseline'
  | 'level1'
  | 'level2'
  | 'level3'
  | 'level4'
  | 'unknown';

/** States accepted by the go_to_state command. */
export type SnooCommandState =
  | 'ONLINE'
  | 'BASELINE'
  | 'WEANING_BASELINE'
  | 'LEVEL1'
  | 'LEVEL2'
  | 'LEVEL3'
  | 'LEVEL4';

/**
 * Derive the current level from a status message.
 *
 * The API never states the level directly; it has to be inferred from the
 * pending up/down transitions. The transition table below is ported verbatim
 * from python-snoo (the known-good implementation). When the transitions are
 * ambiguous — e.g. transitional states like PRETIMEOUT — fall back to the
 * state machine's own state name, and only then give up with 'unknown'.
 */
export function deriveLevel(sm: StateMachine | undefined): SnooLevel {
  if (!sm) {
    return 'unknown';
  }
  const up = sm.up_transition ?? '';
  const down = sm.down_transition ?? '';
  if (up === 'NONE' && down === 'NONE') {
    return 'stopped'; // ONLINE — nothing to escalate to or from
  }
  if (up === 'LEVEL1') {
    return 'baseline';
  }
  if (up === 'LEVEL2') {
    return 'level1';
  }
  if (up === 'LEVEL3') {
    return 'level2';
  }
  if (up === 'LEVEL4') {
    return 'level3';
  }
  if (down === 'LEVEL3') {
    return 'level4'; // top level: no up_transition, identified by its down_transition
  }
  switch (sm.state) {
    case 'ONLINE':
      return 'stopped';
    case 'BASELINE':
    case 'WEANING_BASELINE':
      return 'baseline';
    case 'LEVEL1':
      return 'level1';
    case 'LEVEL2':
      return 'level2';
    case 'LEVEL3':
      return 'level3';
    case 'LEVEL4':
      return 'level4';
    default:
      return 'unknown';
  }
}

/**
 * Is a safety clip fastened?
 *
 * The 1 = fastened polarity is inferred (no third-party integration currently
 * exposes the clips), so the interpretation lives in this one function in
 * case field observations prove it backwards. Missing values count as
 * fastened: a false "clip open" alert at 3am is worse than a quiet default.
 */
export function clipFastened(value: number | undefined): boolean {
  return value !== 0;
}

/** Read is_active_session, tolerating both the boolean and string encodings seen on the wire. */
export function isActiveSession(sm: StateMachine | undefined): boolean {
  const v = sm?.is_active_session;
  return v === true || v === 'true';
}
