/**
 * The durelate client this example needs: mint a tenant, create a database, run
 * a statement, link a peer, write to a peer.
 *
 * There is no SDK here on purpose. Everything below is one HTTP call, because
 * the point of the example is what crosses the wire between three databases —
 * and a client that hid the calls would hide the only interesting part.
 */

export class Durelate {
  #base;
  #admin;

  constructor(base, adminToken) {
    this.#base = base.replace(/\/+$/, "");
    this.#admin = adminToken;
  }

  get base() {
    return this.#base;
  }

  async #call(path, { method = "GET", body, token, admin = false } = {}) {
    const response = await fetch(`${this.#base}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(admin ? { authorization: `Bearer ${this.#admin}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const parsed = text === "" ? null : JSON.parse(text);
    if (!response.ok) {
      const message = parsed?.errors?.[0]?.message ?? text.slice(0, 300);
      const error = new Error(`${response.status} ${message}`);
      error.status = response.status;
      error.body = parsed;
      throw error;
    }
    return parsed;
  }

  async mintTenant(name) {
    const tenant = await this.#call("/tenants", { method: "POST", body: { name }, admin: true });
    return tenant.key;
  }

  async createGraph(tenantKey, name, engine) {
    return await this.#call("/graphs", { method: "POST", body: { name, engine }, token: tenantKey });
  }

  /** One statement. Returns `{ fields, values }`. */
  async query(graph, statement, parameters) {
    const body = await this.#call(`/db/${graph.id}/query/v2`, {
      method: "POST",
      body: { statement, ...(parameters === undefined ? {} : { parameters }) },
      token: graph.token,
    });
    return { fields: body.data?.fields ?? [], values: body.data?.values ?? [] };
  }

  /** Several statements, one after another. */
  async script(graph, statement) {
    const body = await this.#call(`/db/${graph.id}/query/v2`, {
      method: "POST",
      body: { statement },
      token: graph.token,
    });
    return body;
  }

  /**
   * Link a live peer.
   *
   * `engine` is how the object knows which namespace to reach: a database can
   * only talk to peers its own Worker is bound to, and the caller is the one who
   * knows where the peer lives.
   */
  async federate(graph, { peer, engine, token, as, maxRows }) {
    return await this.#call(`/graphs/${graph.id}/federate`, {
      method: "POST",
      body: { peer, engine, token, ...(as ? { as } : {}), ...(maxRows ? { maxRows } : {}) },
      token: graph.token,
    });
  }

  async links(graph) {
    return (await this.#call(`/graphs/${graph.id}/federate`, { token: graph.token })).links;
  }

  async unlink(graph, alias) {
    return await this.#call(`/graphs/${graph.id}/federate/${alias}`, { method: "DELETE", token: graph.token });
  }

  /**
   * Apply one statement to a linked peer, once per row, in one call.
   *
   * This is what a write-back is when the peer owns its bytes: the rows travel,
   * the statement runs there, and the peer's own transaction decides whether all
   * of it happened.
   */
  async apply(graph, alias, statement, rows) {
    return await this.#call(`/graphs/${graph.id}/federate/${alias}/apply`, {
      method: "POST",
      body: { statement, rows },
      token: graph.token,
    });
  }

  /** Delete a graph and everything it holds. */
  async destroy(graph) {
    return await this.#call(`/graphs/${graph.id}`, { method: "DELETE", token: graph.token });
  }
}
