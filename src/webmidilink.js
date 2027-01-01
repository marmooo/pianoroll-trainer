// WebMidiLink (https://www.g200kg.com/en/docs/webmidilink/spec.html): MIDI
// messages as comma-separated hex strings over window.postMessage, e.g.
// "midi,90,3c,7f" for a note on. Level 0 is just those "midi,..." messages;
// "link,ready" (Level 1) is sent once when listening starts; presence after
// that is MIDI Active Sensing, "midi,fe", sent both ways.

export const WEB_MIDI_LINK_READY = "link,ready";

// The same messages also travel over this BroadcastChannel, so that an
// instrument app opened separately (not from here) can reach this app.
// BroadcastChannel only reaches the same origin in the same browser.
export const WEB_MIDI_LINK_CHANNEL = "marmooo-webmidilink";

/**
 * Parse a WebMidiLink "midi,..." message into MIDI bytes.
 * @param {unknown} data the postMessage data
 * @returns {Uint8Array | null} the bytes, or null when it is not such a message
 */
export function parseWebMidiLinkMessage(data) {
  if (typeof data !== "string") return null;
  const parts = data.split(",");
  if (parts[0] !== "midi" || parts.length < 2) return null;
  const bytes = new Uint8Array(parts.length - 1);
  for (let i = 1; i < parts.length; i++) {
    if (!/^[0-9a-fA-F]{1,2}$/.test(parts[i])) return null;
    bytes[i - 1] = parseInt(parts[i], 16);
  }
  return bytes;
}
