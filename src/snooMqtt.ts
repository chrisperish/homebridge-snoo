/**
 * Realtime channel to one SNOO: MQTT over WebSocket against AWS IoT.
 *
 * Connection model — the part worth understanding before touching this file:
 * the Cognito IdToken rides in the WebSocket *upgrade* headers and is fixed
 * for the socket's lifetime. Tokens expire hourly, so reconnection can never
 * reuse a client object; every (re)connect builds a brand-new client that
 * reads the token through the getIdToken callback. That is why mqtt.js's
 * built-in reconnect is disabled (reconnectPeriod: 0) and reconnects are
 * managed here with exponential backoff, and why the platform calls rebuild()
 * after every token refresh.
 *
 * Emits: 'status' (ActivityState), 'connected', 'disconnected'.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import mqtt, { type MqttClient } from 'mqtt';
import type { Logging } from 'homebridge';
import { MQTT_USERNAME } from './constants.js';
import type { ActivityState, SnooCommandState, SnooDevice } from './types.js';

const CONNECT_TIMEOUT_MS = 10_000;
/** How long a command may wait for the connection before failing over to HomeKit. */
const COMMAND_WAIT_MS = 30_000;
/**
 * Start commands get a much smaller budget: a stop arriving 30s late is
 * safe, but a start silently firing half a minute after the user tapped it
 * would rock a bassinet nobody is watching.
 */
export const START_COMMAND_WAIT_MS = 3_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 300_000;

export class SnooMqttError extends Error {}

export class SnooMqtt extends EventEmitter {
  private client?: MqttClient;
  private reconnectTimer?: NodeJS.Timeout;
  private backoffMs = BACKOFF_MIN_MS;
  private closed = false;
  private readonly endpoint: string;
  private readonly thingName: string;

  constructor(
    device: SnooDevice,
    private readonly getIdToken: () => string,
    private readonly log: Logging,
  ) {
    super();
    const iot = device.awsIoT;
    if (!iot?.clientEndpoint || !iot.thingName) {
      // Pre-AWS-migration units have no IoT block; the accessory falls back to polling.
      throw new SnooMqttError(`SNOO ${device.serialNumber} has no AWS IoT endpoint`);
    }
    // === false on purpose: the field is optional and absence is fine, but an
    // explicit "not ready" means the backend hasn't migrated this unit yet —
    // connecting would just loop against a broker that rejects it.
    if (iot.clientReady === false) {
      throw new SnooMqttError(`SNOO ${device.serialNumber} AWS IoT client is not ready`);
    }
    this.endpoint = iot.clientEndpoint;
    this.thingName = iot.thingName;
  }

  get connected(): boolean {
    return this.client?.connected ?? false;
  }

  private get statusTopic(): string {
    return `${this.thingName}/state_machine/activity_state`;
  }

  private get controlTopic(): string {
    return `${this.thingName}/state_machine/control`;
  }

  /** Open a fresh connection, replacing any existing one. Safe to call repeatedly. */
  connect(): void {
    if (this.closed) {
      return;
    }
    this.teardownClient();

    let token: string;
    try {
      token = this.getIdToken();
    } catch {
      // Auth isn't ready yet — back off and retry; login completion will land eventually.
      this.log.debug('SNOO MQTT %s: no token yet, delaying connect', this.thingName);
      this.scheduleReconnect();
      return;
    }

    const client = mqtt.connect(`wss://${this.endpoint}:443/mqtt`, {
      // The app speaks MQTT 3.1 ('MQIsdp'); AWS IoT also accepts 3.1.1 if this
      // ever stops handshaking (protocolVersion: 4, protocolId: 'MQTT').
      protocolVersion: 3,
      protocolId: 'MQIsdp',
      username: MQTT_USERNAME,
      clientId: `HB_${randomUUID()}`, // must be unique per connection or IoT kicks the older one
      wsOptions: { headers: { token } },
      connectTimeout: CONNECT_TIMEOUT_MS,
      keepalive: 60,
      reconnectPeriod: 0, // reconnects are managed here — see file header
      clean: true,
    });
    this.client = client;

    client.on('connect', () => {
      this.log.debug('SNOO MQTT %s: connected', this.thingName);
      client.subscribe(this.statusTopic, (err) => {
        if (err) {
          // A connection we can't subscribe on is worse than no connection:
          // commands would work while state silently froze. Tear it down so
          // the accessory sees 'disconnected' (and starts its poll fallback)
          // and let backoff retry. The identity guard is load-bearing —
          // end(true) flushes pending subscribe callbacks with an error, so
          // this callback can fire late for an already-superseded client.
          if (this.client !== client) {
            return;
          }
          this.log.warn('SNOO MQTT %s: subscribe failed, reconnecting: %s', this.thingName, String(err));
          this.client = undefined;
          client.removeAllListeners();
          client.on('error', () => {}); // discarded clients can still emit 'error' — see teardownClient
          client.end(true);
          this.emit('disconnected');
          this.scheduleReconnect();
          return;
        }
        // Reset backoff only now: a broker that accepts CONNACK but rejects
        // SUBACK would otherwise retry in a tight 1s loop forever.
        this.backoffMs = BACKOFF_MIN_MS;
        this.emit('connected');
        // The device only pushes on events; ask for an immediate snapshot so
        // HomeKit is current right after (re)connecting.
        this.publish({ command: 'send_status' }).catch((e) =>
          this.log.debug('SNOO MQTT %s: send_status failed: %s', this.thingName, String(e)),
        );
      });
    });

    client.on('message', (_topic, payload) => {
      let status: ActivityState;
      try {
        status = JSON.parse(payload.toString()) as ActivityState;
      } catch {
        this.log.debug('SNOO MQTT %s: non-JSON status message ignored', this.thingName);
        return;
      }
      this.emit('status', status);
    });

    client.on('error', (err) => {
      // 'close' always follows and owns the reconnect; this is just for the log.
      this.log.debug('SNOO MQTT %s: error: %s', this.thingName, String(err));
    });

    client.on('close', () => {
      if (this.client !== client) {
        return; // an old socket closing after being superseded — ignore
      }
      this.emit('disconnected');
      this.scheduleReconnect();
    });
  }

