# pianoroll-trainer

An app for practicing an instrument with falling notes. You can score with any
of the **Screen keyboard**, **Microphone**, **MIDI keyboard**, **WebMidiLink**,
or **Web MIDI** inputs.

## Screenshots

Game Settings ![Game Settings](screenshots/01.png)

Gameplay Screen ![Gameplay Screen](screenshots/02.png)

## Build

```sh
bash build.sh
```

## Test

```sh
deno test tests/webmidilink_test.js  # WebMidiLink receiving
deno task eval-pitch --synth         # pitch detection
```

### Trying it without hardware

Open `scripts/midi-test.html` in a browser (such as Chrome). With a virtual MIDI
port set up (Windows: loopMIDI, macOS: IAC Driver, Linux:
`sudo modprobe snd-virmidi`), notes sent from that page reach the "MIDI
keyboard" input. You can send them from the page's keyboard or its scale and
chord buttons.

## Microphone pitch detection

For microphone input, instead of estimating a single pitch by autocorrelation,
the app checks each pitch of the song's notes against the FFT spectrum to see
whether it is sounding now, so chords and accompaniment work too. The design
rationale, band splitting, tuned values, verification results, and how to
reproduce them are in [pitch-detection.md](pitch-detection.md) (in Japanese).
