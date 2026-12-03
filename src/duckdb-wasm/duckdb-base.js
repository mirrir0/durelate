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
            Module["HEAPF64"] = HEAPF64 = new Float64Array(b);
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
            wasmExports["ka"]()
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
            var imports = {
                a: wasmImports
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
        var bigintToI53Checked = num => num < -9007199254740992 || num > 9007199254740992 ? NaN : Number(num);
        var getWasmTableEntry = funcPtr => wasmTable.get(funcPtr);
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
        var readEmAsmArgsArray = [];
        var HEAPF64;
        var readEmAsmArgs = (sigPtr, buf) => {
            readEmAsmArgsArray.length = 0;
            var ch;
            while (ch = HEAPU8[sigPtr++ >>> 0]) {
                var wide = ch != 105;
                wide &= ch != 112;
                buf += wide && buf % 8 ? 4 : 0;
                readEmAsmArgsArray.push(ch == 112 ? HEAPU32[buf >>> 2 >>> 0] : ch == 106 ? HEAP64[buf >>> 3 >>> 0] : ch == 105 ? HEAP32[buf >>> 2 >>> 0] : HEAPF64[buf >>> 3 >>> 0]);
                buf += wide ? 8 : 4
            }
            return readEmAsmArgsArray
        };
        var runEmAsmFunction = (code, sigPtr, argbuf) => {
            var args = readEmAsmArgs(sigPtr, argbuf);
            return ASM_CONSTS[code](...args)
        };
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
        Module["ccall"] = (ident, returnType, argTypes, args) => {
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
            ret = function(ret) {
                if (stack) stackRestore(stack);
                return convertReturnValue(ret)
            }(ret);
            return ret
        };
        Module["stringToUTF8"] = stringToUTF8;
        Module["lengthBytesUTF8"] = lengthBytesUTF8;
        Module["stringToUTF8"] = stringToUTF8;
        Module["lengthBytesUTF8"] = lengthBytesUTF8;
        Module["stackAlloc"] = stackAlloc;
        var ASM_CONSTS = {
            2636584: ($0, $1, $2, $3) => {
                var url = UTF8ToString($0);
                var H8 = new Uint8Array(wasmMemory.buffer);
                var H32 = new Int32Array(wasmMemory.buffer);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = H32[$2 / 4 + i];
                    var ptr2 = H32[$2 / 4 + i + 1];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent");
                        else if (z.toLowerCase() === "authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                try {
                    xhr.send(null)
                } catch {
                    return 0
                }
                if (xhr.status === 0) return 0;
                var uInt8Array = xhr.response;
                if (!uInt8Array) uInt8Array = new ArrayBuffer(0);
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                var properArray = new Uint8Array(uInt8Array);
                for (var iii = 0; iii < len; iii++) H8[iii + fileOnWasmHeap + 8] = properArray[iii];
                var LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap + 4);
                var headers = Uint8Array.from(Array.from(xhr.getAllResponseHeaders()).map(letter => letter.charCodeAt(0)));
                len = headers.byteLength;
                var headersOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                for (iii = 0; iii < len; iii++) H8[iii + headersOnWasmHeap + 8] = headers[iii];
                LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, headersOnWasmHeap + 4);
                var st123 = xhr.status;
                var STAT123 = new Uint8Array(4);
                STAT123[0] = st123 % 256;
                st123 -= STAT123[0];
                st123 /= 256;
                STAT123[1] = st123 % 256;
                st123 -= STAT123[1];
                st123 /= 256;
                STAT123[2] = st123 % 256;
                st123 -= STAT123[2];
                st123 /= 256;
                STAT123[3] = st123 % 256;
                H8.set(STAT123, headersOnWasmHeap + 0);
                len = headersOnWasmHeap;
                LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2639333: ($0, $1, $2, $3, $4, $5) => {
                var url = UTF8ToString($0);
                var H8 = new Uint8Array(wasmMemory.buffer);
                var H32 = new Int32Array(wasmMemory.buffer);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                var hasContentType = false;
                while (i < len * 2) {
                    var ptr1 = H32[$2 / 4 + i];
                    var ptr2 = H32[$2 / 4 + i + 1];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z.toLowerCase() === "content-type") hasContentType = true;
                        if (z === "User-Agent");
                        else if (z.toLowerCase() === "authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                if (!hasContentType) try {
                    xhr.setRequestHeader("Content-Type", "application/octet-stream")
                } catch (error) {}
                try {
                    var post_payload = new Uint8Array($5);
                    for (var iii = 0; iii < $5; iii++) post_payload[iii] = H8[iii + $4];
                    xhr.send(post_payload)
                } catch {
                    return 0
                }
                if (xhr.status === 0) return 0;
                var uInt8Array = xhr.response;
                if (!uInt8Array) uInt8Array = new ArrayBuffer(0);
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                var properArray = new Uint8Array(uInt8Array);
                for (iii = 0; iii < len; iii++) H8[iii + fileOnWasmHeap + 8] = properArray[iii];
                var LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap + 4);
                var headers = Uint8Array.from(Array.from(xhr.getAllResponseHeaders()).map(letter => letter.charCodeAt(0)));
                len = headers.byteLength;
                var headersOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                for (iii = 0; iii < len; iii++) H8[iii + headersOnWasmHeap + 8] = headers[iii];
                LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, headersOnWasmHeap + 4);
                var st123 = xhr.status;
                var STAT123 = new Uint8Array(4);
                STAT123[0] = st123 % 256;
                st123 -= STAT123[0];
                st123 /= 256;
                STAT123[1] = st123 % 256;
                st123 -= STAT123[1];
                st123 /= 256;
                STAT123[2] = st123 % 256;
                st123 -= STAT123[2];
                st123 /= 256;
                STAT123[3] = st123 % 256;
                H8.set(STAT123, headersOnWasmHeap + 0);
                len = headersOnWasmHeap;
                LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2642409: ($0, $1, $2, $3) => {
                var url = UTF8ToString($0);
                var H8 = new Uint8Array(wasmMemory.buffer);
                var H32 = new Int32Array(wasmMemory.buffer);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = H32[$2 / 4 + i];
                    var ptr2 = H32[$2 / 4 + i + 1];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent");
                        else if (z.toLowerCase() === "authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                try {
                    xhr.send(null)
                } catch {
                    return 0
                }
                if (xhr.status === 0) return 0;
                var uInt8Array = xhr.response;
                if (!uInt8Array) uInt8Array = new ArrayBuffer(0);
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                var properArray = new Uint8Array(uInt8Array);
                for (var iii = 0; iii < len; iii++) H8[iii + fileOnWasmHeap + 8] = properArray[iii];
                var LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap + 4);
                var headers = Uint8Array.from(Array.from(xhr.getAllResponseHeaders()).map(letter => letter.charCodeAt(0)));
                len = headers.byteLength;
                var headersOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                for (iii = 0; iii < len; iii++) H8[iii + headersOnWasmHeap + 8] = headers[iii];
                LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, headersOnWasmHeap + 4);
                var st123 = xhr.status;
                var STAT123 = new Uint8Array(4);
                STAT123[0] = st123 % 256;
                st123 -= STAT123[0];
                st123 /= 256;
                STAT123[1] = st123 % 256;
                st123 -= STAT123[1];
                st123 /= 256;
                STAT123[2] = st123 % 256;
                st123 -= STAT123[2];
                st123 /= 256;
                STAT123[3] = st123 % 256;
                H8.set(STAT123, headersOnWasmHeap + 0);
                len = headersOnWasmHeap;
                LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2645158: ($0, $1, $2, $3) => {
                var url = UTF8ToString($0);
                var H8 = new Uint8Array(wasmMemory.buffer);
                var H32 = new Int32Array(wasmMemory.buffer);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = H32[$2 / 4 + i];
                    var ptr2 = H32[$2 / 4 + i + 1];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent");
                        else if (z.toLowerCase() === "authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                try {
                    xhr.send(null)
                } catch {
                    return 0
                }
                if (xhr.status === 0) return 0;
                var uInt8Array = xhr.response;
                if (!uInt8Array) uInt8Array = new ArrayBuffer(0);
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                var properArray = new Uint8Array(uInt8Array);
                for (var iii = 0; iii < len; iii++) H8[iii + fileOnWasmHeap + 8] = properArray[iii];
                var LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap + 4);
                var st123 = xhr.status;
                var STAT123 = new Uint8Array(4);
                STAT123[0] = st123 % 256;
                st123 -= STAT123[0];
                st123 /= 256;
                STAT123[1] = st123 % 256;
                st123 -= STAT123[1];
                st123 /= 256;
                STAT123[2] = st123 % 256;
                st123 -= STAT123[2];
                st123 /= 256;
                STAT123[3] = st123 % 256;
                H8.set(STAT123, fileOnWasmHeap + 0);
                return fileOnWasmHeap
            },
            2647024: ($0, $1, $2, $3, $4, $5) => {
                var url = UTF8ToString($0);
                var H8 = new Uint8Array(wasmMemory.buffer);
                var H32 = new Int32Array(wasmMemory.buffer);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = H32[$2 / 4 + i];
                    var ptr2 = H32[$2 / 4 + i + 1];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent");
                        else if (z.toLowerCase() === "authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                try {
                    var post_payload = new Uint8Array($5);
                    for (var iii = 0; iii < $5; iii++) post_payload[iii] = H8[iii + $4];
                    xhr.send(post_payload)
                } catch {
                    return 0
                }
                if (xhr.status === 0) return 0;
                var uInt8Array = xhr.response;
                if (!uInt8Array) uInt8Array = new ArrayBuffer(0);
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 8);
                H8 = new Uint8Array(wasmMemory.buffer);
                var properArray = new Uint8Array(uInt8Array);
                for (iii = 0; iii < len; iii++) H8[iii + fileOnWasmHeap + 8] = properArray[iii];
                var LEN123 = new Uint8Array(4);
                LEN123[0] = len % 256;
                len -= LEN123[0];
                len /= 256;
                LEN123[1] = len % 256;
                len -= LEN123[1];
                len /= 256;
                LEN123[2] = len % 256;
                len -= LEN123[2];
                len /= 256;
                LEN123[3] = len % 256;
                len -= LEN123[3];
                len /= 256;
                H8.set(LEN123, fileOnWasmHeap + 4);
                var st123 = xhr.status;
                var STAT123 = new Uint8Array(4);
                STAT123[0] = st123 % 256;
                st123 -= STAT123[0];
                st123 /= 256;
                STAT123[1] = st123 % 256;
                st123 -= STAT123[1];
                st123 /= 256;
                STAT123[2] = st123 % 256;
                st123 -= STAT123[2];
                st123 /= 256;
                STAT123[3] = st123 % 256;
                H8.set(STAT123, fileOnWasmHeap + 0);
                return fileOnWasmHeap
            }
        };
        var _main, _malloc, ___trap, __emscripten_stack_restore, __emscripten_stack_alloc, _emscripten_stack_get_current, wasmMemory, wasmTable;

        function assignWasmExports(wasmExports) {
            _main = Module["_main"] = wasmExports["la"];
            Module["_duckdb_web_fs_glob_add_path"] = wasmExports["na"];
            Module["_duckdb_web_fs_directory_add_entry"] = wasmExports["oa"];
            Module["_duckdb_web_clear_response"] = wasmExports["pa"];
            Module["_duckdb_web_fail_with"] = wasmExports["qa"];
            Module["_duckdb_web_reset"] = wasmExports["ra"];
            Module["_duckdb_web_connect"] = wasmExports["sa"];
            Module["_duckdb_web_disconnect"] = wasmExports["ta"];
            Module["_duckdb_web_flush_files"] = wasmExports["ua"];
            Module["_duckdb_web_flush_file"] = wasmExports["va"];
            Module["_duckdb_web_open"] = wasmExports["wa"];
            Module["_duckdb_web_get_global_file_info"] = wasmExports["xa"];
            Module["_duckdb_web_collect_file_stats"] = wasmExports["ya"];
            Module["_duckdb_web_export_file_stats"] = wasmExports["za"];
            Module["_duckdb_web_fs_drop_file"] = wasmExports["Aa"];
            Module["_duckdb_web_fs_drop_files"] = wasmExports["Ba"];
            Module["_duckdb_web_fs_glob_file_infos"] = wasmExports["Ca"];
            Module["_duckdb_web_fs_get_file_info_by_id"] = wasmExports["Da"];
            Module["_duckdb_web_fs_get_file_info_by_name"] = wasmExports["Ea"];
            Module["_duckdb_web_fs_register_file_url"] = wasmExports["Fa"];
            Module["_duckdb_web_fs_register_file_buffer"] = wasmExports["Ga"];
            Module["_duckdb_web_copy_file_to_buffer"] = wasmExports["Ha"];
            Module["_duckdb_web_copy_file_to_path"] = wasmExports["Ia"];
            Module["_duckdb_web_queries_in_flight"] = wasmExports["Ja"];
            Module["_duckdb_web_get_version"] = wasmExports["Ka"];
            Module["_duckdb_web_get_feature_flags"] = wasmExports["La"];
            Module["_duckdb_web_tokenize"] = wasmExports["Ma"];
            Module["_duckdb_web_tokenize_buffer"] = wasmExports["Na"];
            Module["_duckdb_web_udf_scalar_create"] = wasmExports["Oa"];
            Module["_duckdb_web_prepared_create"] = wasmExports["Pa"];
            Module["_duckdb_web_prepared_create_buffer"] = wasmExports["Qa"];
            Module["_duckdb_web_prepared_close"] = wasmExports["Ra"];
            Module["_duckdb_web_prepared_run"] = wasmExports["Sa"];
            Module["_duckdb_web_prepared_send"] = wasmExports["Ta"];
            Module["_duckdb_web_query_run"] = wasmExports["Ua"];
            Module["_duckdb_web_query_run_buffer"] = wasmExports["Va"];
            Module["_duckdb_web_pending_query_start"] = wasmExports["Wa"];
            Module["_duckdb_web_pending_query_start_buffer"] = wasmExports["Xa"];
            Module["_duckdb_web_pending_query_poll"] = wasmExports["Ya"];
            Module["_duckdb_web_pending_query_cancel"] = wasmExports["Za"];
            Module["_duckdb_web_query_fetch_results"] = wasmExports["_a"];
            Module["_duckdb_web_get_tablenames"] = wasmExports["$a"];
            Module["_duckdb_web_get_tablenames_buffer"] = wasmExports["ab"];
            Module["_duckdb_web_insert_arrow_from_ipc_stream"] = wasmExports["bb"];
            Module["_duckdb_web_insert_csv_from_path"] = wasmExports["cb"];
            Module["_duckdb_web_insert_json_from_path"] = wasmExports["db"];
            _malloc = Module["_malloc"] = wasmExports["eb"];
            Module["_free"] = wasmExports["fb"];
            Module["_calloc"] = wasmExports["gb"];
            ___trap = wasmExports["hb"];
            __emscripten_stack_restore = wasmExports["ib"];
            __emscripten_stack_alloc = wasmExports["jb"];
            _emscripten_stack_get_current = wasmExports["kb"];
            wasmMemory = Module["wasmMemory"] = wasmExports["ja"];
            wasmTable = wasmExports["ma"]
        }
        var wasmImports = {
            C: function(fp, sig) {
                fp >>>= 0;
                return getWasmTableEntry(fp)(sig)
            },
            b: function(fd, cmd, varargs) {
                varargs >>>= 0;
                SYSCALLS.varargs = varargs;
                return 0
            },
            N: fd => {
                SYSCALLS.getStreamFromFD(fd);
                return 0
            },
            X: function(fd, buf) {
                buf >>>= 0
            },
            Q: function(fd, length) {
                length = bigintToI53Checked(length)
            },
            Y: function(buf, size) {
                buf >>>= 0;
                size >>>= 0
            },
            O: function(fd, dirp, count) {
                dirp >>>= 0;
                count >>>= 0
            },
            m: function(fd, op, varargs) {
                varargs >>>= 0;
                SYSCALLS.varargs = varargs;
                return 0
            },
            U: function(path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            P: function(dirfd, path) {
                path >>>= 0
            },
            V: function(dirfd, path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            da: function(dirfd, path, flags, varargs) {
                path >>>= 0;
                varargs >>>= 0;
                SYSCALLS.varargs = varargs
            },
            L: function(dirfd, path, buf, bufsize) {
                path >>>= 0;
                buf >>>= 0;
                bufsize >>>= 0
            },
            M: function(olddirfd, oldpath, newdirfd, newpath) {
                oldpath >>>= 0;
                newpath >>>= 0
            },
            j: function(path) {
                path >>>= 0
            },
            W: function(path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            Z: function(path, size, buf) {
                path >>>= 0;
                size >>>= 0;
                buf >>>= 0
            },
            k: function(dirfd, path) {
                path >>>= 0
            },
            ha: () => abort(""),
            S: () => {
                noExitRuntime = false;
                runtimeKeepaliveCounter = 0
            },
            t: __emval_create_invoker,
            u: __emval_decref,
            v: __emval_get_global,
            s: __emval_invoke,
            r: __emval_run_destructors,
            _: function(len, prot, flags, fd, offset, allocated, addr) {
                len >>>= 0;
                offset = bigintToI53Checked(offset);
                allocated >>>= 0;
                addr >>>= 0;
                return -52
            },
            $: function(addr, len, prot, flags, fd, offset) {
                addr >>>= 0;
                len >>>= 0;
                offset = bigintToI53Checked(offset);
                if (isNaN(offset)) return -22;
                SYSCALLS.doMsync(addr, SYSCALLS.getStreamFromFD(fd), len, flags, offset);
                return 0
            },
            aa: function(addr, len, prot, flags, fd, offset) {
                addr >>>= 0;
                len >>>= 0;
                offset = bigintToI53Checked(offset)
            },
            ga: function(timezone, daylight, std_name, dst_name) {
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
            o: function(clk_id, ignored_precision, ptime) {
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
            E: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.createDirectory(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            F: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.checkDirectory(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            B: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.listDirectoryEntries(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            D: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.removeDirectory(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            f: function(fileId) {
                try {
                    return globalThis.DUCKDB_RUNTIME.closeFile(Module, fileId)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            h: function(fileName, fileNameLen) {
                fileName >>>= 0;
                try {
                    fileName >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.dropFile(Module, fileName, fileNameLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            z: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.checkFile(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            A: function(from, fromLen, to, toLen) {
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
            I: function(fileId, flags) {
                try {
                    return globalThis.DUCKDB_RUNTIME.openFile(Module, fileId, flags)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            H: function(fileId, buf, size, location) {
                buf >>>= 0;
                try {
                    buf >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.readFile(Module, fileId, buf, size, location)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            y: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.removeFile(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            G: function(fileId, newSize) {
                try {
                    return globalThis.DUCKDB_RUNTIME.truncateFile(Module, fileId, newSize)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            g: function(fileId, buf, size, location) {
                buf >>>= 0;
                try {
                    buf >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.writeFile(Module, fileId, buf, size, location)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            i: function(Module) {
                try {
                    return globalThis.DUCKDB_RUNTIME.getDefaultDataProtocol(Module)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            x: function(path, pathLen) {
                path >>>= 0;
                try {
                    path >>>= 0;
                    return globalThis.DUCKDB_RUNTIME.glob(Module, path, pathLen)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            w: function(feature) {
                try {
                    return globalThis.DUCKDB_RUNTIME.testPlatformFeature(Module, feature)
                } catch (e) {
                    if (typeof WebAssembly !== "undefined" && e instanceof WebAssembly.Exception) throw e;
                    Module.ccall("duckdb_web_fail_with", null, ["string"], [String(e && e.message || e)])
                }
            },
            q: function(response, funcId, descPtr, descSize, ptrsPtr, ptrsSize) {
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
            c: function(code, sigPtr, argbuf) {
                code >>>= 0;
                sigPtr >>>= 0;
                argbuf >>>= 0;
                return runEmAsmFunction(code, sigPtr, argbuf)
            },
            p: function() {
                return getHeapMax()
            },
            a: _emscripten_get_now,
            ia: function(requestedSize) {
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
            ea: function(__environ, environ_buf) {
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
            fa: function(penviron_count, penviron_buf_size) {
                penviron_count >>>= 0;
                penviron_buf_size >>>= 0;
                var strings = getEnvStrings();
                HEAPU32[penviron_count >>> 2 >>> 0] = strings.length;
                var bufSize = 0;
                for (var string of strings) bufSize += lengthBytesUTF8(string) + 1;
                HEAPU32[penviron_buf_size >>> 2 >>> 0] = bufSize;
                return 0
            },
            ba: _exit,
            d: () => 52,
            n: function(fd, pbuf) {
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
            T: function(fd, iov, iovcnt, offset, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                offset = bigintToI53Checked(offset);
                pnum >>>= 0;
                return 52
            },
            R: function(fd, iov, iovcnt, offset, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                offset = bigintToI53Checked(offset);
                pnum >>>= 0;
                return 52
            },
            l: function(fd, iov, iovcnt, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                pnum >>>= 0;
                return 52
            },
            ca: function(fd, offset, whence, newOffset) {
                offset = bigintToI53Checked(offset);
                newOffset >>>= 0;
                return 70
            },
            e: function(fd, iov, iovcnt, pnum) {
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
            J: _proc_exit,
            K: function(buffer, size) {
                buffer >>>= 0;
                size >>>= 0;
                return randomFill(HEAPU8.subarray(buffer >>> 0, buffer + size >>> 0))
            }
        };

        function applySignatureConversions(wasmExports) {
            wasmExports = Object.assign({}, wasmExports);
            var makeWrapper_pp = f => a0 => f(a0) >>> 0;
            wasmExports["eb"] = makeWrapper_pp(wasmExports["eb"]);
            wasmExports["gb"] = (f => (a0, a1) => f(a0, a1) >>> 0)(wasmExports["gb"]);
            wasmExports["jb"] = makeWrapper_pp(wasmExports["jb"]);
            wasmExports["kb"] = (f => () => f() >>> 0)(wasmExports["kb"]);
            return wasmExports
        }

        function callMain() {
            var entryFunction = _main;
            try {
                var ret = entryFunction(0, 0);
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
            if (!noInitialRun) callMain();
            postRun()
        }();;
        return Module
    }
})();
export default DuckDB;
