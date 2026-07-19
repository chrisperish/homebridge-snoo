/**
 * The dynamic platform: one instance per Homebridge process.
 *
 * Lifecycle (order matters and is enforced by Homebridge):
 *  1. constructor          — parse config, wire event handlers. No I/O yet.
 *  2. configureAccessory() — called once per accessory restored from disk
 *                            cache, *before* didFinishLaunching. Stash only.
 *  3. didFinishLaunching   — log in, discover devices, pair discovered
 *                            devices with cached accessories (by UUID) or
 *                            register new ones, then prune stale ones.
 *
 * The prune step runs only after a *successful* discovery: a cloud outage or
 * bad password must never unregister accessories, because unregistering
 * destroys the user's HomeKit automations and scenes.
 */
import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { SnooAccessory } from './accessory.js';
import { SnooApi, SnooAuthError } from './snooApi.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

/** The plugin's config block, validated and defaulted. Mirrors config.schema.json. */
export interface SnooPluginConfig {
  email: string;
  password: string;
  enableSafetyClipSensor: boolean;
  enableOccupancySensor: boolean;
  enableHoldLock: boolean;
  pollFallbackSeconds: number;
}

export class SnooPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  /** Accessories restored from the disk cache, keyed by UUID. */
  public readonly accessories = new Map<string, PlatformAccessory>();
  public readonly pluginConfig: SnooPluginConfig;
  public snooApi!: SnooApi;

  /** Live accessory handlers keyed by accessory UUID — one per SNOO paired during discovery. */
  private readonly handlers = new Map<string, SnooAccessory>();
  private discoveryRetries = 0;
  private discoveryTimer?: NodeJS.Timeout;
  private shuttingDown = false;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    // Validate config by hand rather than trusting the UI schema — manual
    // config.json edits bypass it entirely.
    this.pluginConfig = {
      email: typeof config.email === 'string' ? config.email : '',
      password: typeof config.password === 'string' ? config.password : '',
      enableSafetyClipSensor: config.enableSafetyClipSensor !== false,
      enableOccupancySensor: config.enableOccupancySensor !== false,
      enableHoldLock: config.enableHoldLock !== false,
      pollFallbackSeconds:
        typeof config.pollFallbackSeconds === 'number' && config.pollFallbackSeconds > 0
          ? Math.min(config.pollFallbackSeconds, 3600)
          : 0,
    };

    if (!this.pluginConfig.email || !this.pluginConfig.password) {
      this.log.error('homebridge-snoo: "email" and "password" are required — plugin disabled.');
      return;
    }

    this.snooApi = new SnooApi(this.pluginConfig.email, this.pluginConfig.password, this.log);

    // Every token refresh invalidates the MQTT sockets' upgrade credential;
    // fan the event out so each accessory rebuilds its connection.
    this.snooApi.on('token', () => {
      for (const handler of this.handlers.values()) {
        handler.onTokenRefreshed();
      }
    });

    // discoverDevices handles its own failures (and schedules retries); the
    // catch here is a safety net so no future throw can become an unhandled
    // rejection and take Homebridge down.
    this.api.on('didFinishLaunching', () => {
      this.discoverDevices().catch((e) =>
        this.log.error('SNOO device discovery failed unexpectedly: %s', String(e)),
      );
    });
    this.api.on('shutdown', () => this.teardown());
  }

  /** Homebridge hands back cached accessories here, before didFinishLaunching. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info('Restoring accessory from cache: %s', accessory.displayName);
    this.accessories.set(accessory.UUID, accessory);

    // Until discovery succeeds, a cached accessory has no live handler.
    // Without these placeholders its writable characteristics would accept
    // writes silently; with them the Home app shows the write as failed.
    // The real SnooAccessory's onSet registrations replace these later
    // (HAP-NodeJS keeps a single handler per characteristic).
    const failClosed = () => {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    const fan = accessory.getService(this.Service.Fanv2);
    fan?.getCharacteristic(this.Characteristic.Active).onSet(failClosed);
    fan?.getCharacteristic(this.Characteristic.RotationSpeed).onSet(failClosed);
    accessory
      .getService(this.Service.LockMechanism)
      ?.getCharacteristic(this.Characteristic.LockTargetState)
      .onSet(failClosed);
  }

  private async discoverDevices(): Promise<void> {
    try {
      // Retries after a getDevices failure land here with a live session —
      // reuse it rather than re-running the password login (lockout risk).
      if (!this.snooApi.authenticated) {
        await this.snooApi.login();
      }
    } catch (e) {
      if (e instanceof SnooAuthError) {
        // Credentials rejected: retrying would risk locking the account.
        this.log.error(
          'SNOO login failed — check email/password in the plugin config. ' +
            'Cached accessories are kept but will not respond. (%s)',
          e.message,
        );
        return; // keep cached accessories; never unregister on failure
      }
      // Network down / Cognito 5xx / throttling — common at boot; retry.
      this.log.error('SNOO login failed: %s', String(e));
      this.scheduleDiscoveryRetry();
      return;
    }

    let devices;
    try {
      devices = await this.snooApi.getDevices();
    } catch (e) {
      this.log.error('SNOO device discovery failed: %s', String(e));
      this.scheduleDiscoveryRetry();
      return;
    }
    this.discoveryRetries = 0;

    if (devices.length === 0) {
      this.log.warn('No SNOO devices found on this Happiest Baby account.');
    }

    const discoveredUuids: string[] = [];
    for (const device of devices) {
      // Serial number is the stable identity — device renames must not
      // produce a new accessory (that would wipe the user's room/automation
      // assignments).
      const uuid = this.api.hap.uuid.generate(device.serialNumber);
      if (discoveredUuids.includes(uuid)) {
        this.log.warn('SNOO %s: duplicate device entry ignored', device.serialNumber);
        continue;
      }
      discoveredUuids.push(uuid);
      if (this.handlers.has(uuid)) {
        continue; // already set up by an earlier (partially successful) pass
      }
      // One broken device must not stop the rest of the account from pairing.
      try {
        const existing = this.accessories.get(uuid);
        if (existing) {
          this.log.info('Updating SNOO %s (%s)', device.name ?? 'SNOO', device.serialNumber);
          existing.context.device = device; // refresh persisted context (endpoints can change)
          this.api.updatePlatformAccessories([existing]);
          this.handlers.set(uuid, new SnooAccessory(this, existing));
        } else {
          this.log.info('Adding SNOO %s (%s)', device.name ?? 'SNOO', device.serialNumber);
          const accessory = new this.api.platformAccessory(device.name || 'SNOO', uuid);
          accessory.context.device = device;
          this.handlers.set(uuid, new SnooAccessory(this, accessory));
          this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
        }
      } catch (e) {
        this.log.error('SNOO %s: failed to set up accessory: %s', device.serialNumber, String(e));
      }
    }

    // Prune accessories for devices no longer on the account — only reached
    // when discovery succeeded, so outages can't wipe anything.
    for (const [uuid, accessory] of this.accessories) {
      if (!discoveredUuids.includes(uuid)) {
        try {
          this.log.info('Removing stale accessory: %s', accessory.displayName);
          this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
          this.accessories.delete(uuid);
        } catch (e) {
          this.log.error('SNOO: failed to remove stale accessory %s: %s', accessory.displayName, String(e));
        }
      }
    }
  }

  /**
   * Retry discovery after a transient failure (network not up yet at boot is
   * the classic case). Exponential backoff, 60s doubling to a 15-minute cap.
   * Credential failures never get here — see discoverDevices.
   */
  private scheduleDiscoveryRetry(): void {
    if (this.shuttingDown || this.discoveryTimer) {
      return;
    }
    const delayS = Math.min(60 * 2 ** this.discoveryRetries, 900);
    this.discoveryRetries++;
    this.log.warn('SNOO: retrying discovery in %ds', delayS);
    this.discoveryTimer = setTimeout(() => {
      this.discoveryTimer = undefined;
      this.discoverDevices().catch((e) =>
        this.log.error('SNOO device discovery failed unexpectedly: %s', String(e)),
      );
    }, delayS * 1000);
  }

  /** Homebridge is shutting down — stop timers and close sockets so the process can exit. */
  private teardown(): void {
    this.shuttingDown = true;
    if (this.discoveryTimer) {
      clearTimeout(this.discoveryTimer);
      this.discoveryTimer = undefined;
    }
    for (const handler of this.handlers.values()) {
      handler.close();
    }
    this.snooApi?.close();
  }
}
