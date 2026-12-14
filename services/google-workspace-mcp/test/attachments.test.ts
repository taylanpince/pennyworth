import { describe, expect, it } from "vitest";
import type { GoogleClient } from "../src/google.js";
import { attachments, Workspace } from "../src/workspace.js";

const b64url = (s: string | Buffer) => Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

const payload = {
  partId: "",
  mimeType: "multipart/mixed",
  parts: [
    { partId: "0", mimeType: "text/plain", filename: "", body: { data: b64url("see attached"), size: 12 } },
    { partId: "1", mimeType: "application/pdf", filename: "invoice.pdf", body: { attachmentId: "ATT-changes-every-read", size: 9 } },
    { partId: "2", mimeType: "multipart/related", parts: [{ partId: "2.1", mimeType: "text/csv", filename: "rows.csv", body: { data: b64url("a,b\n1,2\n"), size: 8 } }] },
  ],
};

function fakeClient(calls: string[], big = false) {
  return {
    get: async (url: string) => {
      calls.push(url.replace("https://gmail.googleapis.com/gmail/v1/users/me/messages/", ""));
      if (url.endsWith("/m1")) return { id: "m1", threadId: "t1", payload: big ? { ...payload, parts: [{ ...payload.parts[1], body: { attachmentId: "x", size: 11 * 1024 * 1024 } }] } : payload };
      if (url.includes("/attachments/")) return { data: b64url("%PDF-1.4\n") };
      throw new Error("Google API 404: not found");
    },
  } as unknown as GoogleClient;
}

describe("Gmail attachments", () => {
  it("lists every named part with its stable part id", () => {
    expect(attachments(payload)).toEqual([
      { part: "1", name: "invoice.pdf", type: "application/pdf", size: 9 },
      { part: "2.1", name: "rows.csv", type: "text/csv", size: 8 },
    ]);
  });

  it("downloads by part: the attachmentId is read from the message, name and type from Gmail", async () => {
    const calls: string[] = [];
    const ws = new Workspace(fakeClient(calls));
    const f = await ws.gmailAttachment("m1", "1");
    expect(f).toMatchObject({ message_id: "m1", part: "1", name: "invoice.pdf", type: "application/pdf" });
    expect(f.data.toString()).toBe("%PDF-1.4\n");
    expect(calls).toEqual(["m1", "m1/attachments/ATT-changes-every-read"]);
  });

  it("takes small inline parts from the message itself", async () => {
    const calls: string[] = [];
    const f = await new Workspace(fakeClient(calls)).gmailAttachment("m1", "2.1");
    expect(f.data.toString()).toBe("a,b\n1,2\n");
    expect(calls).toEqual(["m1"]);
  });

  it("refuses a part that isn't an attachment, and files over 10 MB before downloading", async () => {
    const calls: string[] = [];
    await expect(new Workspace(fakeClient(calls)).gmailAttachment("m1", "0")).rejects.toThrow(/no attachment with part 0/);
    await expect(new Workspace(fakeClient(calls, true)).gmailAttachment("m1", "1")).rejects.toThrow(/larger than 10 MB/);
    expect(calls.filter((c) => c.includes("attachments"))).toEqual([]);
  });
});
