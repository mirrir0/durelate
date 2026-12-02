/* tslint:disable */
/* eslint-disable */

/**
 * Opaque handle to a Relate database with one connection.
 *
 * `new` is in-memory. [`RelateDb::open`] is an OPFS database (ADR-0145).
 */
export class RelateDb {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Fold the WAL into the store's snapshot — `Database::checkpoint_if_pending`,
     * the close shape the CLI uses on exit (ADR-0646).
     *
     * The wasm build has no background checkpoint thread
     * (`spawn_interval_worker` returns `Ok(None)` on wasm32) and the automatic
     * trigger needs `CHECKPOINT_BYTES` (64 MiB) or `CHECKPOINT_COMMITS`
     * (10 000), so a host that writes a little must ask. Idempotent: a session
     * with nothing pending over an already-published snapshot writes nothing.
     * A read-only handle succeeds without writing.
     */
    checkpoint(): void;
    /**
     * Run a script of one or more statements (`relate::run_script_wire`,
     * ADR-0131): one envelope per statement run, stopping after the first
     * error; none for a blank or comment-only script.
     */
    executeScript(script: string, params_json?: string | null): string[];
    /**
     * Run one statement (`relate::execute_wire`): its wire envelope.
     */
    execute(query: string, params_json?: string | null): string;
    /**
     * `readOnly` loads once and refuses writes (ADR-0136). Omit it, or pass
     * false, to keep the writable open. `new RelateDb()` stays writable.
     * `preview` is the typed preview opt-in (ADR-0719) — a comma-separated
     * feature-name list, the same grammar as the CLI's `--preview`; the
     * only opt-in source a wasm host has, unioned at the open with the
     * store's own `relate.yaml`. A bad name fails the construction.
     */
    constructor(read_only?: boolean | null, preview?: string | null);
    /**
     * Open `opfs://<name>` in a dedicated worker (ADR-0145).
     *
     * `<name>` is one segment of 1–64 characters from `[A-Za-z0-9_-]`.
     * On the page thread this rejects before touching OPFS. `readOnly`
     * loads once and refuses writes (ADR-0136); omit it to stay writable.
     * `preview` is the typed preview opt-in (ADR-0719) — the same grammar
     * as the constructor's, the only opt-in source a wasm host has,
     * unioned at the open with the store's own `relate.yaml`.
     */
    static open(uri: string, read_only?: boolean | null, preview?: string | null): Promise<RelateDb>;
    /**
     * Reset to a fresh, empty store of the same backing, keeping the
     * handle's own open request (ADR-0719: a reset never silently
     * narrows the dialect). One dispatch on the typed backing: a parked
     * failed reset and a handle opened read-only both refuse.
     */
    reset(): void;
    /**
     * Refuse writes on the auto-commit connection (ADR-0742): a `READ`
     * credential's statements that would change the graph or the catalog are
     * rejected by the engine's own plan gate, before any work is done. A
     * wasm host resolves the mode per request — the credential's, clamped by
     * the request's own `accessMode`.
     */
    set_access_mode(read_only: boolean): void;
    /**
     * Bound every following statement on this handle (ADR-0692), in
     * milliseconds. `None` or `0` clears the bound. A wasm build has no timer
     * thread, so the budget is checked inline at the engine's cancellation
     * points: a statement that never reaches one still runs to completion.
     */
    set_statement_timeout(millis?: number | null): void;
    /**
     * Drop every open transaction, rolling each back. Returns how many were
     * dropped. A host calls this before a store-wide operation (import, wipe,
     * reset) that the open pins would otherwise sit under.
     */
    txCloseAll(): number;
    /**
     * Run a script inside transaction `id`: one envelope per statement, as
     * [`RelateDb::executeScript`] does.
     */
    txExecuteScript(id: number, script: string, params_json?: string | null): string[];
    /**
     * The ids of the transactions this handle still holds, ascending.
     */
    txOpen(): Uint32Array;
    /**
     * Bound the statements run inside transaction `id`, in milliseconds
     * (ADR-0692). `None` or `0` clears the bound. Each transaction holds its
     * own connection, so the budget is set per transaction, not on the
     * auto-commit handle.
     */
    txSetStatementTimeout(id: number, millis?: number | null): boolean;
    /**
     * Open a managed transaction and return its id (ADR-0237).
     *
     * `readOnly` refuses writes on the transaction's connection with the
     * engine's own `AccessMode` gate, before any work is done. The caller
     * owns the id: it decides when to run, commit or roll back, and the host
     * decides the idle policy — the engine only holds the pin.
     */
    tx_begin(read_only?: boolean | null): number;
    /**
     * Commit transaction `id` and release it. The envelope carries the
     * engine's bookmark, if it produced one.
     */
    tx_commit(id: number): string;
    /**
     * Run one statement inside transaction `id`: its wire envelope.
     */
    tx_execute(id: number, query: string, params_json?: string | null): string;
    /**
     * Roll transaction `id` back and release it.
     */
    tx_rollback(id: number): string;
}

export function __start(): void;

/**
 * Render a script's envelopes (JSON strings, as `executeScript` returns
 * them) as a recording (ADR-0131, ADR-0132): JSON `{kind, text, table,
 * graph, stats}` from `relate_formatter::recording`. Throws on an envelope
 * that is not wire JSON.
 */
export function renderResult(envelopes: string[]): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __start: () => void;
    readonly __wbg_relatedb_free: (a: number, b: number) => void;
    readonly relatedb_checkpoint: (a: number) => [number, number];
    readonly relatedb_execute: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly relatedb_executeScript: (a: number, b: number, c: number, d: number, e: number) => [number, number];
    readonly relatedb_new: (a: number, b: number, c: number) => [number, number, number];
    readonly relatedb_open: (a: number, b: number, c: number, d: number, e: number) => any;
    readonly relatedb_reset: (a: number) => [number, number];
    readonly relatedb_set_access_mode: (a: number, b: number) => void;
    readonly relatedb_set_statement_timeout: (a: number, b: number) => void;
    readonly relatedb_txCloseAll: (a: number) => number;
    readonly relatedb_txExecuteScript: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly relatedb_txOpen: (a: number) => [number, number];
    readonly relatedb_txSetStatementTimeout: (a: number, b: number, c: number) => number;
    readonly relatedb_tx_begin: (a: number, b: number) => [number, number, number];
    readonly relatedb_tx_commit: (a: number, b: number) => [number, number];
    readonly relatedb_tx_execute: (a: number, b: number, c: number, d: number, e: number, f: number) => [number, number];
    readonly relatedb_tx_rollback: (a: number, b: number) => [number, number];
    readonly renderResult: (a: number, b: number) => [number, number, number, number];
    readonly wasm_bindgen_5799b9f849fed7a1___convert__closures_____invoke___js_sys_b68f1174a6bc7b70___Function_fn_wasm_bindgen_5799b9f849fed7a1___JsValue_____wasm_bindgen_5799b9f849fed7a1___sys__Undefined___js_sys_b68f1174a6bc7b70___Function_fn_wasm_bindgen_5799b9f849fed7a1___JsValue_____wasm_bindgen_5799b9f849fed7a1___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_5799b9f849fed7a1___convert__closures_____invoke___wasm_bindgen_5799b9f849fed7a1___JsValue__core_37ee0ce0c4cd57d5___result__Result_____wasm_bindgen_5799b9f849fed7a1___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __externref_drop_slice: (a: number, b: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
