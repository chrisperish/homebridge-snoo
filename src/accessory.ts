/**
 * The HomeKit face of one SNOO.
 *
 * Owns the accessory's services and the two directions of data flow:
 *
 *  device → HomeKit  Status pushes (MQTT, or PubNub history when offline) land
 *                    in handleStatus(), which updates a small cached state and
 *                    pushes characteristic values. onGet handlers only ever
 *                    read that cache — a Home-app refresh must never block on
 *                    the network.
 *
 *  HomeKit → device  Writes are debounced (HomeKit fires Active and
 *                    RotationSpeed nearly simultaneously when you slide a fan
 *                    from off), translated to SNOO commands, and sent without
 *                    optimistic UI: the device confirms every change with a
 *                    status push, and that push — not our guess — is what
 *                    updates HomeKit. On failure the characteristics snap back
 *                    to the last confirmed state.
 *
 * Service mapping (no bassinet category in HomeKit, so):
 *   Fanv2 = motion, LockMechanism = hold/level-lock,
 *   ContactSensor = safety clips, OccupancySensor = baby session.
 */
import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import type { SnooPlatform } from './platform.js';
import { START_COMMAND_WAIT_MS, SnooMqtt, SnooMqttError } from './snooMqtt.js';
import {
  type ActivityState,
  type SnooCommandState,
  type SnooDevice,
  type SnooLevel,
  clipFastened,
  deriveLevel,
  isActiveSession,
} from './types.js';

/** Level → RotationSpeed %. Five running levels on a 20% grid. */
const LEVEL_TO_SPEED: Record<Exclude<SnooLevel, 'unknown'>, number> = {
  stopped: 0,
  baseline: 20,
  level1: 40,
  level2: 60,
  level3: 80,
  level4: 100,
};

/** RotationSpeed % → go_to_state target (0 is handled separately as stop). */
const SPEED_TO_STATE: Record<number, SnooCommandState> = {
  20: 'BASELINE',
  40: 'LEVEL1',
  60: 'LEVEL2',
  80: 'LEVEL3',
  100: 'LEVEL4',
};

/** Coalescing window for near-simultaneous Active + RotationSpeed writes. */
const COMMAND_DEBOUNCE_MS = 150;

/**
 * After a start/level command goes out, a late-arriving Active=1 within this
 * window is treated as the second half of the same HomeKit gesture, not a new
 * intent. Matches the post-command requestStatus delay, after which the cache
 * is reconciled and the normal "already running" guard takes over.
 */
const MOTION_COMMAND_SUPPRESS_MS = 2_000;

/**
 * How long a just-commanded level outranks the device-confirmed cache. The
 * confirming status push normally lands well within this; past it, trust the
 * cache again rather than a command that may never have taken effect.
 */
const LAST_COMMANDED_TTL_MS = 10_000;

/** RotationSpeed % → normalized level, for tracking what we last commanded. */
const SPEED_TO_LEVEL: Record<number, SnooLevel> = {
  20: 'baseline',
  40: 'level1',
  60: 'level2',
  80: 'level3',
  100: 'level4',
};

/** Last device-confirmed state; the single source of truth for every onGet. */
interface CachedState {
  level: SnooLevel;
  hold: boolean;
  weaning: boolean;
  clipsFastened: boolean;
  sessionActive: boolean;
  systemStateNormal: boolean;
}

export class SnooAccessory {
  private readonly fan: Service;
  private readonly lock?: Service;
  private readonly clipSensor?: Service;
  private readonly occupancy?: Service;
  private readonly device: SnooDevice;
  private mqtt?: SnooMqtt;
  private pollTimer?: NodeJS.Timeout;

  private state: CachedState = {
    level: 'unknown',
    hold: false,
    weaning: false,
    clipsFastened: true,
    sessionActive: false,
    systemStateNormal: true,
  };

