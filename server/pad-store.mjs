// Where the launchpad keeps its records: one small document per coin, and one for the launchpad itself.
// A document is written only if it is still the one that was read, so two writers at the same instant cannot both win.
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { Conflict } from "./layer.mjs";

export function memoryDocs() {
  const docs = new Map();
  return {
    async read(name) { const d = docs.get(name); return d ? { value: structuredClone(d.value), tag: String(d.rev) } : null; },
    async write(name, value, tag = "") {
      const d = docs.get(name);
      if ((d ? String(d.rev) : "") !== tag) throw new Conflict();
      docs.set(name, { value: structuredClone(value), rev: (d ? d.rev : 0) + 1 });
    },
  };
}

export function diskDocs(dir) {
  const file = (name) => join(dir, name.replace(/[^a-z0-9/_-]/gi, "_") + ".json");
  const load = (name) => (existsSync(file(name)) ? JSON.parse(readFileSync(file(name), "utf8")) : null);
  return {
    async read(name) { const d = load(name); return d ? { value: d.value, tag: String(d.rev) } : null; },
    async write(name, value, tag = "") {
      const d = load(name);
      if ((d ? String(d.rev) : "") !== tag) throw new Conflict();
      mkdirSync(dirname(file(name)), { recursive: true });
      writeFileSync(file(name) + ".tmp", JSON.stringify({ rev: (d ? d.rev : 0) + 1, value }));
      renameSync(file(name) + ".tmp", file(name));
    },
  };
}

// `get` and `put` are the two calls of the blob library, passed in so the rules can be tested without a network.
export function blobDocs({ get, put, prefix = "pad/" }) {
  const tagOf = (etag) => String(etag || "").replace(/^W\//, ""); // a "weak" tag is refused by a conditional write
  const options = { access: "private", addRandomSuffix: false, contentType: "application/json" };
  return {
    async read(name) {
      const r = await get(prefix + name + ".json", { access: "private", useCache: false });
      if (!r || r.statusCode !== 200) return null;
      return { value: JSON.parse(await new Response(r.stream).text()), tag: tagOf(r.blob && r.blob.etag) };
    },
    async write(name, value, tag = "") {
      try { await put(prefix + name + ".json", JSON.stringify(value), { ...options, ...(tag ? { ifMatch: tag } : { allowOverwrite: false }) }); }
      catch (e) {
        if (e && (e.name === "BlobPreconditionFailedError" || /precondition|already exists/i.test(String(e.message)))) throw new Conflict();
        throw e;
      }
    },
  };
}
