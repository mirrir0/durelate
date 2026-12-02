#!/usr/bin/env node
/**
 * Seed and interrogate a social graph on a live durelate endpoint.
 *
 * Everything goes through the Neo4j Query API v2 surface:
 *
 *   POST /db/<graph-id>/query/v2   {"statement": "...", "parameters": {...}}
 *
 * Seeding is five statements, not five hundred requests: each one `UNWIND`s a
 * parameter array and writes the whole collection in a single transaction-free
 * statement. That is the point of parameters — the graph is data, not DDL.
 *
 * Usage:
 *   node scripts/social-graph.mjs --tenant-key tk_… [--base URL] [--name social]
 *   node scripts/social-graph.mjs --id g_… --token ok_… [--base URL]
 *
 * A graph is addressed by its immutable id; `--name` is only the display name
 * recorded in the registry. Without `--id`, the graph is minted (POST /graphs,
 * which needs a tenant key) and its token is printed once — store it.
 */

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i === -1 ? fallback : args[i + 1];
};

const BASE = flag("base", process.env.DURELATE_URL ?? "http://127.0.0.1:8787");
const NAME = flag("name", "social");
const TENANT_KEY = flag("tenant-key", process.env.DURELATE_TENANT_KEY ?? null);
let ID = flag("id", null);
let TOKEN = flag("token", null);

// --- a small, deterministic PRNG so the graph is reproducible --------------
const mulberry32 = (seed) => () => {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// --- the data --------------------------------------------------------------
const CITIES = ["Lisbon", "Berlin", "Kyoto", "Montreal", "Nairobi", "Bogota"];
const FIRST = [
  "ada", "grace", "alan", "edsger", "barbara", "donald", "frances", "john",
  "ken", "dennis", "margaret", "linus", "guido", "yukihiro", "brendan", "anita",
  "radia", "shafi", "leslie", "ivan", "cleo", "mira", "tomas", "zara",
  "hugo", "ines", "kwame", "lena", "mateo", "noor", "omar", "pia",
  "rosa", "sven", "tara", "yusuf",
];
const LAST = [
  "lovelace", "hopper", "turing", "dijkstra", "liskov", "knuth", "allen",
  "backus", "thompson", "ritchie", "hamilton", "torvalds", "rossum", "matsumoto",
  "eich", "borg", "perlman", "goldwasser", "lamport", "sutherland",
];
const TOPICS = ["compilers", "distributed-systems", "graph-databases", "rust",
  "wasm", "typescript", "cypher", "storage", "networking", "typography"];

function build(seed = 20261202) {
  const rand = mulberry32(seed);
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));

  const people = FIRST.map((first, i) => ({
    handle: `${first}-${LAST[i % LAST.length]}`,
    name: `${first[0].toUpperCase()}${first.slice(1)} ${LAST[i % LAST.length][0].toUpperCase()}${LAST[i % LAST.length].slice(1)}`,
    city: pick(CITIES),
    joined: 2014 + int(0, 11),
    // the first few people are the hubs the rest of the graph orbits
    hub: i < 5,
  }));

  const byCity = new Map();
  for (const p of people) {
    if (!byCity.has(p.city)) byCity.set(p.city, []);
    byCity.get(p.city).push(p);
  }

  const follows = [];
  const seen = new Set();
  for (const p of people) {
    const outDegree = p.hub ? int(10, 16) : int(3, 8);
    for (let k = 0; k < outDegree; k++) {
      // 65% local, 35% global; hubs are over-represented globally
      const pool = rand() < 0.65 ? byCity.get(p.city) : people;
      const target = rand() < 0.3 ? people[int(0, 4)] : pick(pool);
      if (!target || target.handle === p.handle) continue;
      const key = `${p.handle}->${target.handle}`;
      if (seen.has(key)) continue;
      seen.add(key);
      follows.push({ from: p.handle, to: target.handle, since: 2015 + int(0, 11) });
    }
  }

  const posts = [];
  for (const p of people) {
    const n = p.hub ? int(4, 9) : int(0, 4);
    for (let k = 0; k < n; k++) {
      const topic = pick(TOPICS);
      posts.push({
        id: `${p.handle}-${k}`,
        author: p.handle,
        topic,
        text: `${topic}: notes from ${p.city}`,
        at: 1600000000 + int(0, 190000000),
      });
    }
  }

  const followersOf = new Map();
  for (const f of follows) {
    if (!followersOf.has(f.to)) followersOf.set(f.to, []);
    followersOf.get(f.to).push(f.from);
  }

  const likes = [];
  for (const post of posts) {
    const audience = followersOf.get(post.author) ?? [];
    const n = audience.length === 0 ? 0 : int(0, Math.min(12, audience.length));
    const used = new Set();
    for (let k = 0; k < n; k++) {
      const who = pick(audience);
      if (!who || used.has(who)) continue;
      used.add(who);
      likes.push({ person: who, post: post.id, at: post.at + int(60, 86400) });
    }
  }

  return { people, follows, posts, likes, cities: CITIES };
}

