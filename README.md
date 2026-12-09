# Ostinato

A looper for synths and other instruments that runs in the browser. Plug in, record a loop, stack layers on top and jam.

Works in Chrome, Edge and Safari on computers, iPhone, iPad and Android, with any audio interface. It must be served over https (GitHub Pages does this) or from localhost.

- Six loop pads: tap to record, tap to loop, tap to overdub
- Free mode (the first loop sets the length) or Tempo mode (BPM, bars, click, count-in)
- Tracks can be 2×, 4× or 8× the main loop
- Undo per layer, volume per track, auto-stop, record "on the one"
- Latency compensation with a loopback measurement
- MIDI pedal mapping (not available in iOS Safari), keyboard shortcuts
- Export the mix as WAV; installable as an app and works offline

Run locally: `npx serve .` then open the localhost address.
