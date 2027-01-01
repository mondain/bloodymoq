# bloodymoq: a Media over QUIC player in Blood

Status: approved 2026-12-31. All five milestones work, tested against the Red5 relay on that date: the program plays a broadcast's picture as ASCII with its sound, lists its tracks, or receives them and reports. Ten minutes each of CMAF and LOC came whole, 92,235 objects, none more than 36 ms later than the quickest. In a clip of flashes and beeps, sound was 11 ms ahead of the picture as measured, which is about 32 ms of the player's own, steady for a minute with and without 2% loss. Over WebTransport the Red5 relay gives the same: 25 seconds of playback matched raw QUIC frame for frame, and 45 seconds of 1080p had no stalls. The public relay opens a session too, but no broadcast was played from it.

## Intent

A terminal player for live MoQ streams: moqy's ASCII playback, written in Blood. It is the sibling of `bloodyvid` and reuses what that project taught us. moqy does this in C over moq5 and quicst; here the transport (`bloodyquic`), MOQT, catalog, packaging, timing and drawing are all Blood.

```
bloodymoq moqt://red5.xrtc.xyz:4433 live/stream1
bloodymoq https://red5.xrtc.xyz:4433/moq live/stream1
```

## Goals

- Subscribe to one namespace over raw QUIC or WebTransport with MOQT draft 22, find its tracks from the catalog, and play video as grayscale ASCII with sound in sync.
- Play what moqxr publishes by default (CMAF) and its LOC mode.
- Recover from a stalled network by skipping forward, as `bloodyvid` does, and always give the terminal back.

## Non-goals for the first version

Publishing, other drafts, DRM, seeking and replay, LOCMAF, switching between qualities, an SDL video window.

## Anti-goals

- Any C beyond FFmpeg's decode wrapper.
- Playing late: falling steadily behind live is worse than a visible skip.
- A general MoQ library. The session code serves a player; it can be lifted out later if something else needs it.

## Constraints

- Blood 0.0.29, and `bloodyquic` by git tag.
- FFmpeg decodes, through `bloodyvid`'s 133-line `codec.c`. SDL2 plays sound, called directly from Blood.
- Draft 22 only, because moqy, moqxr (its default) and the Red5 relay all support it. ALPN `moqt-22`.

## Approaches considered

| Question | Chosen | Instead of |
|---|---|---|
| Transport | Raw QUIC in Blood, in its own repo | ngtcp2 (C) or quicst (Rust). See the `bloodyquic` spec |
| Display | ASCII in the terminal | `bloodyvid`'s SDL window. Easy to add later, as the decoder output is the same |
| Sharing code with `bloodyvid` | Copy the decoder wrapper, pacer and speaker | A dependency on `bloodyvid` would bring RTMP and a second program along. A shared third repo is worth it when a third user appears |

## Design

`wire`, `message`, `data` and `session` are files of one namespace, `bloodymoq.moqt`. `exchange` joins a session to its `bloodyquic` connection. Everything above the last three rows is sans-I/O.