// --- transport -------------------------------------------------------------
const headers = (token = TOKEN) => ({
  "content-type": "application/json",
  ...(token ? { authorization: `Bearer ${token}` } : {}),
});

async function call(path, init = {}, token = TOKEN) {
  const response = await fetch(`${BASE}${path}`, { ...init, headers: { ...headers(token), ...(init.headers ?? {}) } });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`${response.status} ${path}: ${text.slice(0, 300)}`);
  }
  return { status: response.status, body };
}

/** One auto-commit statement through Query API v2. Throws on an error envelope. */
async function cypher(statement, parameters) {
  const { status, body } = await call(`/db/${ID}/query/v2`, {
    method: "POST",
    body: JSON.stringify(parameters ? { statement, parameters } : { statement }),
  });
  if (body.errors) {
    const e = body.errors[0];
    throw new Error(`${e.code}: ${e.message}`);
  }
  if (status !== 200) throw new Error(`${status}: ${JSON.stringify(body).slice(0, 300)}`);
  const { fields, values } = body.data;
  return values.map((row) => Object.fromEntries(fields.map((f, i) => [f, row[i]])));
}

const table = (rows, columns) => {
  if (rows.length === 0) return "  (no rows)";
  const width = (c) => Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length));
  const w = Object.fromEntries(columns.map((c) => [c, width(c)]));
  const line = (cells) => "  " + cells.map((c, i) => String(c ?? "").padEnd(w[columns[i]])).join("  ");
  return [line(columns), line(columns.map((c) => "-".repeat(w[c]))), ...rows.map((r) => line(columns.map((c) => r[c])))].join("\n");
};

const section = (title) => console.log(`\n\x1b[1m${title}\x1b[0m`);

