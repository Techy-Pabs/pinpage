import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..");
const THIS_FILE = join(__dirname, "safety.test.ts");

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : /\.(tsx?|jsx?)$/.test(name) ? [path] : [];
  });
}

// Answers come from a model and from documents: they are only ever text.
// Any of these would let them become HTML.
const HTML_SINKS = /dangerouslySetInnerHTML|\.innerHTML\s*=|\.outerHTML\s*=|insertAdjacentHTML|document\.write\(/;

describe("answers are shown as text", () => {
  it("no file in src/ writes HTML from a string", () => {
    const offenders = files(SRC)
      .filter((path) => path !== THIS_FILE)
      .flatMap((path) =>
        readFileSync(path, "utf8")
          .split("\n")
          .flatMap((line, index) => (HTML_SINKS.test(line) ? [`${relative(SRC, path)}:${index + 1}`] : [])),
      );

    expect(offenders, "render answers as React text nodes, never as HTML").toEqual([]);
  });

  it("the check catches dangerouslySetInnerHTML", () => {
    expect(HTML_SINKS.test('<p dangerouslySetInnerHTML={{ __html: answer }} />')).toBe(true);
  });
});
