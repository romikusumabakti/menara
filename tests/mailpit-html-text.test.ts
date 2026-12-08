import { describe, expect, it } from "vitest";
import { htmlToText } from "@/lib/mailpit/html-text";

describe("htmlToText", () => {
  it("drops scripts, styles, comments and images", () => {
    expect(
      htmlToText(
        '<head><title>x</title></head><style>p{}</style><script>alert(1)</script><!-- note --><p>Hello</p><img src="cid:logo" alt="Logo">'
      )
    ).toBe("Hello");
  });

  it("keeps a link's address next to its label", () => {
    expect(
      htmlToText('<a href="https://acme.example/go?a=1&amp;b=2">Open</a>')
    ).toBe("Open (https://acme.example/go?a=1&b=2)");
    expect(
      htmlToText('<a href="https://acme.example">https://acme.example</a>')
    ).toBe("https://acme.example");
    expect(htmlToText('<a href="#top">Top</a>')).toBe("Top");
  });

  it("breaks lines at block ends and list items and decodes entities", () => {
    expect(
      htmlToText(
        "<div>One &amp; two</div><ul><li>a</li><li>b</li></ul><p>x&nbsp;&#65;&#x42;</p>"
      )
    ).toBe("One & two\n\n- a\n- b\nx AB");
  });

  it("collapses runs of blank lines and spaces", () => {
    expect(htmlToText("<p>  a   b </p><br><br><br><br><p>c</p>")).toBe(
      "a b\n\nc"
    );
  });
});
