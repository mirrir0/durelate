/**
 * The social graph: a Relate database, managed with Cypher.
 *
 * Every statement here goes to the graph's own Durable Object, which owns the
 * bytes. In the extension version of this example DuckDB was the graph's only
 * client because there was no Python client for Relate; here there is an HTTP
 * wire, so the graph is managed through the same interface the analytics
 * database reads it through.
 */

/** (name, email) — `email` is the join key back to the warehouse. */
export const PEOPLE = [
  ["Ada Lovelace", "ada@example.com"],
  ["Grace Hopper", "grace@example.com"],
  ["Alan Turing", "alan@example.com"],
  ["Edsger Dijkstra", "edsger@example.com"],
  ["Barbara Liskov", "barbara@example.com"],
  ["Katherine Johnson", "katherine@example.com"],
];

/** (follower, followed) — asymmetric, so follower counts differ. */
export const FOLLOWS = [
  ["ada@example.com", "grace@example.com"],
  ["alan@example.com", "grace@example.com"],
  ["barbara@example.com", "ada@example.com"],
  ["katherine@example.com", "ada@example.com"],
  ["grace@example.com", "edsger@example.com"],
  ["edsger@example.com", "ada@example.com"],
];

export class Graph {
  constructor(client, graph) {
    this.client = client;
    this.graph = graph;
  }

  async run(statement, params) {
    return await this.client.query(this.graph, statement, params);
  }

  /**
   * (Re)create the graph. Idempotent: run it as often as you like.
   *
   * The graph type is declared first, and that is not decoration. A relation's
   * columns are the properties its rows carry, so `spend` and `tier` would not
   * exist as columns until some node had them — and an `UPDATE` cannot introduce
   * a column it cannot name. Declaring the type is what makes the graph
   * writable through SQL.
   */
  async seed() {
    await this.run("MATCH (n:Person) DETACH DELETE n");
    await this.run(GRAPH_TYPE);
    for (const [name, email] of PEOPLE) {
      // `:Entity` is implied by `:Person` in the declared type, and the engine
      // enforces that a node carries every label its type implies.
      await this.run("CREATE (:Person:Entity {name: $name, email: $email})", { name, email });
    }
    for (const [follower, followed] of FOLLOWS) {
      await this.run(
        `MATCH (a:Person {email: $a}), (b:Person {email: $b}) CREATE (a)-[:FOLLOWS]->(b)`,
        { a: follower, b: followed },
      );
    }
  }

  async people() {
    const { values } = await this.run(
      `MATCH (p:Person)
       OPTIONAL MATCH (p)<-[:FOLLOWS]-(f:Person)
       RETURN p.name AS name, p.email AS email, count(f) AS followers, p.spend AS spend, p.tier AS tier
       ORDER BY name`,
    );
    return values.map(([name, email, followers, spend, tier]) => ({ name, email, followers, spend, tier }));
  }

  /** How many nodes carry a tier — read with Cypher, from the graph. */
  async scoredCount() {
    const { values } = await this.run("MATCH (p:Person) WHERE p.tier IS NOT NULL RETURN count(p) AS n");
    return Number(values[0]?.[0] ?? 0);
  }
}

/**
 * The graph type.
 *
 * `Person` implies `Entity`, which is how this Cypher dialect names an
 * identifying label: the label after `=>` is the implied one, and it may not
 * repeat the identifying label.
 */
export const GRAPH_TYPE = `ALTER CURRENT GRAPH TYPE SET {
  (:\`Person\` => :\`Entity\` {\`name\` :: STRING, \`email\` :: STRING,
                              \`spend\` :: FLOAT, \`tier\` :: STRING}),
  (:\`Person\` =>)-[:\`FOLLOWS\` =>]->(:\`Person\` =>)
}`;