| Part | Job |
|---|---|
| `wire` | The vi64 integer (not QUIC's varint), key-value pairs, parameters, namespaces |
| `message` | SETUP, SUBSCRIBE, SUBSCRIBE_OK, REQUEST_OK, REQUEST_ERROR, PUBLISH_STATE_NOTIFY, PUBLISH_DONE, GOAWAY |
| `data` | Subgroup streams, fetch streams, object datagrams, padding streams |
| `session` | Streams in, objects out; owns request IDs and track aliases |
| `catalog` | MSF JSON: tracks, packaging, codec, init data |
| `choose` | Picks the video and audio tracks, and says why others cannot be played |
| `unpack`, `cmaf` | One object in, timed samples out. `unpack` reads LOC itself |
| `tally`, `receive` | Count what came, what is missing and how late it was, without playing it |
| `timeline` | Orders objects across streams, drops what is too late |
| `ascii` | A luma plane in, characters out |
| `codec`, `pacer`, `meter`, `speaker` | From `bloodyvid` |
| `terminal` | Alternate screen, size, keys, restore on exit. Keys come from `/dev/tty`, opened separately so that the shell's own input is left alone |
| `player`, `main` | The loop and the command line |

### Session

1. Connect with ALPN `moqt-22`, and wait until the handshake is confirmed before sending anything of MOQT. QUIC allows speaking one round trip sooner, but when such early data overtakes the end of the handshake the Red5 relay acknowledges it, never acts on it, and stops serving everyone for about 10 s (seen 2026-12-31). Open a unidirectional control stream and send SETUP with AUTHORITY, and PATH when the URL has one. The port defaults to 443, as the draft says.
2. Accept the server's control stream. A missing or closed control stream is an error.
3. SUBSCRIBE to the track `catalog` in the given namespace, on its own bidirectional stream: LOCATION_FILTER type 5 (Next Object) plus FILL_PARAMETERS whose filter is type 1 with StartGroup 1. That delivers the current catalog group at once, then updates. In draft 22 this takes the place of the Joining FETCH that MSF describes. The Red5 relay does not open a fill stream: it sends the catalog group it holds as an ordinary subgroup, and may send PUBLISH_DONE before it, so the player listens for 2 s more after PUBLISH_DONE. When a publisher vanishes without withdrawing its broadcast, the relay said nothing for the 12 s we watched, so silence must count as an end too.
4. SUBSCRIBE to the chosen tracks with LOCATION_FILTER type 1, StartGroup 0: the next group. Video then always starts on a keyframe, at the cost of waiting up to one group.
5. On quit, cancel the request streams and close the session with NO_ERROR.

Objects can arrive before the SUBSCRIBE_OK that names their alias, so unknown aliases are held, up to 1 MiB for at most 2 s. Duplicate objects are dropped by group and object ID, because moqxr may send the catalog group twice. Every message draft 22 lets a publisher send is recognised, even where the player ignores it; PUBLISH_STATE_NOTIFY on a subscription is one. Unknown message or stream types close the session, as the draft requires. GOAWAY ends playback with a message; following it to another server is not in the first version.

### Choosing tracks

- Video: `avc1`/`avc3`, `packaging` `cmaf` or `loc`. With several, take the smallest picture at least 160 pixels high. ASCII cannot show more, and it decodes faster.
- Audio: `mp4a.40.2`, the first one in the same `renderGroup` as the video, or else the first one.
- Skipped tracks (encrypted, or an unsupported codec or packaging) are listed on exit. If nothing is playable, say so and exit 1.
- Initialization data comes from `initRef` and `initDataList`, in MSF-01 and MSF-02 alike. LOC tracks may carry it as a track or object property instead.
- A catalog update that removes a playing track ends that track. Delta updates otherwise change nothing in the first version.

### Media

- **LOC:** one frame per object. Timestamp is property 0x10 in Timescale 0x08 units; video config is 0x0D and audio config 0x0F. moqxr sends both on every object, with length-prefixed video. LOC also allows video with start codes and no config at all, so `codec.c` must accept an empty config for H.264; `bloodyvid`'s copy refuses it.
- **CMAF:** read avcC and esds from the init segment; then `tfdt`, `tfhd`, `trun` and `mdat` from each object. All samples in all `moof`/`mdat` pairs of an object are played. moqy handles only a single `mdat`.
- Both produce `bloodyvid`'s packet: milliseconds, decode order, a keyframe flag and bytes.
- **Ordering:** play groups in order. When a newer group is ready and the current one has nothing to show by its deadline, drop the rest of the current group and send STOP_SENDING on its streams. When an object is missing inside a group, nothing more is decoded until the next key frame, so there is a short freeze rather than a smeared picture. Sound that is missing becomes silence of the same length, so that what follows stays on time.

### Display

- moqy's ten shades, ` .:-=+*#%@`, from the decoder's Y plane directly, so no colour conversion or scaler is needed. Video black (16) and white (235) are stretched to the whole range of shades.
- Each character is the average of the pixels it covers, not a single sample, which should flicker less.
- The picture keeps its shape, taking a character as twice as tall as it is wide. moqy stretches to fill.
- At most 240 by 100 characters. The terminal size is read again on SIGWINCH or once a second.
- One write per frame, with the cursor moved home rather than the screen cleared.
- The bottom line shows mute, left and right level bars using `bloodyvid`'s meter, and counts. `--waveform` shows moqy's five-line waveform instead.
- The cursor and normal screen come back on quit, Ctrl-C, SIGTERM and errors. Standard output must be a terminal.

### Command line

| Option | Effect |
|---|---|
| `-l`, `--list` | List the tracks and exit |
| `-r`, `--receive SECONDS` | Receive the chosen tracks without playing them, then report. Exit 0 only if they came whole |
| `-b`, `--buffer MS` | How far to stay behind live (default 300) |
| `-m`, `--mute` | Start muted |
| `-w`, `--waveform` | Draw the sound and do not open the speaker |
| `--insecure-skip-verify` | Accept any certificate, for a local test relay |

Keys: `m` mutes, `q`, Esc and Ctrl-C quit. If no sound device opens, it uses the waveform. Sound that cannot be decoded or is refused does not stop the picture, and a broadcast of sound alone plays too. On exit it prints frames shown and dropped, groups cut short and stalls.

### The loop

One thread, as in `bloodyvid`: read datagrams, run QUIC timers, pass objects to the decoders, draw what is due, then sleep until the next QUIC deadline, frame time or 5 ms, whichever is first. Decoding or drawing a frame must not delay acknowledgements by more than 25 ms.

## Milestones

`bloodyquic` milestones 1 and 2 come first.

1. **Catalog.** Connects to the Red5 relay and prints the tracks a moqxr publisher offers.
2. **Objects.** Receives LOC and CMAF tracks for 10 minutes and reports counts, gaps and latency. Needs `bloodyquic` 3.
3. **Picture.** ASCII video on the real terminal.
4. **Sound.** Speaker, waveform, mute and sync. Sound within 60 ms of the picture, the limit `bloodyvid`'s pacer uses. First release.
5. **WebTransport.** `https://host/path` through `bloodyquic.wt`, with no change above the session layer.

## Tests

- The draft's vi64 examples, and messages built by hand from the draft's layouts.
- Bytes captured from the Red5 relay and moqxr, kept as fixtures. Captures use generated test video, never the user's camera.
- Session tests over scripted streams, including objects before SUBSCRIBE_OK, resets mid-object, duplicates and random bytes.
- ASCII output compared with exact expected text for small pictures.
- End to end by hand: moqxr publishes a test pattern and tone to `live/<name>` on the Red5 relay, because Red5 needs the first part of a namespace to be one of its applications.

## Left to the builder

Internal names and file splits, the exact layout of the status line, how captured fixtures are stored, and the size of read buffers.

## Later codecs

The first release plays H.264 and AAC. Opus and HEVC are small additions to `codec.c`. AV1 also needs a decoder library that FFmpeg may not have been built with.

## Where things are

moqy, moqxr and quicst are checkouts in `../../github-moq`, and on GitHub under `mondain` (moqxr under `openmoq`). The test relays are the Red5 ones named above. `bloodymoq` cannot run in CI or be released until `bloodyquic` is on GitHub with a tag.

Drafts are in `docs/`: MOQT 22, MSF 02, CMSF 01 and LOC 05. Licence: Apache 2.0, as for `bloodyvid`.
