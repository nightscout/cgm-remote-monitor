'use strict';

/*
 * The settings a client may be shown, for every channel that sends them
 * (REST /api/v1/status, the websocket status). Both fields pass through
 * settings.filteredSettings so secureSettings keys (apnsKey, apnsKeyId,
 * developerTeamId, userName, password, obscured...) never leave the server.
 * Build the pair here rather than per channel so the channels cannot drift.
 */
function clientSettings (settings, extendedClientSettings) {
  return {
    settings: settings.filteredSettings(settings)
    , extendedSettings: settings.filteredSettings(extendedClientSettings || {})
  };
}

module.exports = clientSettings;
