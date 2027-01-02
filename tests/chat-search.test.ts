import { describe, expect, it } from "vitest";
import { excerptOf } from "@/lib/chat/search";
import { markWords, searchWords } from "@/lib/chat/search-words";

// What a search asks for, and the part of a message it shows.

const words = (query: string) => {
  const found = searchWords(query);
  if (typeof found === "string") throw new Error(found);
  return found;
};
const long = (query: string) => words(query).flatMap((w) => w.long ?? []);
const text = (query: string) => words(query).map((w) => w.text);

describe("the words of a search", () => {
  it("are what is between spaces of any kind", () => {
    expect(text("  deploy\u3000ACME-12\n\tx-y\u0000ab ")).toEqual([
      "deploy",
      "ACME-12",
      "x-y",
      "ab",
    ]);
  });

  it.each(["abc", "日本語", "كتب", "çéà", "123", "٣٤٥", "x-ray", "กิน", "𝐚𝐛𝐜"])(
    "are long with three letters or digits in a row: %s",
    (word) => {
      expect(words(word)).toEqual([{ text: word, long: true }]);
    }
  );

  it.each([
    "QA",
    "x-y",
    "c++",
    "v1.2",
    "ab_cd",
    "部署",
    "👍👍👍",
    "²²²",
    "%%%",
    "ab-cd-12",
  ])("are short without: %s", (word) => {
    expect(words(word)).toEqual([{ text: word, long: false }]);
  });

  it("narrow a longer one down, however short", () => {
    expect(long("plan a 部 👍")).toEqual([true, false, false, false]);
  });

  it.each(["", "  ", "a", "%", "a b", "👍", "👩‍👩‍👧", "e\u0301", "\u0000"])(
    "are too short: %j",
    (query) => {
      expect(searchWords(query)).toBe("tooShort");
    }
  );

  it.each(["ab", "木", "a 木", "a bc", "👍👍", "--"])(
    "are enough with two characters or a Chinese one: %s",
    (query) => {
      expect(words(query).length).toBeGreaterThan(0);
    }
  );

  it("are at most ten, in 200 characters", () => {
    expect(words("ab ".repeat(10))).toHaveLength(10);
    expect(searchWords("ab ".repeat(11))).toBe("tooLong");
    expect(searchWords("ab ".repeat(50))).toBe("tooLong");
    expect(words(` ${"a".repeat(200)} `)).toHaveLength(1);
    expect(searchWords("a".repeat(201))).toBe("tooLong");
    expect(searchWords("a".repeat(2_000))).toBe("tooLong");
  });

  it.each([
    ["letters with marks", "e\u0323\u0301"],
    ["emoji", "👍🏽"],
    ["emoji of many parts", "👩‍👩‍👧‍👦"],
  ])("are counted as people see them: %s", (_, character) => {
    expect(words(character.repeat(200))).toHaveLength(1);
    expect(searchWords(character.repeat(201))).toBe("tooLong");
  });

  it("are too long with marks without end", () => {
    expect(searchWords(`ab${"\u0301".repeat(9_000)}`)).toBe("tooLong");
  });

  it("have their accents composed", () => {
    expect(text("cafe\u0301")).toEqual(["caf\u00E9"]);
  });
});

