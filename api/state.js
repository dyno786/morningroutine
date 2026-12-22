/* Shared progress store for the morning drill.
   Everyone who opens the site reads and writes the same record.

   GET  /api/state            -> { ok, state, updated }
   POST /api/state            -> { ok, updated }
        body { state, updated, force }

   "state" is the JSON string the page builds in stateBlob().
   Storage is the project's own Vercel Blob store; the token arrives
   as an environment variable, so nothing secret lives in the page. */

const BLOB_API = "https://blob.vercel-storage.com";
const BLOB_PATH = "progress/state.json";
const API_VERSION = "7";

function reply(res, code, obj) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.end(JSON.stringify(obj));
}

function token() {
  const t = process.env.BLOB_READ_WRITE_TOKEN;
  if (!t) throw new Error("BLOB_READ_WRITE_TOKEN is not set on this project");
  return t;
}

/* ---- blob helpers, plain REST so there is nothing to install ---- */

async function locate() {
  const r = await fetch(
    BLOB_API + "/?prefix=" + encodeURIComponent(BLOB_PATH) + "&limit=1",
    { headers: { authorization: "Bearer " + token(), "x-api-version": API_VERSION },
      cache: "no-store" }
  );
  if (!r.ok) throw new Error("list " + r.status + " " + (await r.text()).slice(0, 300));
  const j = await r.json();
  return (j && j.blobs && j.blobs[0]) || null;
}

async function readStored() {
  const found = await locate();
  if (!found) return { state: null, updated: 0 };
  const url = found.downloadUrl || found.url;
  const bust = url + (url.indexOf("?") < 0 ? "?" : "&") + "cb=" + Date.now();
  const r = await fetch(bust, { cache: "no-store" });
  if (!r.ok) return { state: null, updated: 0 };
  try {
    const j = JSON.parse(await r.text());
    return { state: j.state == null ? null : String(j.state), updated: Number(j.updated) || 0 };
  } catch (e) {
    return { state: null, updated: 0 };
  }
}

async function writeStored(state, updated) {
  const r = await fetch(BLOB_API + "/" + BLOB_PATH, {
    method: "PUT",
    headers: {
      authorization: "Bearer " + token(),
      "x-api-version": API_VERSION,
      "x-content-type": "application/json",
      "x-add-random-suffix": "0",
      "x-allow-overwrite": "1",
      "x-cache-control-max-age": "60"
    },
    body: JSON.stringify({ state: state, updated: updated })
  });
  if (!r.ok) throw new Error("put " + r.status + " " + (await r.text()).slice(0, 300));
  return true;
}

/* ---- how much work a record represents, so a blank device cannot
       wipe a full one just by having a later clock ---- */
function weigh(stateString) {
  if (!stateString) return 0;
  try {
    const s = JSON.parse(stateString);
    const days = (b) => (b ? Object.keys(b).length : 0);
    return (s.sessions ? s.sessions.length : 0) +
           days(s.best && s.best.english) +
           days(s.best && s.best.maths) +
           ((s.reward && s.reward.payouts) ? s.reward.payouts.length : 0);
  } catch (e) {
    return 0;
  }
}

async function bodyOf(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body) {
    try { return JSON.parse(req.body); } catch (e) { return {}; }
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch (e) { return {}; }
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") return reply(res, 204, {});

  try {
    if (req.method === "GET") {
      const cur = await readStored();
      return reply(res, 200, { ok: true, state: cur.state, updated: cur.updated });
    }

    if (req.method === "POST") {
      const body = await bodyOf(req);
      const incoming = body.state == null ? null : String(body.state);
      const stamp = Number(body.updated) || Date.now();
      const force = body.force === true || body.force === "true";

      if (!incoming) return reply(res, 400, { ok: false, error: "no state supplied" });
      if (incoming.length > 2000000) return reply(res, 413, { ok: false, error: "state too large" });

      if (!force) {
        const cur = await readStored();
        const had = weigh(cur.state), now = weigh(incoming);
        if (had > 0 && now === 0) {
          return reply(res, 409, {
            ok: false, stale: true, updated: cur.updated,
            error: "refused: this device has no progress yet and the store does"
          });
        }
        if (cur.updated > stamp) {
          return reply(res, 409, {
            ok: false, stale: true, updated: cur.updated,
            error: "refused: the store holds a newer record"
          });
        }
      }

      await writeStored(incoming, stamp);
      return reply(res, 200, { ok: true, updated: stamp });
    }

    return reply(res, 405, { ok: false, error: "use GET or POST" });
  } catch (err) {
    return reply(res, 500, { ok: false, error: String(err && err.message ? err.message : err) });
  }
};
