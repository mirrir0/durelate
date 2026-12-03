/**
 * The analytics database: one DuckDB session that sees both stores at once.
 *
 * That is the whole idea. The warehouse is linked as a catalog and the graph as
 * a catalog, and a single SQL statement joins them. Nothing is exported and
 * nothing is copied: the rows arrive from each peer when the statement runs, and
 * the write-back goes out the same way it came in.
 *
 * The one thing this cannot do is `INSERT` through a link. A federated relation
 * is a table the host loaded, not a file the engine owns, so a write is a call
 * to the peer that owns the row — which is what {@link publishToSqlite} and
 * {@link publishToGraph} are.
 */

export class Analytics {
  constructor(client, lake, { warehouse, social, warehouseGraph, graphGraph }) {
    this.client = client;
    this.lake = lake;
    this.warehouse = warehouseGraph;
    this.social = graphGraph;
    this.aliases = { warehouse, social };
  }

  /**
   * Link both stores.
   *
   * Each link carries a credential for *that* peer: the warehouse's owner token
   * so the write-back is allowed, and the graph's owner token for the same
   * reason. The analytics database holds them in memory and never writes them
   * down.
   */
  async link() {
    const sql = await this.client.federate(this.lake, {
      peer: this.warehouse.id,
      engine: "sqlite",
      token: this.warehouse.token,
      as: this.aliases.warehouse,
    });
    const graph = await this.client.federate(this.lake, {
      peer: this.social.id,
      engine: "relate",
      token: this.social.token,
      as: this.aliases.social,
    });
    return { sql, graph };
  }

  /**
   * The query behind both the read and the write.
   *
   * Defined once because the write-back reads the same thing: `INSERT … WITH`
   * recomputes it on the peer's side of the join rather than shipping the rows
   * back through this script.
   */
  #scoresCte() {
    return `WITH spend AS (
           SELECT c.email, c.name, c.country,
                  coalesce(sum(o.amount), 0) AS spend,
                  count(o.id)                AS orders
           FROM ${this.aliases.warehouse}.customers c
           LEFT JOIN ${this.aliases.warehouse}.orders o ON o.customer_id = c.id
           GROUP BY c.email, c.name, c.country
       ),
       social AS (
           -- A node type and a relationship type are both relations, so the
           -- graph is joined to itself here: who a person is, and who points
           -- at them. Neither side of that join lives in this database.
           SELECT p.email, count(f.source) AS followers
           FROM ${this.aliases.social}.Person p
           LEFT JOIN ${this.aliases.social}.FOLLOWS f ON f.target = p.id
           GROUP BY p.email
       ),
       scores AS (
           SELECT s.email, s.name, s.country, s.spend, s.orders,
                  coalesce(g.followers, 0) AS followers,
                  CASE WHEN s.spend >= 400 AND coalesce(g.followers, 0) >= 2 THEN 'vip'
                       WHEN s.spend >= 100 THEN 'regular'
                       ELSE 'casual' END AS tier
           FROM spend s LEFT JOIN social g USING (email)
       )`;
  }

  /**
   * One statement: spend from the warehouse, followers from the graph.
   *
   * `warehouse.customers` and `social.Person` are not tables in this database.
   * They are the peers, read at the moment this runs.
   */
  async scores() {
    const { values } = await this.client.query(
      this.lake,
      `${this.#scoresCte()}
       SELECT email, name, country, spend, orders, followers, tier FROM scores
       ORDER BY spend DESC, email`,
    );
    return values.map(([email, name, country, spend, orders, followers, tier]) => ({
      email,
      name,
      country,
      spend,
      orders,
      followers,
      tier,
    }));
  }

  /**
   * Write the scores into the warehouse, with SQL.
   *
   * The statement is an `INSERT … SELECT`: the analytics database recomputes the
   * rows from both peers and inserts them into the linked table. The host then
   * diffs that table against what it loaded and sends only what changed to the
   * warehouse — which is why the SQLite owner sees an upsert it never ran.
   */
  async publishToSqlite() {
    await this.client.query(
      this.lake,
      `INSERT INTO ${this.aliases.warehouse}.customer_scores (email, spend, orders, followers, tier)
       ${this.#scoresCte()}
       SELECT email, spend, orders, followers, tier FROM scores
       ON CONFLICT (email) DO UPDATE SET
         spend = excluded.spend, orders = excluded.orders,
         followers = excluded.followers, tier = excluded.tier`,
    );
  }

  /**
   * Write the scores into the graph, with SQL.
   *
   * The statement is an `UPDATE`; what lands is Cypher. The graph's engine turns
   * "these rows changed" into `MATCH (n:Person) WHERE id(n) = … SET …`, so the
   * analytics database never has to know that `Person` is a label.
   */
  async publishToGraph() {
    await this.client.query(
      this.lake,
      `UPDATE ${this.aliases.social}.Person
       SET spend = s.spend, tier = s.tier
       FROM (${this.#scoresCte()} SELECT email, spend, tier FROM scores) s
       WHERE ${this.aliases.social}.Person.email = s.email`,
    );
  }

  /**
   * Did both writes land, and do they agree?
   *
   * Both sides were written from the same rows in the same session, so a
   * disagreement is a bug in the write path rather than in the analysis — which
   * is exactly what makes this worth running. Both sides are read live, so this
   * is a comparison of two stores rather than of two copies.
   */
  async reconcile() {
    const { values } = await this.client.query(
      this.lake,
      `SELECT w.email, w.tier AS warehouse_tier, g.tier AS graph_tier
       FROM ${this.aliases.warehouse}.customer_scores w
       JOIN (SELECT email, tier FROM ${this.aliases.social}.Person) g USING (email)
       WHERE w.tier IS DISTINCT FROM g.tier`,
    );
    return values.map(([email, warehouseTier, graphTier]) => ({ email, warehouseTier, graphTier }));
  }
}
