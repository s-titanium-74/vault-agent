import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function scaleFixture(chunks: number) {
  if (!Number.isSafeInteger(chunks) || chunks < 3)
    throw new Error("Choose an integer target of at least three chunks.");
  const notes = Math.max(3, Math.ceil(chunks / 100));
  return Array.from({ length: notes }, (_, note) => {
    const sectionCount =
      Math.floor(chunks / notes) + Number(note < chunks % notes);
    return {
      path: `Notes/Group-${String(Math.floor(note / 20)).padStart(3, "0")}/Orchard-${String(note).padStart(4, "0")}.md`,
      text: Array.from(
        { length: sectionCount },
        (_, section) =>
          `# Orchard ${note} plot ${section}\n\nSynthetic apple tree ${note} in plot ${section}.\n`,
      ).join("\n"),
      sectionCount,
    };
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [, , destination, count] = process.argv;
  if (!destination)
    throw new Error("Provide a new fixture directory and chunk target.");
  const files = scaleFixture(Number(count));
  await mkdir(destination);
  for (const file of files) {
    const target = resolve(destination, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, file.text, { flag: "wx" });
  }
  console.log(
    JSON.stringify({ files: files.length, targetChunks: Number(count) }),
  );
}
