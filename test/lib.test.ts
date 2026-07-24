import { test } from "node:test";
import assert from "node:assert/strict";
import { fold, toFtsQuery, looksLikeSecret, buildIndexMarkdown, resolveAuthor } from "../src/lib.ts";

test("fold: collapses case + diacritics (incl. Turkish) to one form", () => {
  for (const s of ["Hafıza", "hafiza", "HAFIZA", "Hafiza"]) assert.equal(fold(s), "hafiza");
  assert.equal(fold("İyi"), "iyi");
  assert.equal(fold("Çünkü"), "cunku");
  assert.equal(fold("Ğğ Şş Öö Üü Çç"), "gg ss oo uu cc");
  assert.equal(fold("Café RÉSUMÉ"), "cafe resume");
});

test("toFtsQuery: fold + prefix wildcard", () => {
  assert.equal(toFtsQuery("Café"), '"cafe"*');
  assert.equal(toFtsQuery("deploy pipeline"), '"deploy"* "pipeline"*');
  assert.equal(toFtsQuery("   "), '""');
  assert.equal(toFtsQuery(""), '""');
});

test("toFtsQuery: a short stem matches inflected data via prefix", () => {
  const stem = toFtsQuery("cafe").replace(/["*]/g, "");
  assert.ok(fold("cafeteria").startsWith(stem));
});

test("looksLikeSecret: catches real secrets", () => {
  assert.ok(looksLikeSecret("-----BEGIN RSA PRIVATE KEY-----"));
  assert.ok(looksLikeSecret("Authorization: Bearer abcdefghij1234567890xyz"));
  assert.ok(looksLikeSecret("ghp_abcdefghij1234567890abcd"));
  assert.ok(looksLikeSecret("password: hunter2xyz"));
  assert.ok(looksLikeSecret("AKIA1234567890ABCDEF"));
  assert.ok(looksLikeSecret("Token: AdminPanel2026SecretKey"));
});

test("looksLikeSecret: passes innocent text (no false positives)", () => {
  assert.ok(!looksLikeSecret("deploy steps: first build then wrangler deploy"));
  assert.ok(!looksLikeSecret("the password field must not be empty"));
  assert.ok(!looksLikeSecret("we talked about config.key"));
  assert.ok(!looksLikeSecret("the word Bearer appears but no token"));
  assert.ok(!looksLikeSecret("watch the token consumption of subagents"));
  assert.ok(!looksLikeSecret("auth token flow diagram drawn"));
});

test("buildIndexMarkdown: trims over budget and reports the rest", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    name: `note-${i}`,
    description: "x".repeat(80),
    status: "preferred",
    author: "alice",
  }));
  const md = buildIndexMarkdown(rows, 500);
  assert.ok(md.includes("100 notes"));
  assert.ok(md.includes("more"));
  assert.ok(md.length < 900);
});

test("buildIndexMarkdown: empty list", () => {
  const md = buildIndexMarkdown([]);
  assert.ok(md.startsWith("# Team Memory"));
  assert.ok(md.includes("0 notes"));
});

test("resolveAuthor: token->author, legacy fallback, reject", () => {
  const map = JSON.stringify({ tokA: "alice", tokB: "bob" });
  assert.equal(resolveAuthor("tokA", map, undefined), "alice");
  assert.equal(resolveAuthor("tokB", map, undefined), "bob");
  assert.equal(resolveAuthor("unknown", map, undefined), null);
  assert.equal(resolveAuthor("legacy-tok", undefined, "legacy-tok"), "shared");
  assert.equal(resolveAuthor(null, map, "legacy-tok"), null);
  assert.equal(resolveAuthor("legacy-tok", "broken-json{", "legacy-tok"), "shared");
});
