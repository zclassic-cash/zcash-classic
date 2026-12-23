// Where the hosted layer keeps its blocks: a private blob store. One file for the head, one file per block.
// The head is written only if it is still the one that was read. Two writers at the same instant cannot both win,
// and a head that could not be read is never taken for an empty layer: the first write refuses to replace a file.
import { Conflict } from "./layer.mjs";

// `get` and `put` are the two calls of the blob library, passed in so the rules can be tested without a network.
export function blobStore({ get, put, prefix = "layer/" }) {
  const kept = new Map(); // a sealed block never changes: once read, it stays in memory
  const tagOf = (etag) => String(etag || "").replace(/^W\//, ""); // a "weak" tag is refused by a conditional write
  const options = { access: "private", addRandomSuffix: false, contentType: "application/json" };
  async function read(path) {
    const r = await get(path, { access: "private", useCache: false });
    if (!r || r.statusCode !== 200) return null;
    return { value: JSON.parse(await new Response(r.stream).text()), tag: tagOf(r.blob && r.blob.etag) };
  }
  return {
    async readHead() {
      const r = await read(prefix + "head.json");
      return r ? { head: r.value, tag: r.tag } : { head: null, tag: "" };
    },
    async writeHead(next, tag) {
      try { await put(prefix + "head.json", JSON.stringify(next), { ...options, ...(tag ? { ifMatch: tag } : { allowOverwrite: false }) }); }
      catch (e) {
        if (e && (e.name === "BlobPreconditionFailedError" || /precondition|already exists/i.test(String(e.message)))) throw new Conflict();
        throw e;
      }
    },
    async putBlock(b) {
      await put(prefix + "blocks/" + b.height + ".json", JSON.stringify(b), { ...options, allowOverwrite: true });
      kept.set(b.height, b);
    },
    // Blocks from `from` on, in order, stopping at the first one that is not there.
    async getBlocks(from, limit) {
      const out = [];
      for (let start = from; start < from + limit; start += 20) {
        const heights = Array.from({ length: Math.min(20, from + limit - start) }, (_, i) => start + i);
        const part = await Promise.all(heights.map(async (h) => {
          if (kept.has(h)) return kept.get(h);
          const r = await read(prefix + "blocks/" + h + ".json");
          if (r) kept.set(h, r.value);
          return r ? r.value : null;
        }));
        for (const b of part) { if (!b) return out; out.push(b); }
      }
      return out;
    },
  };
}
