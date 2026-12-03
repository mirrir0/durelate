/**
 * The operational store: a SQLite database, managed with SQL.
 *
 * Nothing here goes through DuckDB. This is the system of record — orders and
 * customers — and the point of the example is that another database reads it
 * *and* writes to it later without either side knowing the other's schema.
 */

/** (id, name, email, country) — the join key across the three databases is `email`. */
export const CUSTOMERS = [
  [1, "Ada Lovelace", "ada@example.com", "GB"],
  [2, "Grace Hopper", "grace@example.com", "US"],
  [3, "Alan Turing", "alan@example.com", "GB"],
  [4, "Edsger Dijkstra", "edsger@example.com", "NL"],
  [5, "Barbara Liskov", "barbara@example.com", "US"],
  [6, "Katherine Johnson", "katherine@example.com", "US"],
];

/** (customer_id, amount) — ids are assigned by SQLite. */
export const ORDERS = [
  [1, 120.0],
  [1, 210.5],
  [1, 99.99],
  [1, 340.0],
  [2, 75.0],
  [2, 88.25],
  [2, 410.0],
  [3, 55.0],
  [3, 61.4],
  [4, 130.0],
  [4, 145.75],
  [5, 22.0],
  [6, 260.0],
  [6, 15.5],
];

const SCHEMA = `
  DROP TABLE IF EXISTS customer_scores;
  DROP TABLE IF EXISTS orders;
  DROP TABLE IF EXISTS customers;

  CREATE TABLE customers (
      id      INTEGER PRIMARY KEY,
      name    TEXT NOT NULL,
      email   TEXT NOT NULL UNIQUE,
      country TEXT NOT NULL
  );

  CREATE TABLE orders (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers(id),
      amount      REAL NOT NULL
  );

  -- Written by the analytics database, not by this file. It exists so the
  -- write-back has a destination; the shape is DuckDB's, not SQLite's.
  CREATE TABLE customer_scores (
      email     TEXT PRIMARY KEY,
      spend     REAL NOT NULL,
      orders    INTEGER NOT NULL,
      followers INTEGER NOT NULL,
      tier      TEXT NOT NULL
  );
`;

export class Warehouse {
  constructor(client, graph) {
    this.client = client;
    this.graph = graph;
  }

  /** (Re)create the schema and load the seed rows. Idempotent. */
  async seed() {
    await this.client.script(this.graph, SCHEMA);
    const customers = CUSTOMERS.map(() => "(?, ?, ?, ?)").join(", ");
    await this.client.query(
      this.graph,
      `INSERT INTO customers (id, name, email, country) VALUES ${customers}`,
      CUSTOMERS.flat(),
    );
    const orders = ORDERS.map(() => "(?, ?)").join(", ");
    await this.client.query(
      this.graph,
      `INSERT INTO orders (customer_id, amount) VALUES ${orders}`,
      ORDERS.flat(),
    );
  }

  /** What SQLite itself thinks the operational picture is. */
  async summary() {
    return await this.client.query(
      this.graph,
      `SELECT c.name, c.country, count(o.id) AS orders, coalesce(sum(o.amount), 0) AS spend
       FROM customers c LEFT JOIN orders o ON o.customer_id = c.id
       GROUP BY c.id ORDER BY spend DESC, c.name`,
    );
  }

  /** How many rows the scores table holds — read with SQLite, from the owner. */
  async scoreCount() {
    const { values } = await this.client.query(this.graph, "SELECT count(*) AS n FROM customer_scores");
    return Number(values[0]?.[0] ?? 0);
  }

  /**
   * The table the analytics database wrote.
   *
   * Read with SQLite, so nothing DuckDB-shaped is in the way of believing it.
   */
  async scores() {
    return await this.client.query(
      this.graph,
      "SELECT email, spend, orders, followers, tier FROM customer_scores ORDER BY spend DESC, email",
    );
  }
}
