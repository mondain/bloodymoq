// Lends the browser's WebTransport, video decoder and page to the player, which is Blood: see src/web.blood.
// Nothing is decided here.

const form = document.getElementById('form');
const status = document.getElementById('status');
const tracks = document.getElementById('tracks');
const stop = document.getElementById('stop');
const picture = document.getElementById('picture');
const below = document.getElementById('below');

/** What each visit has open, by the player's handle for it. */
const visits = new Map();

const copy = (at, n) => new Uint8Array(wasm.memory.buffer, at >>> 0, n >>> 0).slice();
const text = (at, n) => new TextDecoder().decode(copy(at, n));

function say(what, bad) {
  status.textContent = what;
  status.classList.toggle('bad', bad);
}

/** Calls an export with the strings and byte arrays among `args` lent to it. */
function call(name, ...args) {
  const lent = [];
  const flat = args.flatMap((a) => {
    const bytes = typeof a === 'string' ? new TextEncoder().encode(a) : a;
    if (!(bytes instanceof Uint8Array)) return [a];
    if (bytes.length === 0) return [0, 0];
    const at = wasm.blood_alloc(bytes.length, 16) >>> 0;
    if (at === 0) throw new Error('out of memory');
    new Uint8Array(wasm.memory.buffer).set(bytes, at);
    lent.push([at, bytes.length]);
    return [at, bytes.length];
  });
  let result;
  try {
    result = wasm[name](...flat);
  } catch (e) {
    // After a trap it takes no more calls.
    for (const visit of visits.keys()) forget(visit);
    say('the player broke down. Reload the page to try again', true);
    throw e;
  }
  for (const [at, n] of lent) wasm.blood_free(at, n);
  return result;
}

/** Tells the player something about a visit, unless that is over. */
function tell(visit, name, ...args) {
  if (visits.has(visit)) return call(name, visit, ...args);
}

function forget(visit) {
  const v = visits.get(visit);
  if (!v) return;
  clearTimeout(v.timer);
  if (v.decoder && v.decoder.state !== 'closed') v.decoder.close();
  visits.delete(visit);
  stop.disabled = visits.size === 0;
}

/** Passes on all that comes on a stream. */
async function read(visit, id, readable) {
  const reader = readable.getReader();
  visits.get(visit)?.readers.set(id, reader);
  try {
    for (;;) {
      const { value, done } = await reader.read();
      tell(visit, 'bw_arrive', id, value ?? new Uint8Array(), done ? 1 : 0);
      if (done) break;
    }
  } catch (e) {
    // Without a code it was the session that ended, and `connect` tells of that.
    if (e?.streamErrorCode != null) tell(visit, 'bw_reset', id, e.streamErrorCode);
  } finally {
    visits.get(visit)?.readers.delete(id);
  }
}

/** Takes the streams that the server opens. */
async function accept(visit, streams, bothWays) {
  const reader = streams.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done || !visits.has(visit)) return;
    const id = tell(visit, 'bw_incoming', bothWays ? 1 : 0);
    if (bothWays) lend(visit, id, Promise.resolve(value.writable));
    read(visit, id, bothWays ? value.readable : value);
  }
}

async function datagrams(visit, readable) {
  const reader = readable.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    tell(visit, 'bw_datagram', value);
  }
}

/** Keeps the writing end of a stream. What is sent on it goes in order. */
function lend(visit, id, writable) {
  const writer = writable.then((w) => w.getWriter());
  const stream = { writer, sent: writer };
  visits.get(visit)?.writers.set(id, stream);
  writer
    .then((w) => w.closed)
    .catch((e) => {
      if (e?.streamErrorCode != null) tell(visit, 'bw_stopped', id);
    });
}

function send(visit, id, bytes, last) {
  const stream = visits.get(visit)?.writers.get(id);
  if (!stream) return;
  stream.sent = stream.sent
    .then(async () => {
      const w = await stream.writer;
      if (bytes.length > 0) await w.write(bytes);
      if (last) await w.close();
    })
    .catch(() => {}); // `lend` and `connect` tell of it.
}

async function connect(visit, url, protocol) {
  const v = visits.get(visit);
  if (!v) return;
  try {
    const t = new WebTransport(url, { protocols: [protocol] });
    v.transport = t;
    t.ready.catch(() => {}); // `closed` tells the same.
    const ended = t.closed;
    const ready = t.ready.then(() => {
      for (const taking of [
        accept(visit, t.incomingUnidirectionalStreams, false),
        accept(visit, t.incomingBidirectionalStreams, true),
        datagrams(visit, t.datagrams.readable),
      ]) taking.catch(() => {}); // They end with the session.
      tell(visit, 'bw_ready', t.protocol ?? '');
    });
    ready.catch(() => {});
    const { closeCode, reason } = await ended;
    tell(visit, 'bw_closed', closeCode ?? 0, reason ?? '');
  } catch (e) {
    tell(visit, 'bw_failed', e?.message ?? String(e));
  }
}

/** The formats that start with the brightness of each pixel, one byte each. */
const PLANAR = /^(I420|I422|I444|NV12)A?$/;

