# Echo Radar

Turn your laptop into a bat. It plays short chirps from the speaker, listens for them bouncing back on the mic, and works out how far away things are from the delay. Sound travels at 343 metres per second, so the delay gives the distance.

It works, and it is fuzzy. Read the limits below before you expect a submarine.

## Run it

1. Download or clone this repo.
2. In the folder, run `python3 -m http.server 8080` (the mic only works on localhost or https, so opening the file directly will not work).
3. Open `http://localhost:8080` in Chrome, press Start, allow the mic, and stay still for a second while it calibrates. Then move something big (yourself, a book) toward and away from the laptop.

No install, no build step, no libraries. You can also host it free on GitHub Pages.

Want to see what a good signal looks like first? Press **Demo (simulated)**. That is fake data made in the page, not your room.

## How it works

1. **Chirp.** Every 50 ms the speaker plays an 8 ms sweep from 15 to 19 kHz. Most adults barely hear it, and most laptop speakers and mics can still handle it.
2. **Listen.** The mic records at the same time, with echo cancellation, noise suppression and auto gain all switched off (they would delete the echoes).
3. **Matched filter.** The recording is cross-correlated with the chirp. Wherever a copy of the chirp is hiding in the noise, you get a spike.
4. **Time zero.** The biggest spike is the sound going straight from speaker to mic. Everything is measured from there.
5. **Background subtraction.** Calibrate records the empty room. Subtracting it removes walls, the desk and the direct path, and leaves only what changed.
6. **Distance.** The strongest leftover spike is the nearest moving thing. Distance = delay x 343 / 2 (out and back).

The screen shows a radar view, the echo profile by distance, and a scrolling range-over-time waterfall.

Files:

- `dsp.js`: the maths (chirp, cross-correlation, peak picking). Pure functions, runs in Node too.
- `sonar-worklet.js`: AudioWorklet that plays the chirp and records the mic in the same loop.
- `app.js`: wiring and drawing.
- `test/dsp.test.js`: unit tests with a simulated echo.

## Tests

```
npm test
```

No dependencies to install. The tests simulate a chirp, an echo at a known distance, static clutter and noise, and check the estimate lands within 3 cm. In simulation the error is under 1 cm. Real rooms are much messier than the simulation.

## Honest limits

- Range is roughly 0.3 to 3 m and depends heavily on your hardware. Some laptops filter out everything above 16 kHz, or have a mic that barely hears the speaker. If the status says it cannot hear its own chirp, raise the volume or switch to an audible band.
- Big, flat, hard things reflect well (a person's torso, a book, a tray). A hand or a pen mostly will not show up.
- It gives distance only, not direction. One mic cannot tell left from right.
- Distances are measured from the direct speaker-to-mic path, so readings can be off by a few centimetres, more for very close objects.
- Fast movement blurs. Averaging more chirps gives a steadier picture but smears things that move quickly.
- Things that stand still for a long time are only visible compared to the calibration. If the room changes, calibrate again.
- Use the built-in speaker and mic. Headphones and Bluetooth will not work (Bluetooth adds a long, wobbly delay).
- 15 to 19 kHz is not silent for everyone. Pets and younger people may hear it. Keep the volume reasonable.
- Only checked in Chrome so far. Other browsers may treat the mic differently.

## License

MIT, Ansh Tuli.
