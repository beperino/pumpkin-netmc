// NetMC web hosting: the settings the browser build of Pumpkin really applies, read from and
// written to its settings.toml. Pumpkin reads the file at start, so changes need a restart.
// Values are edited in place, line by line, so the rest of the file stays as Pumpkin wrote it.

// Pumpkin writes the file flat: basic settings at the top with no header ("" here), advanced
// ones under their own headers without the "advanced." prefix.
import { MOTD } from "./brand.js";

const JAVA = "networking.java", BASIC = "";

/** Pumpkin's own defaults, shown before the server has written its file. */
export const SETTINGS = [
  { section: BASIC, key: "seed", label: "World seed", hint: "Used when a new world is made. Blank: a random world.", type: "text", def: "" },
  { section: JAVA, key: "motd", label: "Server list text", hint: "The text under the name in Minecraft's server list. Colors and styles with &, like &4red or &lbold.", type: "text", def: MOTD, colors: true },
  { section: JAVA, key: "max_players", label: "Max players", type: "number", min: 1, max: 1000, def: 1000 },
  { section: JAVA, key: "view_distance", label: "View distance", hint: "In chunks. Lower is lighter on this PC.", type: "number", min: 2, max: 32, def: 10 },
  { section: JAVA, key: "simulation_distance", label: "Simulation distance", hint: "How far from players mobs and crops keep moving.", type: "number", min: 2, max: 32, def: 10 },
  { section: BASIC, key: "default_gamemode", label: "Game mode", hint: "For players joining for the first time.", type: "select", options: ["Survival", "Creative", "Adventure", "Spectator"], def: "Survival" },
  { section: BASIC, key: "force_gamemode", label: "Force game mode", hint: "Put every player in this game mode when they join.", type: "bool", def: false },
  { section: BASIC, key: "hardcore", label: "Hardcore", hint: "Difficulty locked to Hard, one life.", type: "bool", def: false },
  { section: BASIC, key: "allow_flight", label: "Allow flying", hint: "Don't kick players who fly in Survival (needed for some mods).", type: "bool", def: false },
  { section: BASIC, key: "spawn_protection", label: "Spawn protection", hint: "Blocks around spawn only operators can change. 0 turns it off.", type: "number", min: 0, max: 1000, def: 16 },
  { section: BASIC, key: "white_list", label: "Whitelist", hint: "Only players on the whitelist can join. Add them with /whitelist add <name>.", type: "bool", def: false },
  { section: BASIC, key: "allow_nether", label: "Nether", type: "bool", def: true },
  { section: BASIC, key: "allow_end", label: "The End", type: "bool", def: true },
];

/** Finds `key = value` directly under `[section]` ("" = top of the file): { header, line }
 *  indexes, -1 when missing; the top level counts as a header at -1 that always exists. */
function locate(lines, section, key) {
  const header = section ? lines.findIndex((l) => l.trim() === `[${section}]`) : -1;
  if (header < 0 && section) return { header: -2, line: -1 };
  for (let i = header + 1; i < lines.length && !lines[i].trim().startsWith("["); i++) {
    if (new RegExp(`^\\s*${key}\\s*=`).test(lines[i])) return { header, line: i };
  }
  return { header, line: -1 };
}

function parseValue(raw) {
  const v = raw.trim();
  if (v.startsWith('"')) return JSON.parse(v.slice(0, v.lastIndexOf('"') + 1));
  if (v.startsWith("'")) return v.slice(1, v.indexOf("'", 1));
  if (v === "true" || v === "false") return v === "true";
  const n = Number(v.replace(/#.*/, "").trim());
  return Number.isNaN(n) ? undefined : n;
}

export function tomlGet(text, section, key) {
  const lines = text.split("\n"), { line } = locate(lines, section, key);
  return line < 0 ? undefined : parseValue(lines[line].slice(lines[line].indexOf("=") + 1));
}

export function tomlSet(text, section, key, value) {
  // JSON strings are valid TOML basic strings.
  const entry = `${key} = ${typeof value === "string" ? JSON.stringify(value) : value}`;
  const lines = text.split("\n"), { header, line } = locate(lines, section, key);
  if (line >= 0) lines[line] = entry;
  else if (header >= -1) lines.splice(header + 1, 0, entry);
  else return `${text}${text && !text.endsWith("\n") ? "\n" : ""}\n[${section}]\n${entry}\n`;
  return lines.join("\n");
}

/** Removes `key = …` from `[section]`, if it is there. */
export function tomlDelete(text, section, key) {
  const lines = text.split("\n"), { line } = locate(lines, section, key);
  if (line >= 0) lines.splice(line, 1);
  return lines.join("\n");
}

/** Minecraft's formatting codes typed with & (easier than §): "&4red" ⇄ "§4red". */
export const toSection = (s) => s.replace(/&([0-9a-fk-or])/gi, "§$1");
export const toAmpersand = (s) => s.replace(/§([0-9a-fk-or])/gi, "&$1");

/** Self-check: `node web/settings.js` */
if (typeof process !== "undefined" && process.argv?.[1]?.endsWith("settings.js")) {
  const assert = (await import("node:assert")).default;
  const src = `hardcore = false\nseed = 5\n\n[networking.java]\nmax_players = 1000\nmotd = "A \\"quoted\\" one"\n\n[networking.java.compression]\nmax_players = 7\n`;
  assert.equal(tomlGet(src, JAVA, "motd"), 'A "quoted" one');
  assert.equal(tomlGet(src, JAVA, "max_players"), 1000);
  assert.equal(tomlGet(src, BASIC, "hardcore"), false);
  assert.equal(tomlGet(src, BASIC, "allow_end"), undefined);
  assert.equal(tomlGet(src, BASIC, "max_players"), undefined);
  assert.equal(tomlGet(tomlDelete(src, BASIC, "seed"), BASIC, "seed"), undefined);
  assert.equal(tomlGet(tomlDelete(src, BASIC, "seed"), JAVA, "max_players"), 1000);
  assert.equal(toSection("&4Red &lBold && &z"), "§4Red §lBold && &z");
  assert.equal(toAmpersand(toSection("&aHi")), "&aHi");
  let out = tomlSet(src, JAVA, "max_players", 10);
  assert.equal(tomlGet(out, JAVA, "max_players"), 10);
  assert.equal(tomlGet(out, `${JAVA}.compression`, "max_players"), 7);
  out = tomlSet(out, BASIC, "allow_end", false);
  assert.equal(tomlGet(out, BASIC, "allow_end"), false);
  assert.ok(out.startsWith("allow_end = false\n"));
  out = tomlSet(out, "advanced.pvp", "enabled", true);
  assert.equal(tomlGet(out, "advanced.pvp", "enabled"), true);
  assert.equal(tomlGet(tomlSet("", JAVA, "motd", "hi"), JAVA, "motd"), "hi");
  console.log("settings.js ok");
}