  private pendingCommand?: { kind: 'start' | 'stop' | 'level'; speed?: number };
  private commandTimer?: NodeJS.Timeout;
  /** Monotonic sequence for motion commands; a queued command whose seq is stale was superseded. */
  private commandSeq = 0;
  /** All device writes run through this chain so publishes can never reorder. */
  private commandChain: Promise<void> = Promise.resolve();
  /** When the last motion-affecting command was sent — see MOTION_COMMAND_SUPPRESS_MS. */
  private lastMotionCommandAt = 0;
  /** Kind and time of the last command put on the chain; used to spot late gesture halves at enqueue time. */
  private lastQueuedMotion?: { kind: 'start' | 'stop' | 'level'; at: number };
  /**
   * The level we last *commanded*, until the device confirms with a status
   * push (or it expires). The cache in `state` is device-confirmed only, so
   * for a couple of seconds after a level/stop command it is intentionally
   * stale — anything that acts on "the current level" during that window
   * (the hold toggle) must prefer this value, or a hold right after a level
   * change would revert it, and a hold right after a stop would *restart* it.
   */
  private lastCommanded?: { level: SnooLevel; at: number };
  /** Timestamp of the freshest applied status; guards against stale history overwriting live pushes. */
  private lastEventTimeMs?: number;
  private hasAppliedStatus = false;

  constructor(
    private readonly platform: SnooPlatform,
    private readonly accessory: PlatformAccessory,
  ) {
    this.device = accessory.context.device as SnooDevice;
    const { Service, Characteristic } = this.platform;
    const name = this.device.name || 'SNOO';

    accessory
      .getService(Service.AccessoryInformation)!
      .setCharacteristic(Characteristic.Manufacturer, 'Happiest Baby')
      .setCharacteristic(Characteristic.Model, 'SNOO Smart Sleeper')
      .setCharacteristic(Characteristic.SerialNumber, this.device.serialNumber)
      .setCharacteristic(Characteristic.FirmwareRevision, this.device.firmwareVersion ?? '0.0.0');

    // --- Fanv2: the primary control ------------------------------------
    this.fan = accessory.getService(Service.Fanv2) ?? accessory.addService(Service.Fanv2);
    this.fan.setCharacteristic(Characteristic.Name, `${name} Motion`);
    this.fan
      .getCharacteristic(Characteristic.Active)
      .onGet(() => this.activeValue())
      .onSet((v) => this.onSetActive(v));
    this.fan
      .getCharacteristic(Characteristic.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: 20 })
      .onGet(() => this.speedValue())
      .onSet((v) => this.onSetSpeed(v));

    // --- Optional services ---------------------------------------------
    // Each is created or *removed* based on config, so toggling an option
    // off cleans up the service on cached accessories instead of orphaning it.

    if (this.platform.pluginConfig.enableHoldLock) {
      this.lock = accessory.getService(Service.LockMechanism) ?? accessory.addService(Service.LockMechanism);
      this.lock.setCharacteristic(Characteristic.Name, `${name} Level Lock`);
      this.lock
        .getCharacteristic(Characteristic.LockCurrentState)
        .onGet(() =>
          this.state.level === 'unknown'
            ? Characteristic.LockCurrentState.UNKNOWN
            : this.lockValue(),
        );
      this.lock
        .getCharacteristic(Characteristic.LockTargetState)
        .onGet(() => this.lockValue())
        .onSet((v) => this.onSetLockTarget(v));
    } else {
      const stale = accessory.getService(Service.LockMechanism);
      if (stale) {
        accessory.removeService(stale);
      }
    }

    if (this.platform.pluginConfig.enableSafetyClipSensor) {
      this.clipSensor =
        accessory.getService('Safety Clip') ??
        accessory.addService(Service.ContactSensor, 'Safety Clip', 'safety-clip');
      this.clipSensor
        .getCharacteristic(Characteristic.ContactSensorState)
        .onGet(() => this.clipValue());
    } else {
      const stale = accessory.getService('Safety Clip');
      if (stale) {
        accessory.removeService(stale);
      }
    }

    if (this.platform.pluginConfig.enableOccupancySensor) {
      this.occupancy =
        accessory.getService('Baby Session') ??
        accessory.addService(Service.OccupancySensor, 'Baby Session', 'baby-session');
      this.occupancy
        .getCharacteristic(Characteristic.OccupancyDetected)
        .onGet(() => this.occupancyValue());
    } else {
      const stale = accessory.getService('Baby Session');
      if (stale) {
        accessory.removeService(stale);
      }
    }

