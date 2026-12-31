'use strict';

// Discord error codes that mean "this interaction token can no longer be answered":
//   10062 Unknown interaction                — token expired (>3s) or never valid for this app
//   40060 Interaction has already been acknowledged — another process/handler answered it
// Both are terminal: retrying a reply can never succeed, so callers should stay quiet.
const ACK_ERROR_CODES = new Set([10062, 40060]);

/**
 * @param {any} error
 * @returns {boolean}
 */
function isInteractionAckError(error) {
  const code = error?.code ?? error?.rawError?.code;
  return ACK_ERROR_CODES.has(Number(code));
}

module.exports = { ACK_ERROR_CODES, isInteractionAckError };
