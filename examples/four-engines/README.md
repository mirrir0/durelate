# Five databases, four engines, one statement

One DuckDB database reads four stores that have four different dialects and four
different storage formats, joins them, and writes the answer back to each in the
form that store understands.

```
social      relate    people and who follows whom        — Cypher
orders      pglite    customers and what they bought     — Postgres 18
ledger      sqlite    what they actually paid            — the object's own SQLite
telemetry   duckdb    how long they stayed               — another analytics database
analyst     duckdb    reads all four, writes back to all four
```

```sh
node examples/four-engines/run.mjs                          # the deployed stack
node examples/four-engines/run.mjs --url http://127.0.0.1:8787
```

Needs `DURELATE_ADMIN_TOKEN` in the environment or in `.env.local`.

## What it prints

The join, from one `SELECT` in the analyst:

```
email               orders  spend   followers  seconds
ada@example.com     2       770.49  2          1500
edsger@example.com  1       275.75  0          60
grace@example.com   1       573.25  1          900
```

`orders` and `spend` come from Postgres, `followers` from a Cypher element type
and its edge table, `seconds` from the other DuckDB database.

Then the write-back, and each store answering for itself afterwards: an upsert in
Postgres, an upsert in SQLite, `SET` on every node in the graph, and a write to
the peer's own catalog.

Then the graph is asked something SQL cannot express over a row dump — who can
reach you within two hops — and the answer is joined with Postgres:

```
email               reachable within 2 hops  spend (Postgres)
ada@example.com     3                        770.49
edsger@example.com  0                        275.75
grace@example.com   3                        573.25
```

## The three kinds of link

Three of the four are **federated**: the analyst names `social.Person`,
`orders.orders`, `ledger.payment` in a statement, the host asks each peer for the
rows of exactly those relations, and the peer answers from its own store at that
moment. Nothing is copied into the analyst, and nothing survives its eviction.

The fourth is a **quack peer**: `ATTACH` of the other database's own catalog, with
its own transaction manager behind it.

The graph is linked **twice**, because the two links answer different questions.
`social` is federated, so its rows can be joined in SQL. `social_graph` is a
**cypher peer**, so `cypher(url, statement)` sends the statement to the graph and
the graph's own engine runs it:

```sql
SELECT p.email, p.reachable, o.spend
FROM cypher('https://…/graphs/g_…', '
     MATCH (p:Person)
     OPTIONAL MATCH (p)<-[:FOLLOWS*1..2]-(f)
     RETURN p.email AS email, count(DISTINCT f) AS reachable') AS p
JOIN orders.orders o USING (email);
```

That difference is visible in what a write does:

| link | read | write |
|---|---|---|
| federated | the rows the statement names, fetched before it runs | a diff, applied by the peer after the statement, in the peer's dialect |
| quack peer | the peer's catalog answers the statement | during the statement, in the peer's own transaction |
| cypher peer | the graph answers a Cypher statement, and the rows come back | during the statement, by the graph's own engine |

So the graph is written with Cypher and the two relational stores with SQL, while
the analyst's statement is SQL throughout — the analyst never learns that `Person`
is a label, and the graph never learns SQL. With the cypher peer the analyst also
never has to spell the traversal in SQL: it hands the pattern over.

What a cypher peer costs is the join. The statement is Cypher, so it can only
project what the graph chose to return; the join happens afterwards, here.

## Why the quack URL looks like that

```js
const url = new URL(BASE);
const local = url.hostname === "127.0.0.1" || url.hostname === "localhost";
`quack:${url.hostname}:${local ? url.port || 8787 : 443}`
```

Quack's client posts to a fixed `/quack` on the host it is given and carries no
graph in the URL, so the graph id travels in a header the client's secret adds:

```json
{ "alias": "telemetry", "url": "quack:host:443", "token": "…",
  "headers": { "X-Durelate-Graph": "g_…" } }
```

A local URI means plain HTTP to quack, which is why the same example runs against
`wrangler dev`.

## What each engine needed

Nothing here is a lowest common denominator. Each peer answers in its own terms:

- **relate** exposes element types and edge types as relations, and its graph type
  declares the properties the analyst writes — a column has to exist before an
  `UPDATE` can name it.
- **pglite** keeps `NUMERIC` exact, so `spend` comes back as a string rather than
  a rounded double. It also refuses two statements in one call, which is why the
  seeding is one statement per request.
- **sqlite** stores `REAL`, so the same money is a number there.
- **duckdb** sums integers to `DECIMAL(38,0)`, which the wire carries as an exact
  decimal.

Those differences are the point of the example: the analyst reconciles them, and
each store still answers for itself at the end.
