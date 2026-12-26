import { expect, test } from "bun:test";
import { mentionedFiles, reportedDownloads } from "./serve.ts";

test("downloads count only from the CLI's own ### Events section, in its output dir", () => {
  const cli = '### Result\nok\n### Events\n- Downloading file a.csv ...\n- Downloaded file a.csv to ".playwright-cli/download-a.csv"\n';
  expect(reportedDownloads(cli)).toEqual([{ name: "a.csv", rel: ".playwright-cli/download-a.csv" }]);
  // Page text elsewhere (console, snapshot, eval result) that looks like the line is ignored.
  expect(reportedDownloads('### Result\n- Downloaded file x to ".playwright-cli/x"\n')).toEqual([]);
  expect(reportedDownloads('- Downloaded file x to ".playwright-cli/x"\n')).toEqual([]);
  // In ### Events, but not in the CLI's output dir.
  expect(reportedDownloads('### Events\n- Downloaded file x to "profiles/qa/secret.txt"\n')).toEqual([]);
  // A later section ends the Events block.
  expect(reportedDownloads('### Events\n- New console entries: c.log\n### Snapshot\n- Downloaded file x to ".playwright-cli/x"\n')).toEqual([]);
});

test("the files an output names, wherever they stand in the text, each once", () => {
  expect(mentionedFiles("### Result\n- [Screenshot](./a.png) and .playwright-cli/page-1.yml, b.PDF b.PDF\n")).toEqual(["./a.png", ".playwright-cli/page-1.yml", "b.PDF"]);
  expect(mentionedFiles(`"x/y.json" 'c.jpeg' C:\\out\\d.jpg (e.yaml)`)).toEqual(["x/y.json", "c.jpeg", "d.jpg", "e.yaml"]);
  // The longest name in a word, and only where the ending ends too.
  expect(mentionedFiles("a.png/b.json-old")).toEqual(["a.png/b.json"]);
  expect(mentionedFiles("a.png.map a.pngx a.json5 .png /.png png no files here")).toEqual(["a.png", "/.png"]);
  expect(mentionedFiles("日本.png 日本/a.png")).toEqual(["/a.png"]);
});

test("a long unbroken word in an output doesn't hold the daemon", () => {
  // Tried from each of its characters, it takes far longer than this test may run.
  const word = "0a1b-c_d".repeat(32 * 1024);
  expect(mentionedFiles(`### Result\n"${word}"\n`)).toEqual([]);
  expect(mentionedFiles(`"${word}/a.png" b.png`)).toEqual([`${word}/a.png`, "b.png"]);
});