  /** Tear down and reconnect with the current IdToken. Called after every token refresh. */
  rebuild(): void {
    if (this.closed) {
      return;
    }
    this.log.debug('SNOO MQTT %s: rebuilding connection with fresh token', this.thingName);
    this.connect();
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) {
      return;
    }
    // ±25% jitter so a fleet of accessories doesn't reconnect in lockstep.
    const jitter = this.backoffMs * 0.25 * (2 * Math.random() - 1);
    const delay = Math.round(this.backoffMs + jitter);
    this.log.debug('SNOO MQTT %s: reconnecting in %dms', this.thingName, delay);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, delay);
    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
  }

  private teardownClient(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.client) {
      const old = this.client;
      this.client = undefined;
      old.removeAllListeners();
      // mqtt.js internals (e.g. the connack timer) can emit 'error' on the
      // discarded client after listeners are stripped; with no listener that
      // would crash the whole Homebridge process.
      old.on('error', () => {});
      old.end(true);
    }
  }

  close(): void {
    this.closed = true;
    this.teardownClient();
  }

  /**
   * Wait (bounded) for the connection before sending a command. The default
   * mirrors python-snoo's 30s grace so a command issued during a brief
   * reconnect still goes through — but the budget is per-command: callers
   * whose command is only safe when fresh (start) pass a small one.
   */
  private async waitForConnection(maxWaitMs: number): Promise<MqttClient> {
    if (this.client?.connected) {
      return this.client;
    }
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 250));
      if (this.closed) {
        break;
      }
      if (this.client?.connected) {
        return this.client;
      }
    }
    throw new SnooMqttError(`SNOO ${this.thingName}: not connected`);
  }

  private async publish(payload: Record<string, unknown>, maxWaitMs = COMMAND_WAIT_MS): Promise<void> {
    const client = await this.waitForConnection(maxWaitMs);
    const body = JSON.stringify({
      ts: Math.floor((Date.now() / 1000) * 1e7), // the app's timestamp unit: unix seconds × 10^7
      ...payload,
    });
    await new Promise<void>((resolve, reject) => {
      client.publish(this.controlTopic, body, (err) => (err ? reject(err) : resolve()));
    });
  }

  /** Start soothing. Never retried automatically — this rocks a bassinet with a baby in it. */
  async startSnoo(): Promise<void> {
    await this.publish({ command: 'start_snoo' }, START_COMMAND_WAIT_MS);
  }

  /**
   * Jump to a specific state/level. `hold` rides along on every transition —
   * there is no standalone hold command, so toggling hold means re-sending
   * the current level with the new hold flag. Callers pass a small maxWaitMs
   * when the transition would start motion from a stop.
   */
  async goToState(state: SnooCommandState, hold: boolean, maxWaitMs = COMMAND_WAIT_MS): Promise<void> {
    await this.publish({ command: 'go_to_state', state, hold: hold ? 'on' : 'off' }, maxWaitMs);
  }

  async stop(): Promise<void> {
    await this.goToState('ONLINE', false);
  }

  /** Ask the device to push a status message now. */
  async requestStatus(): Promise<void> {
    await this.publish({ command: 'send_status' });
  }
}