// --- main ------------------------------------------------------------------
async function main() {
  if (!ID || !TOKEN) {
    if (!TENANT_KEY) {
      console.error(
        "minting a graph needs a tenant key: pass --tenant-key tk_… (or DURELATE_TENANT_KEY),\n" +
          "or address an existing graph with --id g_… --token ok_…",
      );
      process.exit(1);
    }
    const { status, body } = await call(
      "/graphs",
      { method: "POST", body: JSON.stringify({ name: NAME }) },
      TENANT_KEY,
    );
    if (status === 409) {
      console.error(`graph name '${NAME}' is already used by this tenant — pass --id and --token`);
      process.exit(1);
    }
    if (status !== 201) throw new Error(`mint failed: ${status} ${JSON.stringify(body)}`);
    ID = body.id;
    TOKEN = body.token;
    console.log(`\x1b[1mminted graph ${body.id} (name ${JSON.stringify(body.name)})\x1b[0m`);
    console.log(`token (shown once): \x1b[33m${body.token}\x1b[0m`);
  }

  const data = build();
  console.log(
    `\nseeding ${data.people.length} people, ${data.follows.length} follows, ` +
      `${data.posts.length} posts, ${data.likes.length} likes`,
  );

  const started = Date.now();

  // 1. people + cities
  await cypher(
    `UNWIND $people AS p
     MERGE (c:City {name: p.city})
     MERGE (n:Person {handle: p.handle})
       SET n.name = p.name, n.joined = p.joined
     MERGE (n)-[:LIVES_IN]->(c)`,
    { people: data.people },
  );

  // 2. follows
  await cypher(
    `UNWIND $follows AS f
     MATCH (a:Person {handle: f.from}), (b:Person {handle: f.to})
     MERGE (a)-[r:FOLLOWS]->(b)
       SET r.since = f.since`,
    { follows: data.follows },
  );

  // 3. posts
  await cypher(
    `UNWIND $posts AS p
     MATCH (a:Person {handle: p.author})
     MERGE (post:Post {id: p.id})
       SET post.topic = p.topic, post.text = p.text, post.at = p.at
     MERGE (a)-[:POSTED]->(post)`,
    { posts: data.posts },
  );

  // 4. likes
  await cypher(
    `UNWIND $likes AS l
     MATCH (p:Person {handle: l.person}), (post:Post {id: l.post})
     MERGE (p)-[r:LIKES]->(post)
       SET r.at = l.at`,
    { likes: data.likes },
  );

  // 5. tag the topics the posts are about
  await cypher(
    `MATCH (post:Post)
     MERGE (t:Topic {name: post.topic})
     MERGE (post)-[:ABOUT]->(t)`,
  );

  console.log(`seeded in ${((Date.now() - started) / 1000).toFixed(1)}s\n`);

  section("Graph");
  console.log(
    table(
      await cypher(
        `MATCH (n) WITH labels(n)[0] AS label, count(*) AS nodes
         RETURN label, nodes ORDER BY nodes DESC`,
      ),
      ["label", "nodes"],
    ),
  );
  console.log(
    "\n" +
      table(
        await cypher(
          `MATCH ()-[r]->() WITH type(r) AS rel, count(*) AS edges
           RETURN rel, edges ORDER BY edges DESC`,
        ),
        ["rel", "edges"],
      ),
  );

  section("Most followed");
  console.log(
    table(
      await cypher(
        `MATCH (p:Person)<-[:FOLLOWS]-(f:Person)
         WITH p, count(f) AS followers
         OPTIONAL MATCH (p)-[:LIVES_IN]->(c:City)
         RETURN p.handle AS person, c.name AS city, followers
         ORDER BY followers DESC, person LIMIT 8`,
      ),
      ["person", "city", "followers"],
    ),
  );

  section("Mutual follows");
  console.log(
    table(
      await cypher(
        `MATCH (a:Person)-[:FOLLOWS]->(b:Person)-[:FOLLOWS]->(a)
         WHERE a.handle < b.handle
         RETURN count(*) AS mutual_pairs`,
      ),
      ["mutual_pairs"],
    ),
  );

  section("Who to follow next: 2-hop, ranked by mutuals");
  console.log(
    table(
      await cypher(
        `MATCH (me:Person {handle: $me})-[:FOLLOWS]->(friend:Person)-[:FOLLOWS]->(suggestion:Person)
         WHERE suggestion <> me AND NOT (me)-[:FOLLOWS]->(suggestion)
         WITH suggestion, count(DISTINCT friend) AS mutuals
         RETURN suggestion.handle AS suggestion, mutuals
         ORDER BY mutuals DESC, suggestion LIMIT 6`,
        { me: "ada-lovelace" },
      ),
      ["suggestion", "mutuals"],
    ),
  );

  section("Farthest reachable person from ada-lovelace");
  // Not a fixed pair: FOLLOWS is directed and sparse, so a hardcoded pair is
  // usually unreachable. Pick the most distant node that *is* reachable.
  console.log(
    table(
      await cypher(
        `MATCH (a:Person {handle: $a}), (b:Person)
         WHERE b <> a AND NOT (a)-[:FOLLOWS]->(b)
         MATCH path = shortestPath((a)-[:FOLLOWS*..6]->(b))
         RETURN b.handle AS target, length(path) AS hops,
                [n IN nodes(path) | n.handle] AS chain
         ORDER BY hops DESC, target LIMIT 3`,
        { a: "ada-lovelace" },
      ),
      ["target", "hops", "chain"],
    ),
  );

  section("Unreachable within 6 hops");
  console.log(
    table(
      await cypher(
        `MATCH (a:Person {handle: $a}), (b:Person)
         WHERE b <> a
         OPTIONAL MATCH path = shortestPath((a)-[:FOLLOWS*..6]->(b))
         WITH b, path WHERE path IS NULL
         RETURN count(b) AS unreachable_of_total`,
        { a: "ada-lovelace" },
      ),
      ["unreachable_of_total"],
    ),
  );

  section("Most liked posts");
  console.log(
    table(
      await cypher(
        `MATCH (post:Post)<-[:LIKES]-(liker:Person)
         MATCH (author:Person)-[:POSTED]->(post)
         WITH post, author, count(liker) AS likes
         RETURN author.handle AS author, post.topic AS topic, likes
         ORDER BY likes DESC, author LIMIT 6`,
      ),
      ["author", "topic", "likes"],
    ),
  );

  section("Topic reach: how far each topic travels");
  console.log(
    table(
      await cypher(
        `MATCH (t:Topic)<-[:ABOUT]-(post:Post)<-[:POSTED]-(author:Person)
         MATCH (author)<-[:FOLLOWS]-(audience:Person)
         WITH t, count(DISTINCT audience) AS reached, count(DISTINCT post) AS posts
         RETURN t.name AS topic, posts, reached
         ORDER BY reached DESC, topic LIMIT 8`,
      ),
      ["topic", "posts", "reached"],
    ),
  );

  section("City density");
  console.log(
    table(
      await cypher(
        `MATCH (a:Person)-[:LIVES_IN]->(c:City)<-[:LIVES_IN]-(b:Person)
         MATCH (a)-[:FOLLOWS]->(b)
         WITH c, count(DISTINCT a) AS people, count(*) AS internal_follows
         RETURN c.name AS city, people, internal_follows
         ORDER BY internal_follows DESC`,
      ),
      ["city", "people", "internal_follows"],
    ),
  );

  section("Snapshot");
  const exported = await call(`/graphs/${ID}/export`, { method: "POST" });
  if (exported.status === 201) {
    const s = exported.body.snapshot;
    console.log(`  archived ${s.bytes} bytes as ${s.id} (sha256 ${s.sha256.slice(0, 16)}…)`);
  } else {
    console.log(`  export failed: ${exported.status} ${JSON.stringify(exported.body).slice(0, 200)}`);
  }

  console.log(`\n\x1b[1mendpoint\x1b[0m  ${BASE}/db/${ID}/query/v2`);
  console.log(`\x1b[1mtoken\x1b[0m     ${TOKEN}`);
}

main().catch((error) => {
  console.error(`\n\x1b[31m${error.message}\x1b[0m`);
  process.exit(1);
});
