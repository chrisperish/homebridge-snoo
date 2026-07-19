/**
 * Cloud session for one Happiest Baby account.
 *
 * Owns the three HTTP-side concerns:
 *  - Cognito authentication (password login, scheduled refresh, re-login fallback)
 *  - REST device discovery
 *  - the PubNub history call used to seed/poll last-known device state
 *
 * Realtime traffic is deliberately elsewhere (SnooMqtt): this class only
 * deals in request/response, and its one outbound signal is the 'token'
 * event, telling MQTT connections to rebuild with the fresh IdToken.
 */
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { Logging } from 'homebridge';
import {
  AUTHORIZE_BODY,
  AUTHORIZE_URL,
  COGNITO_CLIENT_ID,
  COGNITO_ENDPOINT,
  COGNITO_HEADERS,
  DEVICES_URL,
  PUBNUB_ORIGIN,
  PUBNUB_SUBSCRIBE_KEY,
  TOKEN_REFRESH_MARGIN_S,
  restHeaders,
} from './constants.js';
import type { ActivityState, AuthorizationInfo, SnooDevice } from './types.js';

interface CognitoAuthResult {
  AuthenticationResult?: {
    AccessToken?: string;
    IdToken?: string;
    RefreshToken?: string;
    ExpiresIn?: number;
  };
  __type?: string;
  message?: string;
}

export class SnooApiError extends Error {}

/** Authentication-specific failure — lets the platform distinguish "bad password" from "API down". */
export class SnooAuthError extends SnooApiError {}

export class SnooApi extends EventEmitter {
  private auth?: AuthorizationInfo;
  private refreshTimer?: NodeJS.Timeout;
  private loginFailures = 0;

  constructor(
    private readonly email: string,
    private readonly password: string,
    private readonly log: Logging,
  ) {
    super();
  }

  /** Current Cognito IdToken. Throws if login hasn't happened yet. */
  get idToken(): string {
    if (!this.auth) {
      throw new SnooAuthError('Not authenticated');
    }
    return this.auth.awsId;
  }

  get authenticated(): boolean {
    return !!this.auth;
  }

  /**
   * Password login. Called once at startup and again only if a token refresh
   * fails outright. Deliberately not retried on failure — hammering Cognito
   * with a wrong password can lock the user's account.
   */
  async login(): Promise<void> {
    const result = await this.cognito({
      AuthParameters: { PASSWORD: this.password, USERNAME: this.email },
      AuthFlow: 'USER_PASSWORD_AUTH',
      ClientId: COGNITO_CLIENT_ID,
    });
    const ar = result.AuthenticationResult;
    if (!ar?.IdToken || !ar.RefreshToken) {
      throw new SnooAuthError('Cognito login response missing tokens');
    }
    this.auth = {
      snoo: this.auth?.snoo,
      awsAccess: ar.AccessToken ?? '',
      awsId: ar.IdToken,
      awsRefresh: ar.RefreshToken,
    };
    this.loginFailures = 0;
    this.scheduleRefresh(ar.ExpiresIn ?? 3600);
  }

  /** REFRESH_TOKEN_AUTH exchange. The response usually omits the refresh token — keep the old one. */
  private async refresh(): Promise<void> {
    if (!this.auth) {
      throw new SnooAuthError('Not authenticated');
    }
    const result = await this.cognito({
      AuthParameters: { REFRESH_TOKEN: this.auth.awsRefresh },
      AuthFlow: 'REFRESH_TOKEN_AUTH',
      ClientId: COGNITO_CLIENT_ID,
    });
    const ar = result.AuthenticationResult;
    if (!ar?.IdToken) {
      throw new SnooAuthError('Cognito refresh response missing IdToken');
    }
    this.auth = {
      ...this.auth,
      awsAccess: ar.AccessToken ?? this.auth.awsAccess,
      awsId: ar.IdToken,
      awsRefresh: ar.RefreshToken ?? this.auth.awsRefresh,
    };
    this.scheduleRefresh(ar.ExpiresIn ?? 3600);
  }

  /**
   * The refresh loop. Refresh tokens die after ~30 days, so a failed refresh
   * falls back to a full password login. Login retries are capped hard
   * (3 spaced attempts, then hourly) for the same lockout reason as login().
   */
  private async refreshOrRelogin(): Promise<void> {
    try {
      await this.refresh();
      this.log.debug('SNOO: refreshed Cognito session');
      this.emit('token');
      return;
    } catch (e) {
      this.log.warn('SNOO: token refresh failed (%s), falling back to full login', String(e));
    }
    try {
      await this.login();
      this.log.info('SNOO: re-authenticated with stored credentials');
      this.emit('token');
    } catch (e) {
      if (e instanceof SnooAuthError) {
        // Credentials rejected outright (password changed?). Retrying risks a
        // Cognito lockout and can never succeed — stop the loop for good.
        this.log.error(
          'SNOO: re-login rejected (%s) — not retrying. Update the password in the plugin config and restart Homebridge.',
          e.message,
        );
        return;
      }
      this.loginFailures++;
      const delayS = this.loginFailures <= 3 ? 60 * this.loginFailures : 3600;
      this.log.error('SNOO: re-login failed (%s); retrying in %ds', String(e), delayS);
      this.refreshTimer = setTimeout(() => void this.refreshOrRelogin(), delayS * 1000);
    }
  }

