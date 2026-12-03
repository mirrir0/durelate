# Three databases, one query engine

A worked example: a SQLite database, a Relate graph, and a DuckDB database that
reads both in one statement and writes its result back into both. Each is a
Durable Object that owns its bytes; the DuckDB one holds a live link to the other
two and never copies them.

```bash
pnpm dev                                            # in another terminal
node examples/federation/run.mjs --url http://127.0.0.1:8787
```

```
SQLite, read by SQLite
  name               country  orders  spend
  Ada Lovelace       GB       4       770.49
  Grace Hopper       US       3       573.25
  ...

Relate, read by Cypher
  name               email                  followers
  Ada Lovelace       ada@example.com        3
  Grace Hopper       grace@example.com      2
  ...

DuckDB: spend (SQLite) ⋈ followers (Relate)
  email                  spend   orders  followers  tier
  ada@example.com        770.49  4       3          vip
  grace@example.com      573.25  3       2          vip
  edsger@example.com     275.75  2       1          regular
  ...

Write back
  SQLite  upsert into warehouse.customer_scores          → 6 rows
  Relate  MATCH (p:Person {email: …}) SET p.spend, p.tier → 6 nodes

Reconcile: warehouse tier = graph tier?
  6 rows agree across both databases
```

This is the same example as `../../duckdb-relate/examples/run.py`, with the
copies removed. There, DuckDB attached a SQLite *file* and called a Relate table
function over a *file*. Here it holds a link to each database, and the rows it
reads are the peers' own, at the moment the statement runs.

## Who owns what

| File | Database | Managed with |
|---|---|---|
| `warehouse.mjs` | `warehouse` — customers, orders | SQL, over the graph's own HTTP wire |
| `graph.mjs` | `social` — people, follows | Cypher, over the graph's own HTTP wire |
| `analytics.mjs` | `lake` — links both, joins them | DuckDB: `POST /federate`, then one statement |
| `client.mjs` | — | the four calls the example needs |
| `run.mjs` | — | the narrative: seed, query, write back, verify |

There is no `sqlite3` client and no DuckDB extension to build. Every store is
reachable over HTTP, so each one is managed by the same interface the analytics
database reads it through.

## The join

Both stores are joined on `email`, and the whole thing is one statement:

```sql
WITH spend AS (
    SELECT c.email, coalesce(sum(o.amount), 0) AS spend, count(o.id) AS orders
    FROM warehouse.customers c
    LEFT JOIN warehouse.orders o ON o.customer_id = c.id
    GROUP BY c.email
),
social AS (
    SELECT p.email, count(f.source) AS followers
    FROM social.Person p
    LEFT JOIN social.FOLLOWS f ON f.target = p.id
    GROUP BY p.email
)
SELECT s.email, s.spend, s.orders, coalesce(g.followers, 0) AS followers,
       CASE WHEN s.spend >= 400 AND coalesce(g.followers, 0) >= 2 THEN 'vip'
            WHEN s.spend >= 100 THEN 'regular'
            ELSE 'casual' END AS tier
FROM spend s LEFT JOIN social g USING (email);
```

`warehouse` and `social` are not databases this one has attached. They are links,
and the host refreshes every relation the statement mentions *before* it runs:
it asks the warehouse for `customers` and `orders`, asks the graph for `Person`
and `FOLLOWS`, loads each into an in-memory catalog, and then DuckDB does the
join, the aggregate and the CASE. Neither store learns about the other.

Two things about the graph are worth noticing. A node type and a relationship
type are both relations, so `Person` has one row per node and `FOLLOWS` one row
per edge — `source` and `target`, which is what makes it joinable to the nodes it
connects. That is why the follower count is a join rather than a `count(*)`.

## The write-back

The result goes back out the same way it came in, but not as SQL:

* **SQLite** — one `INSERT … ON CONFLICT DO UPDATE` applied once per row, in one
  call. The upsert is not decoration: a SQLite peer cannot hold a transaction
  across statements, so a batch that is interrupted has to be finishable by
  retrying it rather than colliding with what already landed.
* **Relate** — one `MATCH … SET p.spend, p.tier` applied once per row, in one
  call. The graph can hold a transaction, so this one is all or nothing.

Then the script joins the two write-backs to *each other*, live, and reports any
disagreement. Both were written from the same rows in the same session, so a
mismatch is a bug in the write path rather than a rounding difference — which is
what makes the check worth having.

## Three things worth knowing

**A federated relation can be read but not written.** The relation is a table the
host loaded into the DuckDB database, not a file the engine owns, so an `INSERT`
into it has nowhere to go. A write is a call to the peer that owns the row. That
is a real difference from the extension version, where `INSERT INTO
warehouse.customer_scores` worked because SQLite was attached as a file — and it
is the price of the peer keeping its own bytes.

**Nothing is installed.** The extension version downloads DuckDB's `sqlite`
scanner on first use and needs a locally built `relate.duckdb_extension`; here
there is no extension, no `INSTALL`, and no unsigned-extension flag.

**Values are bound, not escaped.** The extension version needed `sql_literal()`
and `cypher_literal()` because `cypher()` takes constants. Here a write carries
its parameters, so a string with a quote in it stays a string. The example has no
escaper at all, which is the point.

## Re-running

Both seeds are idempotent — the warehouse drops and recreates its tables, the
graph runs `MATCH (n:Person) DETACH DELETE n` first — and the write-back is an
upsert, so `run.mjs` gives the same numbers every time. Each run creates three
databases and destroys them at the end.
