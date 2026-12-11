import { chmodSync, mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EmbeddedStore, MIN_PAYLOAD, MissingEmbeddedError, restoreEmbedded, stripResult } from "../src/embedded.js";

const tmp = () => mkdtempSync(join(tmpdir(), "primer-embedded-"));
const b64 = (n: number, seed = "PHN2Zy") => (seed + "A+b/".repeat(n)).slice(0, n);
// What primer_get_version_content returns: the version as JSON in one text item.
const version = (html: string) => ({ content: [{ type: "text", text: JSON.stringify({ documentId: "d1", versionNumber: 2, content: html }) }] });

describe("embedded files", () => {
  it("replaces large payloads with placeholders and says so; small ones stay", () => {
    const big = b64(300_000);
    const small = b64(200, "iVBOR");
    const html = `<img src="data:image/svg+xml;base64,${big}"><img src="data:image/png;base64,${small}"><p>text</p>`;
    const out = stripResult(version(html), new EmbeddedStore(tmp()));
    const text = (out.content[0] as { text: string }).text;
    expect(text.length).toBeLessThan(2_000);
    expect(text).toMatch(/data:image\/svg\+xml;base64,pennyworth-embedded-[0-9a-f]{24}/);
    expect(text).toContain(small);
    expect(text).toContain("<p>text</p>");
    expect(out.content).toHaveLength(2);
    expect((out.content[1] as { text: string }).text).toMatch(/^1 embedded file \(293 KB of base64\)/);
  });

  it("leaves a result without large payloads exactly as it was", () => {
    const res = version(`<img src="data:image/png;base64,${b64(MIN_PAYLOAD - 1)}">`);
    expect(stripResult(res, new EmbeddedStore(tmp()))).toEqual(res);
  });

  it("also strips structured content", () => {
    const big = b64(5_000);
    const res = { content: [{ type: "text", text: "see structured" }], structuredContent: { content: `url(data:font/woff2;base64,${big})` } };
    const out = stripResult(res, new EmbeddedStore(tmp()));
    expect(JSON.stringify(out)).not.toContain(big);
  });

  it("publishing puts the originals back, after a restart too", () => {
    const dir = tmp();
    const big = b64(50_000);
    const html = `<img src="data:image/svg+xml;base64,${big}"><h1>Old</h1>`;
    const read = JSON.parse((stripResult(version(html), new EmbeddedStore(dir)).content[0] as { text: string }).text).content as string;
    const edited = read.replace("Old", "New");
    const args = { documentId: "d1", content: edited, format: "html" };
    expect(restoreEmbedded(args, new EmbeddedStore(dir))).toEqual({ documentId: "d1", content: `<img src="data:image/svg+xml;base64,${big}"><h1>New</h1>`, format: "html" });
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(statSync(join(dir, files[0]!)).mode & 0o777).toBe(0o600);
  });

  it("refuses a publish whose placeholder is unknown, rather than publish a broken image", () => {
    const args = { content: `<img src="data:image/png;base64,pennyworth-embedded-${"a".repeat(24)}">` };
    expect(() => restoreEmbedded(args, new EmbeddedStore(tmp()))).toThrow(MissingEmbeddedError);
  });

  it("a publish without placeholders goes through unchanged", () => {
    const args = { title: "T", content: `<img src="data:image/png;base64,${b64(5_000)}">` };
    expect(restoreEmbedded(args, new EmbeddedStore(tmp()))).toEqual(args);
  });

  it("an unwritable folder keeps reads working, in memory", () => {
    const parent = tmp();
    chmodSync(parent, 0o500);
    const store = new EmbeddedStore(join(parent, "embedded"));
    expect(store.problem).toBeTruthy();
    const big = b64(5_000);
    const text = (stripResult(version(`data:image/png;base64,${big}`), store).content[0] as { text: string }).text;
    const content = JSON.parse(text).content as string;
    expect(restoreEmbedded({ content }, store)).toEqual({ content: `data:image/png;base64,${big}` });
  });
});