    this.setupConnection();
  }

  // ------------------------------------------------------------ transport

  private setupConnection(): void {
    const log = this.platform.log;
    try {
      this.mqtt = new SnooMqtt(this.device, () => this.platform.snooApi.idToken, log);
    } catch (e) {
      // Pre-AWS-migration unit: state can still be polled, but there is no
      // command channel. Sensors work; the fan and lock will error on write.
      log.warn(
        'SNOO %s: no AWS IoT endpoint on this device — realtime control unavailable, falling back to polling. (%s)',
        this.device.serialNumber,
        String(e),
      );
      this.startPollFallback(true);
      void this.seedState();
      return;
    }

    this.mqtt.on('status', (status: ActivityState) => this.handleStatus(status));
    this.mqtt.on('connected', () => {
      this.markReachable(true);
      this.stopPollFallback();
    });
    this.mqtt.on('disconnected', () => {
      this.markReachable(false);
      this.startPollFallback(false);
    });
    this.mqtt.connect();
    void this.seedState();
  }

  /**
   * Seed initial state from PubNub history so the accessory isn't blank
   * between startup and the first MQTT push. Only applied while no status
   * has been applied at all — a live push must never be overwritten by
   * history, even one that derived level 'unknown'.
   */
  private async seedState(): Promise<void> {
    try {
      const status = await this.platform.snooApi.getLastActivityState(this.device.serialNumber);
      if (status && !this.hasAppliedStatus) {
        this.handleStatus(status);
      }
    } catch (e) {
      this.platform.log.debug('SNOO %s: state seed failed: %s', this.device.serialNumber, String(e));
    }
  }

  private startPollFallback(always: boolean): void {
    const intervalS = this.platform.pluginConfig.pollFallbackSeconds;
    if (!intervalS || this.pollTimer) {
      if (always && !intervalS) {
        this.platform.log.warn(
          'SNOO %s: polling disabled (pollFallbackSeconds = 0) — state will not update',
          this.device.serialNumber,
        );
      }
      return;
    }
    this.pollTimer = setInterval(() => void this.pollOnce(), intervalS * 1000);
  }

  private stopPollFallback(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private async pollOnce(): Promise<void> {
    // Snapshot before the fetch: if an MQTT push lands while the poll is in
    // flight, the poll result is stale by definition and must be dropped —
    // even when the history document carries no event_time_ms to compare.
    const timeBefore = this.lastEventTimeMs;
    const appliedBefore = this.hasAppliedStatus;
    try {
      const status = await this.platform.snooApi.getLastActivityState(this.device.serialNumber);
      if (status && this.lastEventTimeMs === timeBefore && this.hasAppliedStatus === appliedBefore) {
        this.handleStatus(status);
      }
    } catch (e) {
      this.platform.log.debug('SNOO %s: poll failed: %s', this.device.serialNumber, String(e));
    }
  }

  /** Called by the platform after every token refresh — the MQTT socket's credential is stale. */
  onTokenRefreshed(): void {
    this.mqtt?.rebuild();
  }

  close(): void {
    this.stopPollFallback();
    if (this.commandTimer) {
      clearTimeout(this.commandTimer);
    }
    this.mqtt?.close();
  }

  // -------------------------------------------------------- status → HAP

  /** Apply one status document: refresh the cache, push every characteristic. */
  private handleStatus(status: ActivityState): void {
    const { Characteristic } = this.platform;
    this.platform.log.debug('SNOO %s status: %j', this.device.serialNumber, status);

    // Status can arrive from two sources (MQTT push, PubNub history); never
    // let an older document win. Strictly '<' so an equal-timestamp re-push
    // still reconciles HomeKit.
    const t = status.event_time_ms;
    if (typeof t === 'number' && this.lastEventTimeMs !== undefined && t < this.lastEventTimeMs) {
      this.platform.log.debug(
        'SNOO %s: discarding stale status (event_time_ms %d < %d)',
        this.device.serialNumber, t, this.lastEventTimeMs,
      );
      return;
    }
    if (typeof t === 'number') {
      this.lastEventTimeMs = t;
    }
    this.hasAppliedStatus = true;
    this.lastCommanded = undefined; // the device has spoken; the confirmed cache takes over

    const sm = status.state_machine;
    const level = deriveLevel(sm);
    this.state = {
      // A transitional state (PRETIMEOUT etc.) derives as 'unknown' — keep
      // the last known level rather than bouncing the fan around.
      level: level === 'unknown' ? this.state.level : level,
      hold: sm?.hold === 'on',
      weaning: sm?.weaning === 'on',
      clipsFastened: clipFastened(status.left_safety_clip) && clipFastened(status.right_safety_clip),
      sessionActive: isActiveSession(sm),
      systemStateNormal: status.system_state === undefined || status.system_state === 'normal',
    };

    this.fan.updateCharacteristic(Characteristic.Active, this.activeValue());
    this.fan.updateCharacteristic(Characteristic.RotationSpeed, this.speedValue());

    if (this.lock) {
      // Update target alongside current so a hold change made in the app
      // doesn't leave HomeKit showing a lock stuck "in transition".
      this.lock.updateCharacteristic(Characteristic.LockCurrentState, this.lockValue());
      this.lock.updateCharacteristic(Characteristic.LockTargetState, this.lockValue());
    }
    if (this.clipSensor) {
      this.clipSensor.updateCharacteristic(Characteristic.ContactSensorState, this.clipValue());
      this.clipSensor.updateCharacteristic(
        Characteristic.StatusFault,
        this.state.systemStateNormal
          ? Characteristic.StatusFault.NO_FAULT
          : Characteristic.StatusFault.GENERAL_FAULT,
      );
    }
    if (this.occupancy) {
      this.occupancy.updateCharacteristic(Characteristic.OccupancyDetected, this.occupancyValue());
    }
    if (status.sw_version) {
      this.accessory
        .getService(this.platform.Service.AccessoryInformation)!
        .updateCharacteristic(Characteristic.FirmwareRevision, status.sw_version);
    }
  }

  /** Reflect realtime-link health on the sensors via StatusActive. */
  private markReachable(reachable: boolean): void {
    const { Characteristic } = this.platform;
    this.clipSensor?.updateCharacteristic(Characteristic.StatusActive, reachable);
    this.occupancy?.updateCharacteristic(Characteristic.StatusActive, reachable);
  }

  // --------------------------------------------------- cached HAP values

  private activeValue(): number {
    const { Characteristic } = this.platform;
    return this.state.level !== 'stopped' && this.state.level !== 'unknown'
      ? Characteristic.Active.ACTIVE
      : Characteristic.Active.INACTIVE;
  }

  private speedValue(): number {
    return this.state.level === 'unknown' ? 0 : LEVEL_TO_SPEED[this.state.level];
  }

  private lockValue(): number {
    const { Characteristic } = this.platform;
    return this.state.hold
      ? Characteristic.LockCurrentState.SECURED
      : Characteristic.LockCurrentState.UNSECURED;
  }

  private clipValue(): number {
    const { Characteristic } = this.platform;
    return this.state.clipsFastened
      ? Characteristic.ContactSensorState.CONTACT_DETECTED
      : Characteristic.ContactSensorState.CONTACT_NOT_DETECTED;
  }

  private occupancyValue(): number {
    const { Characteristic } = this.platform;
    return this.state.sessionActive
      ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
      : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
  }

  // --------------------------------------------------------- HAP → device

  private onSetActive(value: CharacteristicValue): void {
    const { Characteristic } = this.platform;
    this.requireMqtt(); // no command channel at all → fail the write visibly in the Home app
    if (value === Characteristic.Active.ACTIVE) {
      // A level write may be milliseconds behind this one; if it already
      // arrived, it fully implies the start and must not be displaced.
      if (this.pendingCommand?.kind !== 'level') {
        this.queueCommand({ kind: 'start' });
      }
    } else {
      this.queueCommand({ kind: 'stop' });
    }
  }

  private onSetSpeed(value: CharacteristicValue): void {
    this.requireMqtt();
    const speed = snapSpeed(Number(value));
    if (speed === 0) {
      this.queueCommand({ kind: 'stop' });
    } else {
      this.queueCommand({ kind: 'level', speed });
    }
  }

  /**
   * Debounce queue for fan writes. Within the window the most meaningful
   * command wins: a 'level' write supersedes a bare 'start' (it implies it),
   * while 'stop' always takes the slot. Exactly one command fires per
   * gesture, and it joins the serialized command chain with a sequence
   * number so a command that is still queued when a newer intent arrives is
   * dropped, never published late.
   */
  private queueCommand(cmd: { kind: 'start' | 'stop' | 'level'; speed?: number }): void {
    if (!(cmd.kind === 'start' && this.pendingCommand?.kind === 'level')) {
      this.pendingCommand = cmd;
    }
    if (this.commandTimer) {
      clearTimeout(this.commandTimer);
    }
    this.commandTimer = setTimeout(() => {
      const pending = this.pendingCommand;
      this.pendingCommand = undefined;
      this.commandTimer = undefined;
      if (pending) {
        // A bare start trailing a level/start beyond the debounce window but
        // within the gesture window is the late half of the same slide —
        // enqueueing it would supersede (and thereby cancel) a level command
        // still waiting on the chain.
        if (
          pending.kind === 'start' &&
          this.lastQueuedMotion &&
          this.lastQueuedMotion.kind !== 'stop' &&
          Date.now() - this.lastQueuedMotion.at < MOTION_COMMAND_SUPPRESS_MS
        ) {
          return;
        }
        this.lastQueuedMotion = { kind: pending.kind, at: Date.now() };
        const seq = ++this.commandSeq;
        this.commandChain = this.commandChain
          .then(() => this.executeCommand(pending, seq))
          .catch(() => undefined); // failures are handled (and logged) inside executeCommand
      }
    }, COMMAND_DEBOUNCE_MS);
  }

  private async executeCommand(
    cmd: { kind: 'start' | 'stop' | 'level'; speed?: number },
    seq: number,
  ): Promise<void> {
    if (seq !== this.commandSeq) {
      return; // superseded while waiting its turn on the chain — a newer intent exists
    }
    const log = this.platform.log;
    try {
      const mqtt = this.requireMqtt();
      if (cmd.kind === 'start') {
        const level = this.effectiveLevel();
        if (level !== 'stopped' && level !== 'unknown') {
          return; // already running — never re-send start at a baby
        }
        if (Date.now() - this.lastMotionCommandAt < MOTION_COMMAND_SUPPRESS_MS) {
          return; // late half of the same gesture: a start/level just went out
        }
        if (!mqtt.connected) {
          // Motion-starting commands fail fast: a live connection also means
          // status pushes are current, which is what makes the guards above
          // trustworthy. (Stops still get the 30s reconnect grace.)
          throw new SnooMqttError(`SNOO ${this.device.serialNumber}: not connected`);
        }
        log.info('SNOO %s: start soothing', this.device.serialNumber);
        this.lastMotionCommandAt = Date.now();
        await mqtt.startSnoo();
        this.lastCommanded = { level: 'baseline', at: Date.now() }; // sessions start at baseline
      } else if (cmd.kind === 'stop') {
        log.info('SNOO %s: stop', this.device.serialNumber);
        await mqtt.stop();
        this.lastCommanded = { level: 'stopped', at: Date.now() };
      } else {
        const level = this.effectiveLevel();
        const startsMotion = level === 'stopped' || level === 'unknown';
        if (startsMotion && !mqtt.connected) {
          throw new SnooMqttError(`SNOO ${this.device.serialNumber}: not connected`);
        }
        const state = this.commandStateForSpeed(cmd.speed!);
        log.info('SNOO %s: set level %s (hold %s)', this.device.serialNumber, state, this.state.hold ? 'on' : 'off');
        this.lastMotionCommandAt = Date.now();
        // A level command from a stop starts motion — same short budget as start.
        await mqtt.goToState(state, this.state.hold, startsMotion ? START_COMMAND_WAIT_MS : undefined);
        this.lastCommanded = { level: SPEED_TO_LEVEL[cmd.speed!] ?? 'baseline', at: Date.now() };
      }
      // No optimistic update — the device's own status push reconciles
      // HomeKit. Nudge it in case the change doesn't generate an event.
      setTimeout(() => void this.mqtt?.requestStatus().catch(() => undefined), 2000);
    } catch (e) {
      log.error('SNOO %s: command failed: %s', this.device.serialNumber, String(e));
      // Snap HomeKit back to the last confirmed state so the UI tells the truth.
      const { Characteristic } = this.platform;
      this.fan.updateCharacteristic(Characteristic.Active, this.activeValue());
      this.fan.updateCharacteristic(Characteristic.RotationSpeed, this.speedValue());
    }
  }

  /**
   * The level to reason about *right now*: a recent unconfirmed command
   * outranks the device-confirmed cache, which lags every command by the
   * round-trip to the confirming status push.
   */
  private effectiveLevel(): SnooLevel {
    return this.lastCommanded && Date.now() - this.lastCommanded.at < LAST_COMMANDED_TTL_MS
      ? this.lastCommanded.level
      : this.state.level;
  }

  /** Map a snapped speed to its command state, honoring weaning mode for baseline. */
  private commandStateForSpeed(speed: number): SnooCommandState {
    const state = SPEED_TO_STATE[speed] ?? 'BASELINE';
    if (state === 'BASELINE' && this.state.weaning) {
      return 'WEANING_BASELINE';
    }
    return state;
  }

  private onSetLockTarget(value: CharacteristicValue): void {
    const { Characteristic } = this.platform;
    this.requireMqtt();
    const wantHold = value === Characteristic.LockTargetState.SECURED;
    if (this.state.level === 'stopped' || this.state.level === 'unknown') {
      // Hold only means something while running. Quietly snap the lock back
      // instead of erroring — an automation locking a stopped SNOO is benign.
      setTimeout(() => {
        this.lock?.updateCharacteristic(Characteristic.LockTargetState, Characteristic.LockTargetState.UNSECURED);
        this.lock?.updateCharacteristic(Characteristic.LockCurrentState, Characteristic.LockCurrentState.UNSECURED);
      }, 100);
      return;
    }
    // Hold writes share the command chain so they can't interleave with fan
    // commands, but they don't consume a motion sequence number — locking
    // must not cancel a queued level change (they're independent controls).
    this.commandChain = this.commandChain
      .then(() => this.executeHold(wantHold))
      .catch(() => undefined);
  }

  /**
   * Hold is a rider on go_to_state (no standalone command): re-send the
   * *current* level with the requested hold flag. The level is resolved here
   * — at execution time, after any queued level change — and a recent
   * unconfirmed command outranks the device-confirmed cache, so a hold
   * toggle right after a level change (or a stop) re-sends the level the
   * user just chose instead of reverting to — or restarting — the old one.
   */
  private async executeHold(wantHold: boolean): Promise<void> {
    const { Characteristic } = this.platform;
    try {
      const mqtt = this.requireMqtt();
      const level = this.effectiveLevel();
      if (level === 'stopped' || level === 'unknown') {
        this.lock?.updateCharacteristic(Characteristic.LockTargetState, Characteristic.LockTargetState.UNSECURED);
        this.lock?.updateCharacteristic(Characteristic.LockCurrentState, Characteristic.LockCurrentState.UNSECURED);
        return;
      }
      if (!mqtt.connected) {
        // Fail fast rather than queueing: right after a reconnect the cached
        // level is stale until the first status push, and go_to_state with a
        // stale level would change the rocking speed.
        throw new SnooMqttError(`SNOO ${this.device.serialNumber}: not connected`);
      }
      const state = this.commandStateForSpeed(LEVEL_TO_SPEED[level]);
      this.platform.log.info('SNOO %s: hold %s', this.device.serialNumber, wantHold ? 'on' : 'off');
      await mqtt.goToState(state, wantHold, 0);
    } catch (e) {
      this.platform.log.error('SNOO %s: hold command failed: %s', this.device.serialNumber, String(e));
      this.lock?.updateCharacteristic(Characteristic.LockTargetState, this.lockValue());
    }
  }

  private requireMqtt(): SnooMqtt {
    if (!this.mqtt) {
      throw new this.platform.api.hap.HapStatusError(
        this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE,
      );
    }
    return this.mqtt;
  }
}

/**
 * Snap an incoming RotationSpeed onto the 0/20/…/100 grid. HomeKit clients
 * mostly respect minStep, but third-party apps and Siri percentages don't
 * always — never trust the wire value to be a valid level.
 */
function snapSpeed(value: number): number {
  if (!Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(100, Math.max(20, Math.round(value / 20) * 20));
}