/** Gives the player a decoded picture. */
async function show(visit, epoch, frame) {
  try {
    if (!visits.has(visit)) return;
    const { width, height } = frame.visibleRect;
    let pixels, stride, step;
    if (PLANAR.test(frame.format)) {
      const all = new Uint8Array(frame.allocationSize());
      const [plane] = await frame.copyTo(all);
      pixels = all.subarray(plane.offset, plane.offset + plane.stride * height);
      [stride, step] = [plane.stride, 1];
    } else {
      const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
      context.drawImage(frame, 0, 0, width, height);
      pixels = new Uint8Array(context.getImageData(0, 0, width, height).data.buffer);
      [stride, step] = [width * 4, 4];
    }
    const aspect = frame.displayWidth / frame.displayHeight;
    tell(visit, 'bw_picture', epoch, Math.round(frame.timestamp / 1000), width, height, stride, step, aspect, frame.colorSpace.fullRange ? 1 : 0, pixels);
  } finally {
    frame.close();
  }
}

function newDecoder(visit, epoch) {
  const broke = (e) => tell(visit, 'bw_broke', epoch, e?.message ?? String(e));
  let shown = Promise.resolve();
  const decoder = new VideoDecoder({
    // One after the other, as copying takes a while and must not change their order.
    output: (frame) => { shown = shown.then(() => show(visit, epoch, frame)).catch(broke); },
    error: broke,
  });
  return Object.assign(decoder, { epoch, broke });
}

/** How many characters the picture has room for. */
function room() {
  const ruler = document.createElement('span');
  ruler.textContent = '#'.repeat(100);
  picture.append(ruler);
  const wide = ruler.getBoundingClientRect().width / 100;
  ruler.remove();
  const high = parseFloat(getComputedStyle(picture).lineHeight);
  return [Math.max(1, Math.floor(picture.clientWidth / wide)), Math.max(1, Math.floor((innerHeight * 0.85) / high))];
}

/** What the player calls. */
const page = {
  bw_now: () => performance.now(),
  bw_connect(visit, url, urlLen, protocol, protocolLen) {
    visits.set(visit, { transport: null, decoder: null, readers: new Map(), writers: new Map(), timer: 0 });
    stop.disabled = false;
    const to = [text(url, urlLen), text(protocol, protocolLen)];
    // Later, because this must not call back before it returns.
    queueMicrotask(() => connect(visit, ...to));
  },
  bw_open(visit, id, bothWays, at, n) {
    const t = visits.get(visit).transport;
    if (bothWays) {
      const stream = t.createBidirectionalStream();
      lend(visit, id, stream.then((s) => s.writable));
      stream.then((s) => read(visit, id, s.readable)).catch(() => {});
    } else {
      lend(visit, id, t.createUnidirectionalStream());
    }
    send(visit, id, copy(at, n), false);
  },
  bw_send: (visit, id, at, n, last) => send(visit, id, copy(at, n), last !== 0),
  bw_stop(visit, id) {
    visits.get(visit)?.readers.get(id)?.cancel().catch(() => {});
  },
  bw_close(visit, code, at, n) {
    const t = visits.get(visit)?.transport;
    forget(visit);
    try {
      t?.close({ closeCode: code >>> 0, reason: text(at, n) });
    } catch {} // It never opened.
  },
  bw_wake(visit, ms) {
    const v = visits.get(visit);
    if (!v) return;
    clearTimeout(v.timer);
    v.timer = setTimeout(() => tell(visit, 'bw_tick'), Math.ceil(ms));
  },
  bw_say: (at, n, bad) => say(text(at, n), bad !== 0),
  bw_track(at, n) {
    const item = document.createElement('li');
    item.textContent = text(at, n);
    tracks.append(item);
  },
  bw_decoder(visit, epoch, codec, codecLen, config, configLen) {
    const v = visits.get(visit);
    if (!v) return;
    const settings = { codec: text(codec, codecLen), optimizeForLatency: true };
    if (configLen > 0) settings.description = copy(config, configLen);
    try {
      if (v.decoder?.epoch !== epoch) {
        if (v.decoder && v.decoder.state !== 'closed') v.decoder.close();
        v.decoder = null;
        v.decoder = newDecoder(visit, epoch);
      }
      v.decoder.configure(settings);
    } catch (e) {
      queueMicrotask(() => tell(visit, 'bw_broke', epoch, e.message));
    }
  },
  bw_decode(visit, pts, key, at, n) {
    const d = visits.get(visit)?.decoder;
    if (!d || d.state !== 'configured') return; // It broke, and has said so.
    try {
      d.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp: pts * 1000, data: copy(at, n) }));
    } catch (e) {
      queueMicrotask(() => d.broke(e));
    }
  },
  bw_draw(at, n, belowAt, belowLen) {
    picture.textContent = text(at, n);
    below.textContent = text(belowAt, belowLen);
  },
};

// Not streamed, so that a server with the wrong MIME type for wasm will do.
const code = await (await fetch('bloodymoq.wasm')).arrayBuffer();
const wasm = (await WebAssembly.instantiate(code, { env: page })).instance.exports;
wasm.__wasm_call_ctors?.();

const given = new URLSearchParams(location.search);
for (const name of ['url', 'broadcast']) form.elements[name].value = given.get(name) ?? '';

form.addEventListener('submit', (event) => {
  event.preventDefault();
  const url = form.elements.url.value;
  const broadcast = form.elements.broadcast.value;
  history.replaceState(null, '', `?${new URLSearchParams({ url, broadcast })}`);
  for (const visit of visits.keys()) tell(visit, 'bw_quit');
  for (const part of [tracks, picture, below]) part.replaceChildren();
  call('bw_start', url, broadcast, ...room());
});

stop.addEventListener('click', () => {
  for (const visit of visits.keys()) tell(visit, 'bw_quit');
});

addEventListener('resize', () => {
  const size = room();
  for (const visit of visits.keys()) tell(visit, 'bw_resize', ...size);
});
