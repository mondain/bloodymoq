// Lends the browser's WebTransport and page to the player, which is Blood: see src/web.blood.
// Nothing is decided here.

const form = document.getElementById('form');
const status = document.getElementById('status');
const tracks = document.getElementById('tracks');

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
  clearTimeout(visits.get(visit)?.timer);
  visits.delete(visit);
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

/** What the player calls. */
const page = {
  bw_now: () => performance.now(),
  bw_connect(visit, url, urlLen, protocol, protocolLen) {
    visits.set(visit, { transport: null, readers: new Map(), writers: new Map(), timer: 0 });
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
  for (const [visit, v] of visits) {
    forget(visit);
    try {
      v.transport?.close();
    } catch {} // It never opened.
  }
  tracks.replaceChildren();
  call('bw_start', url, broadcast);
});