describe("the excerpt", () => {
  const excerpt = (body: string, query: string) =>
    excerptOf(body, words(query));
  const letters = (value: string) => [...new Intl.Segmenter().segment(value)];

  it("is a short message as people read it", () => {
    const id = "01900000-0000-7000-8000-0000000000a1";
    expect(
      excerpt(
        `**Hi** [@Ana \\[QA\\]](/people/${id}),\n\n- see [the log](https://example.com/abc)\n- \`x_y\` &amp; <b>z</b>`,
        "log"
      )
    ).toBe("Hi @Ana [QA], see the log x_y & z");
  });

  it("is a part of fixed length around the first word", () => {
    const filler = "lorem ipsum ".repeat(100);
    const found = excerpt(`${filler}the Needle here ${filler}`, "nEEdle lorem");
    expect(found).toMatch(/^…\S.* the Needle here .*\S…$/);
    expect(letters(found).length).toBeLessThanOrEqual(201);
    expect(found.indexOf("Needle")).toBeLessThan(70);
    // Starts with a whole word.
    expect(found).toMatch(/^…(lorem|ipsum) /);
  });

  it("goes by the next word when the first is not in the readable text", () => {
    const filler = "lorem ipsum ".repeat(100);
    const body = `${filler} [here](https://example.com/hidden) ${filler} needle`;
    expect(excerpt(body, "hidden needle")).toContain("needle");
  });

  it.each([
    ["an address", `[here](https://example.com/hidden) ${"word ".repeat(100)}`],
    ["markup", `here <i title="hidden">x</i> ${"word ".repeat(100)}`],
  ])("is the beginning for a word only in %s", (_, body) => {
    const found = excerpt(body, "hidden");
    expect(found).toMatch(/^here .*…$/);
    expect(found).not.toContain("hidden");
  });

  it("is empty without a text", () => {
    expect(excerpt("", "report")).toBe("");
  });

  it.each([
    ["istanbul", "\u0130stanbul"],
    ["\u0130STANBUL", "istanbul"],
    ["\u03BF\u03B4\u03BF\u03C3", "\u039F\u0394\u039F\u03A3"],
    ["caf\u00E9", "Cafe\u0301"],
    ["CAFE\u0301", "caf\u00E9"],
  ])("finds the place as the database does: %s", (query, word) => {
    const filler = "aabb \u0130 ".repeat(100);
    const found = excerpt(`${filler}${word} ${filler}`, query);
    expect(found).toContain(` ${word.normalize("NFC")} `);
  });

  it("takes special characters as they are", () => {
    const filler = "aabb ".repeat(100);
    for (const word of ["c++", "50%", "a\\b", "(x", "$&", "[a-z]", "x_y"]) {
      const body = `\`\`\`\n${filler}${word} ${filler}\n\`\`\``;
      expect(excerpt(body, word)).toContain(` ${word} `);
    }
  });

  it.each([
    ["an emoji of many parts", "👩‍👩‍👧‍👦"],
    ["a surrogate pair", "𝐚"],
    ["a letter with marks", "e\u0301\u0323"],
  ])("never cuts %s in half", (_, letter) => {
    for (let shift = 0; shift < 12; shift++) {
      const body = `${"x".repeat(shift)}${letter.repeat(300)}needle${letter.repeat(300)}`;
      const found = excerpt(body, "needle");
      expect(found).toContain("needle");
      expect(found.isWellFormed()).toBe(true);
      const whole = new Set(["…", "x", letter.normalize("NFC"), ..."needle"]);
      expect(letters(found).filter((l) => !whole.has(l.segment))).toEqual([]);
    }
  });

  it("is short beside a letter that is none", () => {
    const body = `${`a${"\u0301".repeat(9_000)}`}needle`;
    expect(excerpt(body, "needle").length).toBeLessThan(1_000);
  });

  it.each([
    ["quotes", ">".repeat(19_000)],
    ["lists", "- ".repeat(9_500)],
    ["numbers", "1. ".repeat(6_300)],
  ])("is quick and plain for %s nested beyond reason", (_, nest) => {
    const body = `${nest} a needle`;
    const started = performance.now();
    for (let i = 0; i < 30; i++) {
      expect(excerpt(body, "needle")).toMatch(/^….* a needle$/);
    }
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("the words in a text", () => {
  /** The text with its marked parts in brackets. */
  const marked = (value: string, query: string) =>
    markWords(value, words(query))
      .map(({ text, isMatch }) => (isMatch ? `[${text}]` : text))
      .join("");

  it("are marked everywhere, in any case", () => {
    expect(marked("Deploynya: deploy, reDEPLOYed.", "dEPLOY")).toBe(
      "[Deploy]nya: [deploy], re[DEPLOY]ed."
    );
  });

  it.each([
    ["istanbul", "in \u0130stanbul.", "in [\u0130stanbul]."],
    [
      "\u03BF\u03B4\u03BF\u03C3",
      "\u0130 \u039F\u0394\u039F\u03A3",
      "\u0130 [\u039F\u0394\u039F\u03A3]",
    ],
    ["caf\u00E9", "a Cafe\u0301!", "a [Caf\u00E9]!"],
    ["cafe\u0301", "a CAF\u00C9!", "a [CAF\u00C9]!"],
    ["部署", "已部署完成", "已[部署]完成"],
    ["c++ (x", "C++ (x) $&", "[C++] [(x]) $&"],
  ])("are found as the server finds them: %s", (query, value, expected) => {
    expect(marked(value, query)).toBe(expected);
  });

  it("are one where they overlap or touch", () => {
    expect(marked("abcdef abc", "abcd cde ef")).toBe("[abcdef] abc");
  });

  it("mark nothing when they are not there", () => {
    expect(markWords("see the log", words("hidden"))).toEqual([
      { text: "see the log", isMatch: false },
    ]);
    expect(markWords("", words("hidden"))).toEqual([]);
  });
});
