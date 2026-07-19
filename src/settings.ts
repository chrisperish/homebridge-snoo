/**
 * Identifiers that tie the plugin together across Homebridge:
 *
 * - PLATFORM_NAME must match the "platform" value users put in config.json
 *   and the "pluginAlias" in config.schema.json.
 * - PLUGIN_NAME must match the npm package name; Homebridge uses it to route
 *   accessory registration back to this plugin.
 */
export const PLATFORM_NAME = 'SnooPlatform';
export const PLUGIN_NAME = 'homebridge-snoo';
