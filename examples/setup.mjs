import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const id = process.argv[2];
if (!["shell", "uptime-kuma", "restic", "airflow", "jenkins", "grafana"].includes(id)) {
  throw new Error("Choose a caller listed in the examples guide.");
}

const config = JSON.parse(readFileSync(new URL(`./${id}/caller.json`, import.meta.url), "utf8"));
const key = config.keys[0];
const token = `pn_${key.id}.${randomBytes(32).toString("base64url")}`;
key.tokenHash = "sha256:" + createHash("sha256").update(token).digest("hex");

const root = join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "paseo-notify");
const callers = join(root, "callers");
for (const dir of [root, callers]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error("Use a private state directory owned by the daemon user (0700).");
  }
}

const created = [];
function create(file, data) {
  writeFileSync(file, data, { mode: 0o600, flag: "wx" });
  created.push(file);
}

try {
  create(join(root, id + ".token"), token);
  create(join(root, id + ".curl"), `header = "Authorization: Bearer ${token}"\n`);
  create(join(callers, id + ".json"), JSON.stringify(config, null, 2) + "\n");
} catch (error) {
  for (const file of created.reverse()) unlinkSync(file);
  throw error;
}
console.log(`Created credentials and configuration for ${id}. Reload Paseo Notify after setup.`);
