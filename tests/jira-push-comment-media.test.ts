import { describe, expect, it, vi } from "vitest";

// How a comment's files are written for Jira (lib/jira/push.ts
// attachmentPushOptions, lib/jira/adf.ts): `link` mode links each file to
// its documented content URL, `inline` mode shows an image as a media node
// with the media id read from the content redirect (stubbed here), a file
// Jira has no id for yet goes as the `[attachment: name]` marker, and Data
// Center gets its wiki markup. The push flow itself (upload once, push
// state, retry) is in comment-attachments-scratch.test.ts.

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/db", () => ({ db: {}, pgClient: vi.fn() }));

const { attachmentPushOptions, COMMENT_MEDIA_PUSH_MODE } = await import(
  "@/lib/jira/push"
);
const { markdownToRichText } = await import("@/lib/jira/adf");

const IMAGE_ID = "0197f3a0-1b2c-7def-8000-00000000a001";
const LOG_ID = "0197f3a0-1b2c-7def-8000-00000000a002";
const NEW_ID = "0197f3a0-1b2c-7def-8000-00000000a003";
const MEDIA = "3f1c2b4a-1d2e-4f3a-9b8c-7d6e5f4a3b2c";

const files = [
  {
    id: IMAGE_ID,
    storageKey: "issues/k1",
    filename: "checkout.png",
    mime: "image/png",
    sizeBytes: 10,
    jiraAttachmentId: "10042",
  },
  {
    id: LOG_ID,
    storageKey: "issues/k2",
    filename: "trace.log",
    mime: "text/plain",
    sizeBytes: 10,
    jiraAttachmentId: "10043",
  },
];

const body = [
  "The total is wrong:",
  "",
  `![checkout.png](/api/issues/attachments/${IMAGE_ID})`,
  "",
  `See [📎 trace.log](/api/issues/attachments/${LOG_ID}) and [📎 new.txt](/api/issues/attachments/${NEW_ID}).`,
].join("\n");

function stubClient(flavor: "cloud" | "datacenter" = "cloud") {
  const mediaCalls: string[] = [];
  return {
    mediaCalls,
    client: {
      baseUrl: "https://acme.example.com",
      flavor,
      getMediaId: async (id: string) => {
        mediaCalls.push(id);
        return id === "10042" ? MEDIA : null;
      },
    } as never,
  };
}

const text = (value: unknown) => JSON.stringify(value);

describe("comment files pushed to Jira", () => {
  it("stays on links until the spike proves media nodes", () => {
    expect(COMMENT_MEDIA_PUSH_MODE).toBe("link");
  });

  it("link mode: each file links to /rest/api/3/attachment/content/<id>, no media lookups", async () => {
    const { client, mediaCalls } = stubClient();
    const options = await attachmentPushOptions(client, files, body, "link");
    const adf = text(markdownToRichText(body, "cloud", options));
    expect(adf).toContain(
      '"href":"https://acme.example.com/rest/api/3/attachment/content/10042"'
    );
    expect(adf).toContain(
      '"href":"https://acme.example.com/rest/api/3/attachment/content/10043"'
    );
    expect(adf).toContain('"text":"trace.log"');
    expect(adf).not.toContain('"type":"media"');
    // A Menara route means nothing in Jira; a file Jira lacks is named only.
    expect(adf).not.toContain("/api/issues/attachments/");
    expect(adf).toContain("[attachment: new.txt]");
    expect(mediaCalls).toEqual([]);
  });

  it("inline mode: an image on its own line is a media node with the redirect's media id", async () => {
    const { client, mediaCalls } = stubClient();
    const options = await attachmentPushOptions(client, files, body, "inline");
    const adf = markdownToRichText(body, "cloud", options) as {
      content: { type: string; content?: unknown[] }[];
    };
    const media = adf.content.find((n) => n.type === "mediaSingle");
    expect(media?.content).toEqual([
      { type: "media", attrs: { type: "file", id: MEDIA, collection: "" } },
    ]);
    // Other files stay links; only images are looked up.
    expect(text(adf)).toContain("/rest/api/3/attachment/content/10043");
    expect(mediaCalls).toEqual(["10042"]);
  });

  it("inline mode falls back to a link when the media id cannot be read", async () => {
    const { client } = stubClient();
    const options = await attachmentPushOptions(
      client,
      [{ ...files[0], jiraAttachmentId: "10099" } as (typeof files)[number]],
      body,
      "inline"
    );
    const adf = text(markdownToRichText(body, "cloud", options));
    expect(adf).not.toContain('"type":"media"');
    expect(adf).toContain("/rest/api/3/attachment/content/10099");
  });

  it("links a Jira-written comment's proxied image back to its attachment", async () => {
    const { client } = stubClient();
    const jiraBody =
      "![screenshot.png](/api/issues/jira-attachments/910001/content?issue=i1&inline=1)";
    const options = await attachmentPushOptions(client, [], jiraBody, "link");
    expect(text(markdownToRichText(jiraBody, "cloud", options))).toContain(
      "https://acme.example.com/rest/api/3/attachment/content/910001"
    );
  });

  it("Data Center: wiki markup by file name, `!name!` for an image and `[^name]` for a file", async () => {
    const { client } = stubClient("datacenter");
    const options = await attachmentPushOptions(client, files, body, "inline");
    const wiki = markdownToRichText(body, "datacenter", options) as string;
    expect(wiki).toContain("!checkout.png!");
    expect(wiki).toContain("See [^trace.log] and [attachment: new.txt].");
    expect(wiki).not.toContain("/api/issues/attachments/");
  });

  it("an issue description without the options keeps the old marker", () => {
    const adf = text(
      markdownToRichText(
        `![checkout.png](/api/issues/attachments/${IMAGE_ID})`,
        "cloud"
      )
    );
    expect(adf).toContain("[attachment: checkout.png]");
  });
});
