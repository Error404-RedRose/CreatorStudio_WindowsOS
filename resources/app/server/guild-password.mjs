/**
 * Guild (studio) passwords.
 *
 * A passworded guild is a guild you cannot join without the password. The hash
 * is stored on the guild's own record and is **never** sent to a client — the
 * studio shape only exposes `locked`.
 *
 * The slug is used as the salt: it is unique per guild, public, and stable, so
 * the same password in two guilds does not produce the same hash. That is enough
 * for this threat model (a member guessing another guild's password), and it
 * avoids inventing a second secret to keep in sync.
 *
 * Deliberately slow-free: this is a community hub, not a bank, and the join path
 * must stay snappy for a room full of members.
 */
import { createHash, timingSafeEqual } from "node:crypto";

export function guildPasswordHash(slug, password) {
  const salt = String(slug || "").trim().toLowerCase();
  const secret = String(password || "");
  if (!salt || !secret) return "";
  return createHash("sha256").update(salt + "\u0000" + secret).digest("hex");
}

export function guildPasswordMatches(slug, password, storedHash) {
  const expected = String(storedHash || "");
  if (!expected) return false;
  const actual = guildPasswordHash(slug, password);
  if (!actual) return false;
  const a = Buffer.from(actual, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** A guild is locked when it carries a hash; the hash itself never leaves the server. */
export function guildIsLocked(row) {
  return Boolean(row && (row.lock === 1 || row.lock === true) && String(row.ph || ""));
}
