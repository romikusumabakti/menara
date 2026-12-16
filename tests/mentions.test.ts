import { describe, expect, it } from "vitest";
import {
  mentionedUserIds,
  mentionedUsers,
  mentionLink,
  resolveMentions,
} from "@/lib/mentions";

const ana = { id: "1", name: "Ana" };
const ana2 = { id: "2", name: "Ana (ana2)" };
const budi = { id: "3", name: "Budi Santoso" };
const all = [ana, ana2, budi];
const ids = (text: string) => resolveMentions(text, all).map((u) => u.id);

describe("resolveMentions", () => {
  it("does not notify a shorter name inside a longer mention", () => {
    expect(ids("thanks @Ana (ana2) for this")).toEqual(["2"]);
  });
  it("still matches the shorter name on its own", () => {
    expect(ids("thanks @Ana for this")).toEqual(["1"]);
  });
  it("matches a name at the end of the text", () => {
    expect(ids("cc @Budi Santoso")).toEqual(["3"]);
  });
  it("matches a name followed by punctuation", () => {
    expect(ids("@Budi Santoso, can you check?")).toEqual(["3"]);
    expect(ids("ask @Ana.")).toEqual(["1"]);
  });
  it("needs a word boundary after the name", () => {
    expect(ids("@Anabel is not Ana")).toEqual([]);
    expect(ids("@Ana2")).toEqual([]);
  });
  it("resolves two different mentions", () => {
    expect(ids("@Ana and @Budi Santoso").sort()).toEqual(["1", "3"]);
    expect(ids("@Ana (ana2) and @Ana").sort()).toEqual(["1", "2"]);
  });
  it("returns each user once", () => {
    expect(ids("@Ana @Ana")).toEqual(["1"]);
  });
  it("ignores text without mentions", () => {
    expect(ids("Ana and Budi Santoso")).toEqual([]);
  });
});

describe("mentionedUserIds", () => {
  it("ignores a person link whose id is not a UUID", () => {
    expect(mentionedUserIds("[@A](/people/u1)")).toEqual([]);
  });
  it("returns unique ids in document order", () => {
    expect(
      mentionedUserIds(
        "hi [@A](/people/00000000-0000-4000-8000-000000000001) and [@B](/people/00000000-0000-4000-8000-000000000002) [@A](/people/00000000-0000-4000-8000-000000000001)"
      )
    ).toEqual([
      "00000000-0000-4000-8000-000000000001",
      "00000000-0000-4000-8000-000000000002",
    ]);
  });
  it("ignores plain @text and ordinary links", () => {
    expect(
      mentionedUserIds(
        "@Ana [docs](/people/00000000-0000-4000-8000-000000000001) [x](https://e.com)"
      )
    ).toEqual([]);
  });
  it("reads a label with escaped brackets", () => {
    expect(
      mentionedUserIds(
        mentionLink("00000000-0000-4000-8000-000000000009", "A [b] c")
      )
    ).toEqual(["00000000-0000-4000-8000-000000000009"]);
  });
});

describe("mentionedUsers", () => {
  const BUDI = "00000000-0000-4000-8000-000000000003";
  const GHOST = "00000000-0000-4000-8000-000000000009";
  const all = [ana, ana2, { ...budi, id: BUDI }];
  it("unions link ids with legacy name matches, only for known candidates", () => {
    const text = `[@Old Name](/people/${BUDI}) @Ana and [@Ghost](/people/${GHOST})`;
    expect(mentionedUsers(text, all).map((u) => u.id)).toEqual(["1", BUDI]);
  });
  it("does not match a stale link label by name", () => {
    expect(
      mentionedUsers(`[@Ana](/people/${BUDI})`, all).map((u) => u.id)
    ).toEqual([BUDI]);
  });
});
