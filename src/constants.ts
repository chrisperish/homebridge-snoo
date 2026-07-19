/**
 * Wire-level constants for the unofficial Happiest Baby cloud API.
 *
 * Everything in this file is reverse-engineered from the official mobile app
 * (by way of python-snoo and the Home Assistant SNOO integration) and can be
 * rotated by Happiest Baby without notice. Keeping every magic value in one
 * place means an API change is a one-file fix. US / us-east-1 accounts only.
 *
 * See docs/API-SPEC.md for the full protocol description.
 */

/** Cognito user-pool endpoint. Login is a plain USER_PASSWORD_AUTH call — no SRP, no user-pool ID needed. */
export const COGNITO_ENDPOINT = 'https://cognito-idp.us-east-1.amazonaws.com/';

/** The Happiest Baby app's Cognito app-client ID. */
export const COGNITO_CLIENT_ID = '6kqofhc8hm394ielqdkvli0oea';

export const API_BASE = 'https://api-us-east-1-prod.happiestbaby.com';

/** Exchanges a Cognito IdToken for the "snoo" token used as the PubNub auth key. */
export const AUTHORIZE_URL = `${API_BASE}/us/me/v10/pubnub/authorize`;

/** Lists every Happiest Baby device on the account; SNOOs live under the "snoo" key. */
export const DEVICES_URL = `${API_BASE}/hds/me/v11/devices`;

/**
 * Legacy PubNub keyspace. Realtime traffic moved to AWS IoT, but PubNub
 * history is still the only way to *poll* the last known device state, so we
 * keep it for the startup seed and the offline fallback.
 */
export const PUBNUB_ORIGIN = 'https://happiestbaby.pubnubapi.com';
export const PUBNUB_SUBSCRIBE_KEY = 'sub-c-97bade2a-483d-11e6-8b3b-02ee2ddab7fe';

/**
 * Headers for Cognito calls. The server fingerprints the official Android
 * app, so these are sent verbatim — including the okhttp user-agent.
 */
export const COGNITO_HEADERS: Record<string, string> = {
  'x-amz-target': 'AWSCognitoIdentityProviderService.InitiateAuth',
  'accept-language': 'US',
  'content-type': 'application/x-amz-json-1.1',
  'accept-encoding': 'gzip',
  'user-agent': 'okhttp/4.12.0',
  'accept': 'application/json',
};

/**
 * Headers for happiestbaby.com REST calls. Note the bearer token is the
 * Cognito *IdToken*, not the AccessToken — the API validates the identity
 * token everywhere.
 */
export const restHeaders = (idToken: string): Record<string, string> => ({
  'authorization': `Bearer ${idToken}`,
  'accept-language': 'US',
  'content-type': 'application/json; charset=UTF-8',
  'accept-encoding': 'gzip',
  'user-agent': 'okhttp/4.12.0',
  'accept': 'application/json',
});

/**
 * App-fingerprint metadata the authorize endpoint expects. The values mimic a
 * real Android install of the Happiest Baby app and are sent verbatim; the
 * server does not appear to validate them individually, but an empty body is
 * rejected.
 */
export const AUTHORIZE_BODY = {
  advertiserId: '',
  appVersion: '1.8.7',
  device: 'panther',
  deviceHasGSM: true,
  locale: 'en',
  os: 'Android',
  osVersion: '14',
  platform: 'Android',
  timeZone: 'America/New_York',
  userCountry: 'US',
  vendorId: 'eyqurgwYQSqmnExnzyiLO5',
} as const;

/**
 * MQTT username expected by the AWS IoT custom authorizer. It is a literal
 * string (yes, including the "?"), matching what the iOS app sends. The real
 * credential is the IdToken carried in the WebSocket upgrade headers.
 */
export const MQTT_USERNAME = '?SDK=iOS&Version=2.40.1';

/**
 * Refresh the Cognito session this many seconds before token expiry. Five
 * minutes of margin keeps the MQTT reconnect (which needs a fresh token)
 * comfortably ahead of the server-side expiry.
 */
export const TOKEN_REFRESH_MARGIN_S = 300;
