var DuckDB = (() => {
    var _scriptName = globalThis.document?.currentScript?.src;
    return async function(moduleArg = {}) {
        var Module = moduleArg;
        var ENVIRONMENT_IS_WEB = !!globalThis.window;
        var ENVIRONMENT_IS_WORKER = !!globalThis.WorkerGlobalScope;
        var ENVIRONMENT_IS_NODE = false;
        var thisProgram = "./this.program";
        var quit_ = (status, toThrow) => {
            throw toThrow
        };
        if (typeof __filename !== "undefined") _scriptName = __filename;
        else if (ENVIRONMENT_IS_WORKER) _scriptName = self.location.href;
        var scriptDirectory = "";

        function locateFile(path) {
            if (Module["locateFile"]) return Module["locateFile"](path, scriptDirectory);
            return scriptDirectory + path
        }
        var readAsync, readBinary;
        if (ENVIRONMENT_IS_NODE) {
            var fs = require("node:fs");
            scriptDirectory = __dirname + "/";
            readBinary = filename => {
                filename = isFileURI(filename) ? new URL(filename) : filename;
                var ret = fs.readFileSync(filename);
                return ret
            };
            readAsync = async (filename, binary = true) => {
                filename = isFileURI(filename) ? new URL(filename) : filename;
                var ret = fs.readFileSync(filename, binary ? void 0 : "utf8");
                return ret
            };
            if (process.argv.length > 1) thisProgram = process.argv[1].replace(/\\/g, "/");
            process.argv.slice(2);
            quit_ = (status, toThrow) => {
                process.exitCode = status;
                throw toThrow
            }
        } else if (ENVIRONMENT_IS_WEB || ENVIRONMENT_IS_WORKER) {
            try {
                scriptDirectory = new URL(".", _scriptName).href
            } catch {}
            if (ENVIRONMENT_IS_WORKER) readBinary = url => {
                var xhr = new XMLHttpRequest;
                xhr.open("GET", url, false);
                xhr.responseType = "arraybuffer";
                xhr.send(null);
                return new Uint8Array(xhr.response)
            };
            readAsync = async url => {
                var response = await fetch(url, {
                    credentials: "same-origin"
                });
                if (response.ok) return response.arrayBuffer();
                throw new Error(response.status + " : " + response.url)
            }
        }
        var out = console.log.bind(console);
        var err = console.error.bind(console);
        var ABORT = false;
        var EXITSTATUS;
        var isFileURI = filename => filename.startsWith("file://");
        var runtimeInitialized = false;

        function getMemoryBuffer() {
            return wasmMemory.buffer
        }

        function updateMemoryViews() {
            if (HEAP8?.buffer?.resizable) return;
            var b = getMemoryBuffer();
            HEAP8 = new Int8Array(b);
            HEAP16 = new Int16Array(b);
            Module["HEAPU8"] = HEAPU8 = new Uint8Array(b);
            Module["HEAP32"] = HEAP32 = new Int32Array(b);
            HEAPU32 = new Uint32Array(b);
            Module["HEAPF64"] = new Float64Array(b);
            HEAP64 = new BigInt64Array(b)
        }

        function preRun() {
            var preRun = Module["preRun"];
            if (preRun) {
                if (typeof preRun === "function") preRun = [preRun];
                onPreRuns.push(...preRun)
            }
            callRuntimeCallbacks(onPreRuns)
        }

        function initRuntime() {
            runtimeInitialized = true;
            wasmExports["__wasm_call_ctors"]()
        }

        function postRun() {
            var postRun = Module["postRun"];
            if (postRun) {
                if (typeof postRun === "function") postRun = [postRun];
                onPostRuns.push(...postRun)
            }
            callRuntimeCallbacks(onPostRuns)
        }

        function abort(what) {
            Module["onAbort"]?.(what);
            what = `Aborted(${what})`;
            err(what);
            ABORT = true;
            what += ". Build with -sASSERTIONS for more info.";
            if (runtimeInitialized) ___trap();
            throw new WebAssembly.RuntimeError(what)
        }
        var wasmBinaryFile;

        function findWasmBinary() {
            return locateFile("./duckdb-base.wasm")
        }

        function getBinarySync(file) {
            if (readBinary) return readBinary(file);
            throw "both async and sync fetching of the wasm failed"
        }
        async function getWasmBinary(binaryFile) {
            if (true) try {
                var response = await readAsync(binaryFile);
                return new Uint8Array(response)
            } catch {}
            return getBinarySync(binaryFile)
        }
        async function instantiateArrayBuffer(binaryFile, imports) {
            try {
                var binary = await getWasmBinary(binaryFile);
                var instance = await WebAssembly.instantiate(binary, imports);
                return instance
            } catch (reason) {
                err(`failed to asynchronously prepare wasm: ${reason}`);
                abort(reason)
            }
        }
        async function instantiateAsync(binary, binaryFile, imports) {
            if (!binary && !ENVIRONMENT_IS_NODE) try {
                var response = fetch(binaryFile, {
                    credentials: "same-origin"
                });
                var instantiationResult = await WebAssembly.instantiateStreaming(response, imports);
                return instantiationResult
            } catch (reason) {
                err(`wasm streaming compile failed: ${reason}`);
                err("falling back to ArrayBuffer instantiation")
            }
            return instantiateArrayBuffer(binaryFile, imports)
        }

        function getWasmImports() {
            Asyncify.instrumentWasmImports(wasmImports);
            var imports = {
                env: wasmImports,
                wasi_snapshot_preview1: wasmImports
            };
            return imports
        }
        class ExitStatus {
            name = "ExitStatus";
            constructor(status) {
                this.message = `Program terminated with exit(${status})`;
                this.status = status
            }
        }
        var HEAP8;
        var callRuntimeCallbacks = callbacks => {
            while (callbacks.length > 0) callbacks.shift()(Module)
        };
        var onPostRuns = [];
        var onPreRuns = [];
        var noExitRuntime = true;
        var UTF8Decoder = new TextDecoder;
        var findStringEnd = (heapOrArray, idx, maxBytesToRead, ignoreNul) => {
            var maxIdx = idx + maxBytesToRead;
            if (ignoreNul) return maxIdx;
            while (heapOrArray[idx] && !(idx >= maxIdx)) ++idx;
            return idx
        };
        var HEAPU8;
        var UTF8ToString = (ptr, maxBytesToRead, ignoreNul) => {
            ptr >>>= 0;
            if (!ptr) return "";
            var end = findStringEnd(HEAPU8, ptr, maxBytesToRead, ignoreNul);
            return UTF8Decoder.decode(HEAPU8.subarray(ptr >>> 0, end >>> 0))
        };
        var bigintToI53Checked = num => num < -9007199254740992 || num > 9007199254740992 ? NaN : Number(num);
        var wasmTableMirror = [];
        var getWasmTableEntry = funcPtr => {
            var func = wasmTableMirror[funcPtr];
            if (!func) {
                wasmTableMirror[funcPtr] = func = wasmTable.get(funcPtr);
                if (Asyncify.isAsyncExport(func)) wasmTableMirror[funcPtr] = func = Asyncify.makeAsyncFunction(func)
            }
            return func
        };
        var SYSCALLS = {
            varargs: void 0,
            getStr(ptr) {
                var ret = UTF8ToString(ptr);
                return ret
            }
        };
        var runtimeKeepaliveCounter = 0;

        function __emval_create_invoker() {
            abort("missing function: _emval_create_invoker")
        }
        __emval_create_invoker.stub = true;

        function __emval_decref() {
            abort("missing function: _emval_decref")
        }
        __emval_decref.stub = true;

        function __emval_get_global() {
            abort("missing function: _emval_get_global")
        }
        __emval_get_global.stub = true;

        function __emval_invoke() {
            abort("missing function: _emval_invoke")
        }
        __emval_invoke.stub = true;

        function __emval_run_destructors() {
            abort("missing function: _emval_run_destructors")
        }
        __emval_run_destructors.stub = true;
        var stringToUTF8Array = (str, heap, outIdx, maxBytesToWrite) => {
            outIdx >>>= 0;
            if (!(maxBytesToWrite > 0)) return 0;
            var startIdx = outIdx;
            var endIdx = outIdx + maxBytesToWrite - 1;
            for (var i = 0; i < str.length; ++i) {
                var u = str.codePointAt(i);
                if (u <= 127) {
                    if (outIdx >= endIdx) break;
                    heap[outIdx++ >>> 0] = u
                } else if (u <= 2047) {
                    if (outIdx + 1 >= endIdx) break;
                    heap[outIdx++ >>> 0] = 192 | u >> 6;
                    heap[outIdx++ >>> 0] = 128 | u & 63
                } else if (u <= 65535) {
                    if (outIdx + 2 >= endIdx) break;
                    heap[outIdx++ >>> 0] = 224 | u >> 12;
                    heap[outIdx++ >>> 0] = 128 | u >> 6 & 63;
                    heap[outIdx++ >>> 0] = 128 | u & 63
                } else {
                    if (outIdx + 3 >= endIdx) break;
                    heap[outIdx++ >>> 0] = 240 | u >> 18;
                    heap[outIdx++ >>> 0] = 128 | u >> 12 & 63;
                    heap[outIdx++ >>> 0] = 128 | u >> 6 & 63;
                    heap[outIdx++ >>> 0] = 128 | u & 63;
                    i++
                }
            }
            heap[outIdx >>> 0] = 0;
            return outIdx - startIdx
        };
        var stringToUTF8 = (str, outPtr, maxBytesToWrite) => stringToUTF8Array(str, HEAPU8, outPtr, maxBytesToWrite);
        var HEAP32;
        var HEAPU32;
        var _emscripten_get_now = () => performance.now();
        var _emscripten_date_now = () => Date.now();
        var checkWasiClock = clock_id => clock_id >= 0 && clock_id <= 3;
        var HEAP64;
        var getHeapMax = () => 4294901760;
        var alignMemory = (size, alignment) => Math.ceil(size / alignment) * alignment;
        var growMemory = size => {
            var oldHeapSize = wasmMemory.buffer.byteLength;
            var pages = (size - oldHeapSize + 65535) / 65536 | 0;
            try {
                wasmMemory.grow(pages);
                updateMemoryViews();
                return 1
            } catch (e) {}
        };
        var ENV = {};
        var getExecutableName = () => thisProgram;
        var getEnvStrings = () => {
            if (!getEnvStrings.strings) {
                var lang = (globalThis.navigator?.language ?? "C").replace("-", "_") + ".UTF-8";
                var env = {
                    USER: "web_user",
                    LOGNAME: "web_user",
                    PATH: "/",
                    PWD: "/",
                    HOME: "/home/web_user",
                    LANG: lang,
                    _: getExecutableName()
                };
                for (var x in ENV)
                    if (ENV[x] === void 0) delete env[x];
                    else env[x] = ENV[x];
                var strings = [];
                for (var x in env) strings.push(`${x}=${env[x]}`);
                getEnvStrings.strings = strings
            }
            return getEnvStrings.strings
        };
        var lengthBytesUTF8 = str => {
            var len = 0;
            for (var i = 0; i < str.length; ++i) {
                var c = str.charCodeAt(i);
                if (c <= 127) len++;
                else if (c <= 2047) len += 2;
                else if (c >= 55296 && c <= 57343) {
                    len += 4;
                    ++i
                } else len += 3
            }
            return len
        };
        var keepRuntimeAlive = () => noExitRuntime || runtimeKeepaliveCounter > 0;
        var _proc_exit = code => {
            EXITSTATUS = code;
            if (!keepRuntimeAlive()) {
                Module["onExit"]?.(code);
                ABORT = true
            }
            quit_(code, new ExitStatus(code))
        };
        var exitJS = status => {
            EXITSTATUS = status;
            _proc_exit(status)
        };
        var _exit = exitJS;
        var HEAP16;
        var printCharBuffers = [null, [],
            []
        ];
        var UTF8ArrayToString = (heapOrArray, idx = 0, maxBytesToRead, ignoreNul) => {
            idx >>>= 0;
            var endPtr = findStringEnd(heapOrArray, idx, maxBytesToRead, ignoreNul);
            return UTF8Decoder.decode(heapOrArray.buffer ? heapOrArray.subarray(idx, endPtr) : new Uint8Array(heapOrArray.slice(idx, endPtr)))
        };
        var printChar = (stream, curr) => {
            var buffer = printCharBuffers[stream];
            if (!curr || curr === 10) {
                (stream === 1 ? out : err)(UTF8ArrayToString(buffer));
                buffer.length = 0
            } else buffer.push(curr)
        };
        var initRandomFill = () => {
            if (ENVIRONMENT_IS_NODE) {
                var nodeCrypto = require("node:crypto");
                return view => (nodeCrypto.randomFillSync(view), 0)
            }
            return view => (crypto.getRandomValues(view), 0)
        };
        var randomFill = view => (randomFill = initRandomFill())(view);
        var handleException = e => {
            if (e instanceof ExitStatus || e == "unwind") return EXITSTATUS;
            quit_(1, e)
        };
        var Asyncify = {
            instrumentWasmImports(imports) {
                var importPattern = /^(invoke_.*|__asyncjs__.*)$/;
                for (let [x, original] of Object.entries(imports))
                    if (typeof original === "function") {
                        let isAsyncifyImport = original.isAsync || importPattern.test(x);
                        if (isAsyncifyImport) imports[x] = original = new WebAssembly.Suspending(original)
                    }
            },
            instrumentWasmExports(exports) {
                var exportPattern = /^(duckdb_web_query_run_async|main|__main_argc_argv)$/;
                Asyncify.asyncExports = new Set;
                var ret = {};
                for (let [x, original] of Object.entries(exports))
                    if (typeof original === "function") {
                        let isAsyncifyExport = exportPattern.test(x);
                        if (isAsyncifyExport) {
                            Asyncify.asyncExports.add(original);
                            original = Asyncify.makeAsyncFunction(original)
                        }
                        ret[x] = original
                    } else ret[x] = original;
                return ret
            },
            asyncExports: null,
            isAsyncExport(func) {
                return Asyncify.asyncExports?.has(func)
            },
            handleAsync: async startAsync => {
                try {
                    return await startAsync()
                } finally {}
            },
            handleSleep: startAsync => Asyncify.handleAsync(() => new Promise(startAsync)),
            makeAsyncFunction(original) {
                return WebAssembly.promising(original)
            }
        };
        var getCFunc = ident => {
            var func = Module["_" + ident];
            return func
        };
        var writeArrayToMemory = (array, buffer) => {
            HEAP8.set(array, buffer >>> 0)
        };
        var stackAlloc = sz => __emscripten_stack_alloc(sz);
        var stringToUTF8OnStack = str => {
            var size = lengthBytesUTF8(str) + 1;
            var ret = stackAlloc(size);
            stringToUTF8(str, ret, size);
            return ret
        };
        var stackSave = () => _emscripten_stack_get_current();
        var stackRestore = val => __emscripten_stack_restore(val);
        if (Module["noExitRuntime"]) noExitRuntime = Module["noExitRuntime"];
        if (Module["print"]) out = Module["print"];
        if (Module["printErr"]) err = Module["printErr"];
        if (Module["arguments"]) Module["arguments"];
        if (Module["thisProgram"]) thisProgram = Module["thisProgram"];
        var preInit = Module["preInit"];
        if (preInit) {
            if (typeof preInit === "function") Module["preInit"] = preInit = [preInit];
            while (preInit.length > 0) preInit.shift()()
        }
        Module["stackSave"] = stackSave;
        Module["stackRestore"] = stackRestore;
        Module["stackAlloc"] = stackAlloc;
        Module["ccall"] = (ident, returnType, argTypes, args, opts) => {
            var toC = {
                string: str => {
                    var ret = 0;
                    if (str !== null && str !== void 0 && str !== 0) ret = stringToUTF8OnStack(str);
                    return ret
                },
                array: arr => {
                    var ret = stackAlloc(arr.length);
                    writeArrayToMemory(arr, ret);
                    return ret
                }
            };

            function convertReturnValue(ret) {
                if (returnType === "string") return UTF8ToString(ret);
                if (returnType === "pointer") return ret >>> 0;
                if (returnType === "boolean") return Boolean(ret);
                return ret
            }
            var func = getCFunc(ident);
            var cArgs = [];
            var stack = 0;
            if (args)
                for (var i = 0; i < args.length; i++) {
                    var converter = toC[argTypes[i]];
                    if (converter) {
                        if (!stack) stack = stackSave();
                        cArgs[i] = converter(args[i])
                    } else cArgs[i] = args[i]
                }
            var ret = func(...cArgs);

            function onDone(ret) {
                if (stack) stackRestore(stack);
                return convertReturnValue(ret)
            }
            var asyncMode = opts?.async;
            if (asyncMode) return ret.then(onDone);
            ret = onDone(ret);
            return ret
        };
        Module["stringToUTF8"] = stringToUTF8;
        Module["lengthBytesUTF8"] = lengthBytesUTF8;
        Module["stringToUTF8"] = stringToUTF8;
        Module["lengthBytesUTF8"] = lengthBytesUTF8;
        Module["stackAlloc"] = stackAlloc;
        var _main, _malloc, ___trap, __emscripten_stack_restore, __emscripten_stack_alloc, _emscripten_stack_get_current, wasmMemory, wasmTable;

        function assignWasmExports(wasmExports) {
            _main = Module["_main"] = wasmExports["main"];
            Module["_duckdb_web_fs_glob_add_path"] = wasmExports["duckdb_web_fs_glob_add_path"];
            Module["_duckdb_web_fs_directory_add_entry"] = wasmExports["duckdb_web_fs_directory_add_entry"];
            Module["_duckdb_web_clear_response"] = wasmExports["duckdb_web_clear_response"];
            Module["_duckdb_web_fail_with"] = wasmExports["duckdb_web_fail_with"];
            Module["_duckdb_web_reset"] = wasmExports["duckdb_web_reset"];
            Module["_duckdb_web_connect"] = wasmExports["duckdb_web_connect"];
            Module["_duckdb_web_disconnect"] = wasmExports["duckdb_web_disconnect"];
            Module["_duckdb_web_flush_files"] = wasmExports["duckdb_web_flush_files"];
            Module["_duckdb_web_flush_file"] = wasmExports["duckdb_web_flush_file"];
            Module["_duckdb_web_open"] = wasmExports["duckdb_web_open"];
            Module["_duckdb_web_get_global_file_info"] = wasmExports["duckdb_web_get_global_file_info"];
            Module["_duckdb_web_collect_file_stats"] = wasmExports["duckdb_web_collect_file_stats"];
            Module["_duckdb_web_export_file_stats"] = wasmExports["duckdb_web_export_file_stats"];
            Module["_duckdb_web_fs_drop_file"] = wasmExports["duckdb_web_fs_drop_file"];
            Module["_duckdb_web_fs_drop_files"] = wasmExports["duckdb_web_fs_drop_files"];
            Module["_duckdb_web_fs_glob_file_infos"] = wasmExports["duckdb_web_fs_glob_file_infos"];
            Module["_duckdb_web_fs_get_file_info_by_id"] = wasmExports["duckdb_web_fs_get_file_info_by_id"];
            Module["_duckdb_web_fs_get_file_info_by_name"] = wasmExports["duckdb_web_fs_get_file_info_by_name"];
            Module["_duckdb_web_fs_register_file_url"] = wasmExports["duckdb_web_fs_register_file_url"];
            Module["_duckdb_web_fs_register_file_buffer"] = wasmExports["duckdb_web_fs_register_file_buffer"];
            Module["_duckdb_web_copy_file_to_buffer"] = wasmExports["duckdb_web_copy_file_to_buffer"];
            Module["_duckdb_web_copy_file_to_path"] = wasmExports["duckdb_web_copy_file_to_path"];
            Module["_duckdb_web_queries_in_flight"] = wasmExports["duckdb_web_queries_in_flight"];
            Module["_duckdb_web_get_version"] = wasmExports["duckdb_web_get_version"];
            Module["_duckdb_web_get_feature_flags"] = wasmExports["duckdb_web_get_feature_flags"];
            Module["_duckdb_web_tokenize"] = wasmExports["duckdb_web_tokenize"];
            Module["_duckdb_web_tokenize_buffer"] = wasmExports["duckdb_web_tokenize_buffer"];
            Module["_duckdb_web_udf_scalar_create"] = wasmExports["duckdb_web_udf_scalar_create"];
            Module["_duckdb_web_prepared_create"] = wasmExports["duckdb_web_prepared_create"];
            Module["_duckdb_web_prepared_create_buffer"] = wasmExports["duckdb_web_prepared_create_buffer"];
            Module["_duckdb_web_prepared_close"] = wasmExports["duckdb_web_prepared_close"];
            Module["_duckdb_web_prepared_run"] = wasmExports["duckdb_web_prepared_run"];
            Module["_duckdb_web_prepared_send"] = wasmExports["duckdb_web_prepared_send"];
            Module["_duckdb_web_query_run"] = wasmExports["duckdb_web_query_run"];
            Module["_duckdb_web_query_run_async"] = wasmExports["duckdb_web_query_run_async"];
            Module["_duckdb_web_query_run_buffer"] = wasmExports["duckdb_web_query_run_buffer"];
            Module["_duckdb_web_pending_query_start"] = wasmExports["duckdb_web_pending_query_start"];
            Module["_duckdb_web_pending_query_start_buffer"] = wasmExports["duckdb_web_pending_query_start_buffer"];
            Module["_duckdb_web_pending_query_poll"] = wasmExports["duckdb_web_pending_query_poll"];
            Module["_duckdb_web_pending_query_cancel"] = wasmExports["duckdb_web_pending_query_cancel"];
            Module["_duckdb_web_query_fetch_results"] = wasmExports["duckdb_web_query_fetch_results"];
            Module["_duckdb_web_get_tablenames"] = wasmExports["duckdb_web_get_tablenames"];
            Module["_duckdb_web_get_tablenames_buffer"] = wasmExports["duckdb_web_get_tablenames_buffer"];
            Module["_duckdb_web_quack_server_create"] = wasmExports["duckdb_web_quack_server_create"];
            Module["_duckdb_web_quack_handle"] = wasmExports["duckdb_web_quack_handle"];
            Module["_duckdb_web_quack_free"] = wasmExports["duckdb_web_quack_free"];
            Module["_duckdb_web_quack_server_destroy"] = wasmExports["duckdb_web_quack_server_destroy"];
            Module["_duckdb_web_quack_last_error"] = wasmExports["duckdb_web_quack_last_error"];
            Module["_duckdb_web_insert_arrow_from_ipc_stream"] = wasmExports["duckdb_web_insert_arrow_from_ipc_stream"];
            Module["_duckdb_web_insert_csv_from_path"] = wasmExports["duckdb_web_insert_csv_from_path"];
            Module["_duckdb_web_insert_json_from_path"] = wasmExports["duckdb_web_insert_json_from_path"];
            _malloc = Module["_malloc"] = wasmExports["malloc"];
            Module["_free"] = wasmExports["free"];
            Module["_calloc"] = wasmExports["calloc"];
            ___trap = wasmExports["__trap"];
            __emscripten_stack_restore = wasmExports["_emscripten_stack_restore"];
            __emscripten_stack_alloc = wasmExports["_emscripten_stack_alloc"];
            _emscripten_stack_get_current = wasmExports["emscripten_stack_get_current"];
            wasmMemory = Module["wasmMemory"] = wasmExports["memory"];
            wasmTable = wasmExports["__indirect_function_table"]
        }
        var wasmImports = {
            __asyncjs__duckdb_web_http_fetch: function(methodAt, urlAt, headerCount, headersAt, bodyAt, bodyLength, maySuspend) {
                if (!maySuspend) return 0;
                return (async () => {
                    const method = UTF8ToString(methodAt);
                    const url = UTF8ToString(urlAt);
                    const headers = {};
                    const headerWords = new Int32Array(wasmMemory.buffer);
                    const base = headersAt >> 2;
                    for (let i = 0; i < headerCount; i++) {
                        const name = UTF8ToString(headerWords[base + i * 2]);
                        const value = UTF8ToString(headerWords[base + i * 2 + 1]);
                        if (name === "Host") headers["X-Host-Override"] = value;
                        else if (name === "User-Agent") continue;
                        else headers[name] = value
                    }
                    const init = {
                        method,
                        headers
                    };
                    if (bodyLength > 0) init.body = new Uint8Array(wasmMemory.buffer).slice(bodyAt, bodyAt + bodyLength);
                    let response;
                    try {
                        response = await fetch(url, init)
                    } catch (e) {
                        return 0
                    }
                    const body = new Uint8Array(await response.arrayBuffer());
                    let headerText = "";
                    response.headers.forEach((value, name) => {
                        headerText += name + ": " + value + "\r\n"
                    });
                    const headerBytes = (new TextEncoder).encode(headerText);
                    const headerBlock = _malloc(headerBytes.byteLength + 8);
                    const bodyBlock = _malloc(body.byteLength + 8);
                    const heap = new Uint8Array(wasmMemory.buffer);
                    const write32 = (at, value) => {
                        heap[at >>> 0] = value & 255;
                        heap[at + 1 >>> 0] = value >> 8 & 255;
                        heap[at + 2 >>> 0] = value >> 16 & 255;
                        heap[at + 3 >>> 0] = value >> 24 & 255
                    };
                    heap.set(headerBytes, headerBlock + 8 >>> 0);
                    write32(headerBlock, response.status);
                    write32(headerBlock + 4, headerBytes.byteLength);
                    heap.set(body, bodyBlock + 8 >>> 0);
                    write32(bodyBlock, headerBlock);
                    write32(bodyBlock + 4, body.byteLength);
                    return bodyBlock
                })()
            },
            __call_sighandler: function(fp, sig) {
                fp >>>= 0;
                return getWasmTableEntry(fp)(sig)
            },
            __syscall_fcntl64: function(fd, cmd, varargs) {
                varargs >>>= 0;
                SYSCALLS.varargs = varargs;
                return 0
            },
            __syscall_fdatasync: fd => {
                SYSCALLS.getStreamFromFD(fd);
                return 0
            },
            __syscall_fstat64: function(fd, buf) {
                buf >>>= 0
            },
            __syscall_ftruncate64: function(fd, length) {
                length = bigintToI53Checked(length)
            },
            __syscall_getcwd: function(buf, size) {
                buf >>>= 0;
                size >>>= 0
            },
            __syscall_getdents64: function(fd, dirp, count) {
                dirp >>>= 0;
                count >>>= 0
            },
            __syscall_ioctl: function(fd, op, varargs) {
                varargs >>>= 0;
                SYSCALLS.varargs = varargs;
                return 0
            },
            __syscall_lstat64: function(path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            __syscall_mkdirat: function(dirfd, path) {
                path >>>= 0
            },
            __syscall_newfstatat: function(dirfd, path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            __syscall_openat: function(dirfd, path, flags, varargs) {
                path >>>= 0;
                varargs >>>= 0;
                SYSCALLS.varargs = varargs
            },
            __syscall_readlinkat: function(dirfd, path, buf, bufsize) {
                path >>>= 0;
                buf >>>= 0;
                bufsize >>>= 0
            },
            __syscall_renameat: function(olddirfd, oldpath, newdirfd, newpath) {
                oldpath >>>= 0;
                newpath >>>= 0
            },
            __syscall_rmdir: function(path) {
                path >>>= 0
            },
            __syscall_stat64: function(path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            __syscall_statfs64: function(path, size, buf) {
                path >>>= 0;
                size >>>= 0;
                buf >>>= 0
            },
            __syscall_unlinkat: function(dirfd, path) {
                path >>>= 0
            },
            _abort_js: () => abort(""),
            _emscripten_runtime_keepalive_clear: () => {
                noExitRuntime = false;
                runtimeKeepaliveCounter = 0
            },
            _emval_create_invoker: __emval_create_invoker,
            _emval_decref: __emval_decref,
            _emval_get_global: __emval_get_global,
            _emval_invoke: __emval_invoke,
            _emval_run_destructors: __emval_run_destructors,
            _mmap_js: function(len, prot, flags, fd, offset, allocated, addr) {
                len >>>= 0;
                offset = bigintToI53Checked(offset);
                allocated >>>= 0;
                addr >>>= 0;
                return -52
            },
            _msync_js: function(addr, len, prot, flags, fd, offset) {
                addr >>>= 0;
                len >>>= 0;
                offset = bigintToI53Checked(offset);
                if (isNaN(offset)) return -22;
                SYSCALLS.doMsync(addr, SYSCALLS.getStreamFromFD(fd), len, flags, offset);
                return 0
            },
            _munmap_js: function(addr, len, prot, flags, fd, offset) {
                addr >>>= 0;
                len >>>= 0;
                offset = bigintToI53Checked(offset)
            },
            _tzset_js: function(timezone, daylight, std_name, dst_name) {
                timezone >>>= 0;
                daylight >>>= 0;
                std_name >>>= 0;
                dst_name >>>= 0;
                var currentYear = (new Date).getFullYear();
                var winter = new Date(currentYear, 0, 1);
                var summer = new Date(currentYear, 6, 1);
                var winterOffset = winter.getTimezoneOffset();
                var summerOffset = summer.getTimezoneOffset();
                var stdTimezoneOffset = Math.max(winterOffset, summerOffset);
                HEAPU32[timezone >>> 2 >>> 0] = stdTimezoneOffset * 60;
                HEAP32[daylight >>> 2 >>> 0] = Number(winterOffset != summerOffset);
                var extractZone = timezoneOffset => {
                    var sign = timezoneOffset >= 0 ? "-" : "+";
                    var absOffset = Math.abs(timezoneOffset);
                    var hours = String(Math.floor(absOffset / 60)).padStart(2, "0");
                    var minutes = String(absOffset % 60).padStart(2, "0");
                    return `UTC${sign}${hours}${minutes}`
                };
                var winterName = extractZone(winterOffset);
                var summerName = extractZone(summerOffset);
                if (summerOffset < winterOffset) {
                    stringToUTF8(winterName, std_name, 17);
                    stringToUTF8(summerName, dst_name, 17)
                } else {
                    stringToUTF8(winterName, dst_name, 17);
                    stringToUTF8(summerName, std_name, 17)
                }
            },
            clock_time_get: function(clk_id, ignored_precision, ptime) {
                ignored_precision = bigintToI53Checked(ignored_precision);
                ptime >>>= 0;
                if (!checkWasiClock(clk_id)) return 28;
                var now;
                if (clk_id === 0) now = _emscripten_date_now();
                else if (1) now = _emscripten_get_now();
                else return 52;
                var nsec = Math.round(now * 1e6);
                HEAP64[ptime >>> 3 >>> 0] = BigInt(nsec);
                return 0
            },
            duckdb_web_fs_directory_create: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.createDirectory(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_directory_exists: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.checkDirectory(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_directory_list_files: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.listDirectoryEntries(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_directory_remove: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.removeDirectory(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_close: function(fileId) {
                try {
                    return globalThis.DUCKDB_RUNTIME.closeFile(Module, fileId)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_drop_file: function(fileName, fileNameLen) {
                fileName >>>= 0;
                try {
                    fileName >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.dropFile(Module, fileName, fileNameLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_exists: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.checkFile(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_move: function(from, fromLen, to, toLen) {
                from >>>= 0;
                to >>>= 0;
                try {
                    from >>>= 0;
                    to >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.moveFile(Module, from, fromLen, to, toLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_open: function(fileId, flags) {
                try {
                    return globalThis.DUCKDB_RUNTIME.openFile(Module, fileId, flags)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_read: function(fileId, buf, size, location) {
                buf >>>= 0;
                try {
                    buf >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.readFile(Module, fileId, buf, size, location)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_remove: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.removeFile(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_truncate: function(fileId, newSize) {
                try {
                    return globalThis.DUCKDB_RUNTIME.truncateFile(Module, fileId, newSize)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_file_write: function(fileId, buf, size, location) {
                buf >>>= 0;
                try {
                    buf >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.writeFile(Module, fileId, buf, size, location)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_get_default_data_protocol: function(Module) {
                try {
                    return globalThis.DUCKDB_RUNTIME.getDefaultDataProtocol(Module)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_fs_glob: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.glob(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_random_hex: function(outAt, byteCount) {
                const bytes = new Uint8Array(byteCount);
                crypto.getRandomValues(bytes);
                const hex = "0123456789abcdef";
                const heap = new Uint8Array(wasmMemory.buffer);
                for (let i = 0; i < byteCount; i++) {
                    heap[outAt + i * 2 >>> 0] = hex.charCodeAt(bytes[i] >> 4);
                    heap[outAt + i * 2 + 1 >>> 0] = hex.charCodeAt(bytes[i] & 15)
                }
                return byteCount
            },
            duckdb_web_test_platform_feature: function(feature) {
                try {
                    return globalThis.DUCKDB_RUNTIME.testPlatformFeature(Module, feature)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            duckdb_web_udf_scalar_call: function(response, funcId, descPtr, descSize, ptrsPtr, ptrsSize) {
                response >>>= 0;
                descPtr >>>= 0;
                ptrsPtr >>>= 0;
                try {
                    response >>>= 0;
                    descPtr >>>= 0;
                    ptrsPtr >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.callScalarUDF(Module, response, funcId, descPtr, descSize, ptrsPtr, ptrsSize)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            emscripten_get_heap_max: function() {
                return getHeapMax()
            },
            emscripten_get_now: _emscripten_get_now,
            emscripten_resize_heap: function(requestedSize) {
                requestedSize >>>= 0;
                var oldSize = HEAPU8.length;
                var maxHeapSize = getHeapMax();
                if (requestedSize > maxHeapSize) return false;
                for (var cutDown = 1; cutDown <= 4; cutDown *= 2) {
                    var overGrownHeapSize = oldSize * (1 + .2 / cutDown);
                    overGrownHeapSize = Math.min(overGrownHeapSize, requestedSize + 100663296);
                    var newSize = Math.min(maxHeapSize, alignMemory(Math.max(requestedSize, overGrownHeapSize), 65536));
                    var replacement = growMemory(newSize);
                    if (replacement) return true
                }
                return false
            },
            environ_get: function(__environ, environ_buf) {
                __environ >>>= 0;
                environ_buf >>>= 0;
                var bufSize = 0;
                var envp = 0;
                for (var string of getEnvStrings()) {
                    var ptr = environ_buf + bufSize;
                    HEAPU32[__environ + envp >>> 2 >>> 0] = ptr;
                    bufSize += stringToUTF8(string, ptr, 1 / 0) + 1;
                    envp += 4
                }
                return 0
            },
            environ_sizes_get: function(penviron_count, penviron_buf_size) {
                penviron_count >>>= 0;
                penviron_buf_size >>>= 0;
                var strings = getEnvStrings();
                HEAPU32[penviron_count >>> 2 >>> 0] = strings.length;
                var bufSize = 0;
                for (var string of strings) bufSize += lengthBytesUTF8(string) + 1;
                HEAPU32[penviron_buf_size >>> 2 >>> 0] = bufSize;
                return 0
            },
            exit: _exit,
            fd_close: () => 52,
            fd_fdstat_get: function(fd, pbuf) {
                pbuf >>>= 0;
                var rightsBase = 0;
                if (fd == 0) rightsBase = 2;
                else if (fd == 1 || fd == 2) rightsBase = 64;
                0;
                HEAP8[pbuf >>> 0] = 2;
                HEAP16[pbuf + 2 >>> 1 >>> 0] = 1;
                HEAP64[pbuf + 8 >>> 3 >>> 0] = BigInt(rightsBase);
                HEAP64[pbuf + 16 >>> 3 >>> 0] = BigInt(0);
                return 0
            },
            fd_pread: function(fd, iov, iovcnt, offset, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                offset = bigintToI53Checked(offset);
                pnum >>>= 0;
                return 52
            },
            fd_pwrite: function(fd, iov, iovcnt, offset, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                offset = bigintToI53Checked(offset);
                pnum >>>= 0;
                return 52
            },
            fd_read: function(fd, iov, iovcnt, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                pnum >>>= 0;
                return 52
            },
            fd_seek: function(fd, offset, whence, newOffset) {
                offset = bigintToI53Checked(offset);
                newOffset >>>= 0;
                return 70
            },
            fd_write: function(fd, iov, iovcnt, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                pnum >>>= 0;
                var num = 0;
                for (var i = 0; i < iovcnt; i++) {
                    var ptr = HEAPU32[iov >>> 2 >>> 0];
                    var len = HEAPU32[iov + 4 >>> 2 >>> 0];
                    iov += 8;
                    for (var j = 0; j < len; j++) printChar(fd, HEAPU8[ptr + j >>> 0]);
                    num += len
                }
                HEAPU32[pnum >>> 2 >>> 0] = num;
                return 0
            },
            proc_exit: _proc_exit,
            random_get: function(buffer, size) {
                buffer >>>= 0;
                size >>>= 0;
                return randomFill(HEAPU8.subarray(buffer >>> 0, buffer + size >>> 0))
            }
        };

        function applySignatureConversions(wasmExports) {
            wasmExports = Object.assign({}, wasmExports);
            var makeWrapper_pp = f => a0 => f(a0) >>> 0;
            wasmExports["malloc"] = makeWrapper_pp(wasmExports["malloc"]);
            wasmExports["calloc"] = (f => (a0, a1) => f(a0, a1) >>> 0)(wasmExports["calloc"]);
            wasmExports["_emscripten_stack_alloc"] = makeWrapper_pp(wasmExports["_emscripten_stack_alloc"]);
            wasmExports["emscripten_stack_get_current"] = (f => () => f() >>> 0)(wasmExports["emscripten_stack_get_current"]);
            return wasmExports
        }
        async function callMain() {
            var entryFunction = _main;
            try {
                var ret = entryFunction(0, 0);
                ret = await ret;
                exitJS(ret);
                return ret
            } catch (e) {
                return handleException(e)
            }
        }
        var wasmExports;
        wasmExports = await async function() {
            function receiveInstance(instance) {
                wasmExports = instance.exports;
                wasmExports = Asyncify.instrumentWasmExports(wasmExports);
                wasmExports = applySignatureConversions(wasmExports);
                assignWasmExports(wasmExports);
                updateMemoryViews();
                return wasmExports
            }
            var info = getWasmImports();
            var instantiateWasm = Module["instantiateWasm"];
            if (instantiateWasm) return new Promise(resolve => {
                instantiateWasm(info, inst => resolve(receiveInstance(inst)))
            });
            wasmBinaryFile ??= findWasmBinary();
            var result = await instantiateAsync(void 0, wasmBinaryFile, info);
            var exports = function(result) {
                return receiveInstance(result["instance"])
            }(result);
            return exports
        }();
        await async function() {
            preRun();
            var setStatus = Module["setStatus"];
            if (setStatus) {
                setStatus("Running...");
                await new Promise(resolve => setTimeout(resolve, 1));
                setTimeout(setStatus, 1, "")
            }
            if (ABORT) return;
            initRuntime();
            Module["onRuntimeInitialized"]?.();
            var noInitialRun = Module["noInitialRun"] || false;
            if (!noInitialRun) await callMain();
            postRun()
        }();;
        return Module
    }
})();
export default DuckDB;
