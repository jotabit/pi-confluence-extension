import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.ts";
import { buildSearchCql, resolveUpdatedAfterDate } from "../src/cql.ts";
import { ConfluenceConfigError } from "../src/types.ts";

test("buildSearchCql builds structured CQL with personal space & excluded space filtering", () => {
  const cfg = {
    ...loadConfig("/tmp/none", {}, "/tmp/none"),
    excludedSpaces: ["ARCHIVE", "LEGACY"],
    excludePersonalSpaces: true,
  };

  const cql = buildSearchCql(
    {
      query: 'deploy "prod"',
      titleOnly: true,
      labels: ["runbook", "payments"],
      ancestorId: "1001",
      updatedAfter: "-30d",
      sortBy: "lastmodified",
    },
    cfg,
    new Date("2026-06-15T12:00:00Z"),
  );

  assert.equal(
    cql,
    'type in (page, blogpost) AND title ~ "deploy \\"prod\\"" AND space.type = "global" AND space not in ("ARCHIVE", "LEGACY") AND ancestor = 1001 AND label in ("runbook", "payments") AND lastModified >= "2026-05-16" order by lastmodified desc',
  );
});

test("buildSearchCql supports explicit spaceKeys, includePersonalSpaces, comment/attachment types, and raw cql", () => {
  const cfg = loadConfig("/tmp/none", {}, "/tmp/none");

  const cqlScoped = buildSearchCql(
    {
      query: "timeout",
      spaceKeys: ["ENG"],
      types: ["comment", "attachment"],
    },
    cfg,
  );
  assert.equal(
    cqlScoped,
    'type in (comment, attachment) AND (title ~ "timeout" OR text ~ "timeout") AND space = "ENG"',
  );

  const cqlPersonal = buildSearchCql({ query: "notes", includePersonalSpaces: true }, cfg);
  assert.ok(!cqlPersonal.includes('space.type = "global"'));

  const raw = buildSearchCql({ cql: 'space = "ENG" AND text ~ "redis"', sortBy: "lastmodified" }, cfg);
  assert.equal(raw, 'space = "ENG" AND text ~ "redis" order by lastmodified desc');
});

test("resolveUpdatedAfterDate handles ISO, YYYY-MM-DD, relative units, and rejects invalid dates", () => {
  const now = new Date("2026-03-10T00:00:00Z");
  assert.equal(resolveUpdatedAfterDate("2026-01-15", now), "2026-01-15");
  assert.equal(resolveUpdatedAfterDate("-2w", now), "2026-02-24");
  assert.equal(resolveUpdatedAfterDate("-1y", now), "2025-03-10");
  assert.throws(() => resolveUpdatedAfterDate("not-a-date", now), ConfluenceConfigError);
});