  private scheduleRefresh(expiresInS: number): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    const delayS = Math.max(expiresInS - TOKEN_REFRESH_MARGIN_S, 0);
    this.refreshTimer = setTimeout(() => void this.refreshOrRelogin(), delayS * 1000);
  }

  close(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = undefined;
    }
  }

  private async cognito(body: object): Promise<CognitoAuthResult> {
    const res = await fetch(COGNITO_ENDPOINT, {
      method: 'POST',
      headers: COGNITO_HEADERS,
      body: JSON.stringify(body),
    });
    const json = (await res.json().catch(() => ({}))) as CognitoAuthResult;
    if (!res.ok) {
      // Cognito errors arrive as {"__type": "NotAuthorizedException", "message": "..."}.
      // Only definitive credential rejections become SnooAuthError — the platform
      // treats those as fatal (no retry, lockout risk). 5xx/throttling must stay
      // retryable, so everything else is a plain SnooApiError.
      const detail = `Cognito auth failed (${res.status}): ${json.__type ?? ''} ${json.message ?? ''}`.trim();
      if (res.status < 500 && (json.__type === 'NotAuthorizedException' || json.__type === 'UserNotFoundException')) {
        throw new SnooAuthError(detail);
      }
      throw new SnooApiError(detail);
    }
    return json;
  }

  /**
   * List the SNOOs on the account. The response envelope carries other
   * Happiest Baby products under their own keys; only "snoo" is read.
   * Entries without a serial number are dropped — the serial is the accessory
   * identity, and a device without one can't be represented safely.
   */
  async getDevices(): Promise<SnooDevice[]> {
    const res = await fetch(DEVICES_URL, { headers: restHeaders(this.idToken) });
    if (!res.ok) {
      throw new SnooApiError(`Device list failed (${res.status})`);
    }
    const json = (await res.json()) as { snoo?: unknown };
    const devices = Array.isArray(json?.snoo) ? (json.snoo as SnooDevice[]) : [];
    return devices.filter((d) => {
      if (!d || typeof d.serialNumber !== 'string' || !d.serialNumber) {
        this.log.warn('SNOO: ignoring device entry without serialNumber');
        return false;
      }
      return true;
    });
  }

  /** Get (and cache) the "snoo" token that PubNub history requires as its auth key. */
  private async authorizePubnub(): Promise<string> {
    if (this.auth?.snoo) {
      return this.auth.snoo;
    }
    const res = await fetch(AUTHORIZE_URL, {
      method: 'POST',
      headers: restHeaders(this.idToken),
      body: JSON.stringify(AUTHORIZE_BODY),
    });
    if (!res.ok) {
      throw new SnooApiError(`PubNub authorize failed (${res.status})`);
    }
    const json = (await res.json()) as { snoo?: { token?: string } };
    const token = json?.snoo?.token;
    if (!token || !this.auth) {
      throw new SnooApiError('PubNub authorize response missing snoo.token');
    }
    this.auth.snoo = token;
    return token;
  }

  /**
   * Fetch the most recent ActivityState from PubNub history.
   *
   * There is no REST endpoint for live state — MQTT is push-only — so this is
   * the only way to *ask* for the current state. Used to seed HomeKit at
   * startup (before the first push arrives) and as the offline poll fallback.
   * The query-string shape mimics the official app's PubNub SDK call.
   */
  async getLastActivityState(serialNumber: string): Promise<ActivityState | undefined> {
    const snooToken = await this.authorizePubnub();
    const channel = encodeURIComponent(`ActivityState.${serialNumber}`);
    const params = new URLSearchParams({
      pnsdk: 'PubNub-Kotlin/7.4.0',
      l_pub: '0.064',
      auth: snooToken,
      requestid: randomUUID(),
      include_token: 'true',
      count: '1',
      include_meta: 'false',
      reverse: 'false',
      uuid: `android_${randomUUID().replace(/-/g, '').slice(0, 24)}_${randomUUID()}`,
    });
    const url = `${PUBNUB_ORIGIN}/v2/history/sub-key/${PUBNUB_SUBSCRIBE_KEY}/channel/${channel}?${params}`;
    const res = await fetch(url);
    if (!res.ok) {
      throw new SnooApiError(`PubNub history failed (${res.status})`);
    }
    const json = (await res.json()) as unknown;
    return findActivityState(json);
  }
}

/**
 * Dig the status document out of the PubNub history envelope.
 *
 * The envelope is the standard PubNub array-of-arrays, but the exact nesting
 * of the message varies (include_token wraps entries in {message, timetoken}).
 * Rather than hardcode a path, search for the object carrying system_state —
 * the same heuristic python-snoo uses.
 */
function findActivityState(node: unknown, depth = 0): ActivityState | undefined {
  if (depth > 6 || node === null || typeof node !== 'object') {
    return undefined;
  }
  if ('system_state' in (node as Record<string, unknown>)) {
    return node as ActivityState;
  }
  const values = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
  for (const v of values) {
    const found = findActivityState(v, depth + 1);
    if (found) {
      return found;
    }
  }
  return undefined;
}
