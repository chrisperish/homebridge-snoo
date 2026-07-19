/**
 * Plugin entry point. Homebridge imports this module and calls the default
 * export with its API handle; registering the platform class is all that
 * happens here — real work starts in SnooPlatform once Homebridge finishes
 * launching.
 */
import type { API } from 'homebridge';
import { SnooPlatform } from './platform.js';
import { PLATFORM_NAME } from './settings.js';

export default (api: API): void => {
  api.registerPlatform(PLATFORM_NAME, SnooPlatform);
};
