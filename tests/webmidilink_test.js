// WebMidiLink の受信側の確認: "midi,90,3c,7f" 形式だけを MIDI バイト列にし、
// それ以外は null にすること。
//
// 実行:  deno test tests/webmidilink_test.js

import {
  parseWebMidiLinkMessage,
  WEB_MIDI_LINK_READY,
} from "../src/webmidilink.js";

function assertEquals(actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`expected ${e}, got ${a}`);
}

Deno.test("note on / off", () => {
  assertEquals([...parseWebMidiLinkMessage("midi,90,3c,7f")], [0x90, 60, 127]);
  assertEquals([...parseWebMidiLinkMessage("midi,80,3c,40")], [0x80, 60, 64]);
  // 1 桁の 16 進数と大文字も受ける (仕様の例は "midi,b0,78,0")
  assertEquals([...parseWebMidiLinkMessage("midi,B0,78,0")], [0xb0, 120, 0]);
});

Deno.test("not a WebMidiLink MIDI message", () => {
  assertEquals(parseWebMidiLinkMessage(WEB_MIDI_LINK_READY), null);
  assertEquals(parseWebMidiLinkMessage("midi"), null);
  assertEquals(parseWebMidiLinkMessage("midi,90,zz,7f"), null);
  assertEquals(parseWebMidiLinkMessage("midi,90,100,7f"), null);
  assertEquals(parseWebMidiLinkMessage({ type: "tick" }), null);
  assertEquals(parseWebMidiLinkMessage(null), null);
});
