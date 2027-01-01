# bloodymoq

A player for live Media over QUIC (MoQ) broadcasts that draws the picture as text in your terminal, with sound. It is written in the [Blood](https://github.com/anomalyco/blood) programming language.

<p align="center">
  <img src="assets/screenshot.png" alt="A live camera stream drawn as green characters in a terminal, with sound levels and frame counts on the bottom line" width="760">
</p>

QUIC, TLS, WebTransport, MoQ Transport, the catalog, unpacking, timing and drawing are all Blood, on top of [bloodyquic](https://github.com/mondain/bloodyquic). FFmpeg is used only to decode, through a small C wrapper over `libavcodec`, and SDL2 plays the sound.

> **Early and unaudited.** Nobody has reviewed the cryptography or the protocol code for security, and Blood itself is pre-alpha.

## Download

The [releases](https://github.com/mondain/bloodymoq/releases) have a Linux x86-64 binary built on Ubuntu 24.04. It needs FFmpeg 6.1 and SDL2:

```sh
sudo apt install libavcodec60 libsdl2-2.0-0
```

With any other FFmpeg version, build from source.

## Requirements to build

- Linux x86-64
- Blood 0.0.29, which `package.blood` pins, and Clang 16 or newer
- Development files for `libavcodec`, `libavutil` and SDL2

## Build and run

```sh
blood build bloodymoq.main --release -o bloodymoq
./bloodymoq moqt://host:4433 live/stream1
./bloodymoq https://host:4433/moq live/stream1
```

`moqt://` is raw QUIC and `https://` is WebTransport. The path depends on the server; the Red5 relays use `/moq`. The second argument is the broadcast's namespace.

| Option | Effect |
|---|---|
| `-b`, `--buffer MS` | How far to stay behind live (default 300). Raise it on a poor network. |
| `-m`, `--mute` | Start muted |
| `-w`, `--waveform` | Draw the sound instead of playing it |
| `-l`, `--list` | List the broadcast's tracks and exit |
| `-r`, `--receive SECONDS` | Receive without playing, then report what was missing or late |
| `--insecure-skip-verify` | Accept any certificate, for a test server |

| Key | Action |
|---|---|
| `m` | Mute or unmute |
| `q`, `Esc`, `Ctrl-C` | Quit |

The bottom line shows the sound levels, and how many frames were shown, dropped as too late or lost when a group was cut short. A bigger window or a smaller font gives a finer picture.

## Something to play

[moqxr](https://github.com/openmoq/moqxr) publishes an MP4 file to a relay as a live broadcast:

```sh
openmoq-publisher --input clip.mp4 --draft 22 --transport raw --paced --loop \
    --publish-catalog --packaging cmaf --namespace live/stream1 --endpoint host:4433
```

## In a browser

The player also runs at [mondain.github.io/bloodymoq](https://mondain.github.io/bloodymoq/).

`web/` has the page. It plays a broadcast, with the picture as text. A broadcast of sound alone does not play there yet. The player's Blood code runs there as WebAssembly, and `web/page.js` only lends it the browser's WebTransport, decoders, sound and page. Building it also needs `wasm-ld`, such as from `lld-18`:

```sh
./web/build.sh
python3 -m http.server -d web/dist
```

Then open `http://localhost:8000`. The relay must be an `https://` address with a certificate that the browser trusts, and the browser must let a page choose the WebTransport protocol, as recent ones do. It has been tested with Chrome 159 and Firefox 162.

A public page may reach a relay with a private address only if you allow it: the browser asks for access to the local network, or has it in the page's site settings.

## Limits

- MoQ Transport draft 22 only. Over WebTransport, the server must speak draft 16 of that.
- H.264 and AAC-LC only, in CMAF or LOC packaging
- No encrypted tracks or compressed catalogs
- Picks one quality and stays with it
- Software decoding
- No automatic reconnect

It has been tested with the Red5 relay and moqxr.

## Tests

```sh
blood test
```

## Releasing

Run the Release workflow from the Actions tab and choose which part of the version to raise. It tests, builds, updates `package.blood`, tags and publishes. Tick "dry run" to stop after the build.

## License

[Apache License 2.0](LICENSE). The Internet-Drafts in `docs/` are not covered by it: they are unchanged copies for reference, under the IETF Trust's terms.
