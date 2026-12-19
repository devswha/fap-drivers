import { asText, isRecord, type Json } from "../core/disk/files.ts";

export const frontmatter = (text: string): Json | string => {
  const block = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  if (block === undefined) return "no frontmatter";
  try {
    const parsed: unknown = Bun.YAML.parse(block);
    return isRecord(parsed) ? parsed : "frontmatter is not a mapping";
  } catch (error) {
    if (error instanceof Error) return `frontmatter does not parse: ${error.message.slice(0, 80)}`;
    throw error;
  }
};

export const describe = (meta: Json | string): string =>
  typeof meta === "string" ? "" : (asText(meta["description"]) ?? "").replace(/\s+/g, " ").trim();
