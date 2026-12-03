var DuckDB = (() => {
    var _scriptName = globalThis.document?.currentScript?.src;
    return async function(moduleArg = {}) {
        var Module = moduleArg;
        var ENVIRONMENT_IS_WEB = !!globalThis.window;
        var ENVIRONMENT_IS_WORKER = !!globalThis.WorkerGlobalScope;
        var ENVIRONMENT_IS_NODE = globalThis.process?.versions?.node && globalThis.process?.type != "renderer";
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
        class EmscriptenEH {}
        class CppException extends EmscriptenEH {
            constructor(excPtr) {
                super();
                this.excPtr = excPtr
            }
        }

        function getMemoryBuffer() {
            return wasmMemory.buffer
        }

        function updateMemoryViews() {
            if (HEAP8?.buffer?.resizable) return;
            var b = getMemoryBuffer();
            HEAP8 = new Int8Array(b);
            HEAP16 = new Int16Array(b);
            Module["HEAPU8"] = HEAPU8 = new Uint8Array(b);
            HEAPU16 = new Uint16Array(b);
            HEAP32 = new Int32Array(b);
            HEAPU32 = new Uint32Array(b);
            HEAPF64 = new Float64Array(b);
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
            0;
            wasmExports["Bh"]()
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
            throw new WebAssembly.RuntimeError(what)
        }
        var wasmBinaryFile;

        function findWasmBinary() {
            return locateFile("./duckdb-mvp.wasm")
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
        var stackRestore = val => __emscripten_stack_restore(val);
        var stackSave = () => _emscripten_stack_get_current();
        var exceptionCaught = [];
        var uncaughtExceptionCount = 0;
        var HEAPU32;
        class ExceptionInfo {
            constructor(excPtr) {
                this.excPtr = excPtr;
                this.ptr = excPtr - 24
            }
            set_type(type) {
                HEAPU32[this.ptr + 4 >>> 2 >>> 0] = type
            }
            get_type() {
                return HEAPU32[this.ptr + 4 >>> 2 >>> 0]
            }
            set_destructor(destructor) {
                HEAPU32[this.ptr + 8 >>> 2 >>> 0] = destructor
            }
            get_destructor() {
                return HEAPU32[this.ptr + 8 >>> 2 >>> 0]
            }
            set_caught(caught) {
                caught = caught ? 1 : 0;
                HEAP8[this.ptr + 12 >>> 0] = caught
            }
            get_caught() {
                return HEAP8[this.ptr + 12 >>> 0] != 0
            }
            set_rethrown(rethrown) {
                rethrown = rethrown ? 1 : 0;
                HEAP8[this.ptr + 13 >>> 0] = rethrown
            }
            get_rethrown() {
                return HEAP8[this.ptr + 13 >>> 0] != 0
            }
            init(type, destructor) {
                this.set_adjusted_ptr(0);
                this.set_type(type);
                this.set_destructor(destructor)
            }
            set_adjusted_ptr(adjustedPtr) {
                HEAPU32[this.ptr + 16 >>> 2 >>> 0] = adjustedPtr
            }
            get_adjusted_ptr() {
                return HEAPU32[this.ptr + 16 >>> 2 >>> 0]
            }
        }
        var bigintToI53Checked = num => num < -9007199254740992 || num > 9007199254740992 ? NaN : Number(num);
        var exceptionLast = null;
        var setTempRet0 = val => __emscripten_tempret_set(val);
        var findMatchingCatch = args => {
            var thrown = exceptionLast?.excPtr;
            if (!thrown) {
                setTempRet0(0);
                return 0
            }
            var info = new ExceptionInfo(thrown);
            info.set_adjusted_ptr(thrown);
            var thrownType = info.get_type();
            if (!thrownType) {
                setTempRet0(0);
                return thrown
            }
            for (var caughtType of args) {
                if (!caughtType || caughtType === thrownType) break;
                var adjusted_ptr_addr = info.ptr + 16;
                if (___cxa_can_catch(caughtType, thrownType, adjusted_ptr_addr)) {
                    setTempRet0(caughtType);
                    return thrown
                }
            }
            setTempRet0(thrownType);
            return thrown
        };
        var __Unwind_RaiseException = ex => {
            throw ex
        };
        var __Unwind_Resume = ex => {
            throw ex
        };

        function SOCKFS() {
            abort("missing function: $SOCKFS")
        }
        SOCKFS.stub = true;

        function FS() {
            abort("missing function: $FS")
        }
        FS.stub = true;
        var getSocketFromFD = fd => {
            var socket = SOCKFS.getSocket(fd);
            if (!socket) throw new FS.ErrnoError(8);
            return socket
        };
        var inetNtop4 = addr => (addr & 255) + "." + (addr >> 8 & 255) + "." + (addr >> 16 & 255) + "." + (addr >> 24 & 255);
        var inetNtop6 = ints => {
            var str = "";
            var word = 0;
            var longest = 0;
            var lastzero = 0;
            var zstart = 0;
            var len = 0;
            var i = 0;
            var parts = [ints[0] & 65535, ints[0] >> 16, ints[1] & 65535, ints[1] >> 16, ints[2] & 65535, ints[2] >> 16, ints[3] & 65535, ints[3] >> 16];
            var hasipv4 = true;
            var v4part = "";
            for (i = 0; i < 5; i++)
                if (parts[i]) {
                    hasipv4 = false;
                    break
                } if (hasipv4) {
                v4part = inetNtop4(parts[6] | parts[7] << 16);
                if (parts[5] === -1) {
                    str = "::ffff:";
                    str += v4part;
                    return str
                }
                if (!parts[5]) {
                    str = "::";
                    if (v4part === "0.0.0.0") v4part = "";
                    if (v4part === "0.0.0.1") v4part = "1";
                    str += v4part;
                    return str
                }
            }
            for (word = 0; word < 8; word++) {
                if (!parts[word]) {
                    if (word - lastzero > 1) len = 0;
                    lastzero = word;
                    len++
                }
                if (len > longest) {
                    longest = len;
                    zstart = word - longest + 1
                }
            }
            for (word = 0; word < 8; word++) {
                if (longest > 1)
                    if (!parts[word] && word >= zstart && word < zstart + longest) {
                        if (word === zstart) {
                            str += ":";
                            if (!zstart) str += ":"
                        }
                        continue
                    } str += Number(_ntohs(parts[word] & 65535)).toString(16);
                str += word < 7 ? ":" : ""
            }
            return str
        };
        var HEAP16;
        var HEAPU16;
        var HEAP32;
        var readSockaddr = (sa, salen) => {
            var family = HEAP16[sa >>> 1 >>> 0];
            var port = _ntohs(HEAPU16[sa + 2 >>> 1 >>> 0]);
            var addr;
            switch (family) {
                case 2:
                    if (salen !== 16) return {
                        errno: 28
                    };
                    addr = HEAP32[sa + 4 >>> 2 >>> 0];
                    addr = inetNtop4(addr);
                    break;
                case 10:
                    if (salen !== 28) return {
                        errno: 28
                    };
                    addr = [HEAP32[sa + 8 >>> 2 >>> 0], HEAP32[sa + 12 >>> 2 >>> 0], HEAP32[sa + 16 >>> 2 >>> 0], HEAP32[sa + 20 >>> 2 >>> 0]];
                    addr = inetNtop6(addr);
                    break;
                default:
                    return {
                        errno: 5
                    }
            }
            return {
                family,
                addr,
                port
            }
        };
        var inetPton4 = str => {
            var b = str.split(".");
            for (var i = 0; i < 4; i++) {
                var tmp = Number(b[i]);
                if (isNaN(tmp)) return null;
                b[i] = tmp
            }
            return (b[0] | b[1] << 8 | b[2] << 16 | b[3] << 24) >>> 0
        };
        var inetPton6 = str => {
            var words;
            var w, offset, z;
            var parts = [];
            if (!/^((?=.*::)(?!.*::.+::)(::)?([\dA-F]{1,4}:(:|\b)|){5}|([\dA-F]{1,4}:){6})((([\dA-F]{1,4}((?!\3)::|:\b|$))|(?!\2\3)){2}|(((2[0-4]|1\d|[1-9])?\d|25[0-5])\.?\b){4})$/i.test(str)) return null;
            if (str === "::") return [0, 0, 0, 0, 0, 0, 0, 0];
            if (str.startsWith("::")) str = str.replace("::", "Z:");
            else str = str.replace("::", ":Z:");
            if (str.indexOf(".") > 0) {
                str = str.replace(new RegExp("[.]", "g"), ":");
                words = str.split(":");
                words[words.length - 4] = Number(words[words.length - 4]) + Number(words[words.length - 3]) * 256;
                words[words.length - 3] = Number(words[words.length - 2]) + Number(words[words.length - 1]) * 256;
                words = words.slice(0, words.length - 2)
            } else words = str.split(":");
            offset = 0;
            z = 0;
            for (w = 0; w < words.length; w++)
                if (typeof words[w] === "string")
                    if (words[w] === "Z") {
                        for (z = 0; z < 8 - words.length + 1; z++) parts[w + z] = 0;
                        offset = z - 1
                    } else parts[w + offset] = _htons(parseInt(words[w], 16));
            else parts[w + offset] = words[w];
            return [parts[1] << 16 | parts[0], parts[3] << 16 | parts[2], parts[5] << 16 | parts[4], parts[7] << 16 | parts[6]]
        };
        var DNS = {
            address_map: {
                id: 1,
                addrs: {},
                names: {}
            },
            lookup_name(name) {
                var res = inetPton4(name);
                if (res !== null) return name;
                res = inetPton6(name);
                if (res !== null) return name;
                var addr;
                if (DNS.address_map.addrs[name]) addr = DNS.address_map.addrs[name];
                else {
                    var id = DNS.address_map.id++;
                    addr = "172.29." + (id & 255) + "." + (id & 65280);
                    DNS.address_map.names[addr] = name;
                    DNS.address_map.addrs[name] = addr
                }
                return addr
            },
            lookup_addr(addr) {
                if (DNS.address_map.names[addr]) return DNS.address_map.names[addr];
                return null
            }
        };
        var getSocketAddress = (addrp, addrlen) => {
            var info = readSockaddr(addrp, addrlen);
            if (info.errno) throw new FS.ErrnoError(info.errno);
            info.addr = DNS.lookup_addr(info.addr) || info.addr;
            return info
        };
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
        var zeroMemory = (ptr, size) => HEAPU8.fill(0, ptr, ptr + size);
        var writeSockaddr = (sa, family, addr, port, addrlen) => {
            switch (family) {
                case 2:
                    addr = inetPton4(DNS.lookup_name(addr));
                    zeroMemory(sa, 16);
                    if (addrlen) HEAP32[addrlen >>> 2 >>> 0] = 16;
                    HEAP16[sa >>> 1 >>> 0] = family;
                    HEAP32[sa + 4 >>> 2 >>> 0] = addr;
                    HEAP16[sa + 2 >>> 1 >>> 0] = _htons(port);
                    break;
                case 10:
                    addr = inetPton6(DNS.lookup_name(addr));
                    zeroMemory(sa, 28);
                    if (addrlen) HEAP32[addrlen >>> 2 >>> 0] = 28;
                    HEAP32[sa >>> 2 >>> 0] = family;
                    HEAP32[sa + 8 >>> 2 >>> 0] = addr[0];
                    HEAP32[sa + 12 >>> 2 >>> 0] = addr[1];
                    HEAP32[sa + 16 >>> 2 >>> 0] = addr[2];
                    HEAP32[sa + 20 >>> 2 >>> 0] = addr[3];
                    HEAP16[sa + 2 >>> 1 >>> 0] = _htons(port);
                    break;
                default:
                    return 5
            }
            return 0
        };
        var pollOne = (fd, events) => {
            var stream = FS.getStream(fd);
            if (!stream) return 32;
            var flags = stream.stream_ops?.poll?.(stream) ?? 5;
            return flags & (56 | events)
        };
        var doPollSync = (fds, nfds) => {
            var count = 0;
            for (var i = 0, pollfd = fds; i < nfds; i++, pollfd += 8) {
                var revents = pollOne(HEAP32[pollfd >>> 2 >>> 0], HEAP16[pollfd + 4 >>> 1 >>> 0]);
                if (revents) count++;
                HEAP16[pollfd + 6 >>> 1 >>> 0] = revents
            }
            return count
        };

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
        var isLeapYear = year => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
        var MONTH_DAYS_LEAP_CUMULATIVE = [0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];
        var MONTH_DAYS_REGULAR_CUMULATIVE = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
        var ydayFromDate = date => {
            var leap = isLeapYear(date.getFullYear());
            var monthDaysCumulative = leap ? MONTH_DAYS_LEAP_CUMULATIVE : MONTH_DAYS_REGULAR_CUMULATIVE;
            var yday = monthDaysCumulative[date.getMonth()] + date.getDate() - 1;
            return yday
        };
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
        var keepRuntimeAlive = () => noExitRuntime || 0 > 0;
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
        var getWasmTableEntry = funcPtr => wasmTable.get(funcPtr);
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
        Module["getTempRet0"] = () => __emscripten_tempret_get();
        Module["setTempRet0"] = setTempRet0;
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
        Module["stackAlloc"] = stackAlloc;
        var ASM_CONSTS = {
            2474157: ($0, $1, $2, $3) => {
                var url = UTF8ToString($0);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = HEAP32[$2 / 4 + i >>> 0];
                    var ptr2 = HEAP32[$2 / 4 + i + 1 >>> 0];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent") z = "X-user-agent";
                        if (z === "Authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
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
                if (xhr.status >= 400) return 0;
                var uInt8Array = xhr.response;
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 4);
                var properArray = new Uint8Array(uInt8Array);
                for (var iii = 0; iii < len; iii++) Module.HEAPU8[iii + fileOnWasmHeap + 4] = properArray[iii];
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
                Module.HEAPU8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2475564: ($0, $1, $2, $3, $4, $5) => {
                var url = UTF8ToString($0);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = HEAP32[$2 / 4 + i >>> 0];
                    var ptr2 = HEAP32[$2 / 4 + i + 1 >>> 0];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent") z = "X-user-agent";
                        if (z === "Authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                try {
                    var post_payload = new Uint8Array($5);
                    for (var iii = 0; iii < $5; iii++) post_payload[iii] = Module.HEAPU8[iii + $4];
                    xhr.send(post_payload)
                } catch {
                    return 0
                }
                if (xhr.status >= 400) return 0;
                var uInt8Array = Uint8Array.from(Array.from(xhr.getResponseHeader("Etag")).map(letter => letter.charCodeAt(0)));
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 4);
                var properArray = new Uint8Array(uInt8Array);
                for (iii = 0; iii < len; iii++) Module.HEAPU8[iii + fileOnWasmHeap + 4] = properArray[iii];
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
                Module.HEAPU8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2477184: ($0, $1, $2, $3) => {
                var url = UTF8ToString($0);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = HEAP32[$2 / 4 + i >>> 0];
                    var ptr2 = HEAP32[$2 / 4 + i + 1 >>> 0];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent") z = "X-user-agent";
                        if (z === "Authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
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
                if (xhr.status >= 400) return 0;
                var uInt8Array = xhr.response;
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 8);
                var properArray = new Uint8Array(uInt8Array);
                for (var iii = 0; iii < len; iii++) Module.HEAPU8[iii + fileOnWasmHeap + 8] = properArray[iii];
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
                Module.HEAPU8.set(LEN123, fileOnWasmHeap + 4);
                var headers = Uint8Array.from(Array.from(xhr.getAllResponseHeaders()).map(letter => letter.charCodeAt(0)));
                len = headers.byteLength;
                var headersOnWasmHeap = _malloc(len + 8);
                for (iii = 0; iii < len; iii++) Module.HEAPU8[iii + headersOnWasmHeap + 8] = headers[iii];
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
                Module.HEAPU8.set(LEN123, headersOnWasmHeap + 4);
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
                Module.HEAPU8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2479468: ($0, $1, $2, $3) => {
                var url = UTF8ToString($0);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = HEAP32[$2 / 4 + i >>> 0];
                    var ptr2 = HEAP32[$2 / 4 + i + 1 >>> 0];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent") z = "X-user-agent";
                        if (z === "Authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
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
                if (xhr.status >= 400) return 0;
                var uInt8Array = xhr.response;
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 4);
                var properArray = new Uint8Array(uInt8Array);
                for (var iii = 0; iii < len; iii++) Module.HEAPU8[iii + fileOnWasmHeap + 4] = properArray[iii];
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
                Module.HEAPU8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            },
            2480875: ($0, $1, $2, $3, $4, $5) => {
                var url = UTF8ToString($0);
                if (typeof XMLHttpRequest === "undefined") return 0;
                const xhr = new XMLHttpRequest;
                if (false) url = "https://" + url.substr(7);
                xhr.open(UTF8ToString($3), url, false);
                xhr.responseType = "arraybuffer";
                var i = 0;
                var len = $1;
                while (i < len * 2) {
                    var ptr1 = HEAP32[$2 / 4 + i >>> 0];
                    var ptr2 = HEAP32[$2 / 4 + i + 1 >>> 0];
                    try {
                        var z = encodeURI(UTF8ToString(ptr1));
                        if (z === "Host") z = "X-Host-Override";
                        if (z === "User-Agent") z = "X-user-agent";
                        if (z === "Authorization") xhr.setRequestHeader(z, UTF8ToString(ptr2));
                        else xhr.setRequestHeader(z, encodeURI(UTF8ToString(ptr2)))
                    } catch (error) {
                        console.warn("Error while performing XMLHttpRequest.setRequestHeader()", error)
                    }
                    i += 2
                }
                try {
                    var post_payload = new Uint8Array($5);
                    for (var iii = 0; iii < $5; iii++) post_payload[iii] = Module.HEAPU8[iii + $4];
                    xhr.send(post_payload)
                } catch {
                    return 0
                }
                if (xhr.status >= 400) return 0;
                var uInt8Array = xhr.response;
                len = uInt8Array.byteLength;
                var fileOnWasmHeap = _malloc(len + 4);
                var properArray = new Uint8Array(uInt8Array);
                for (iii = 0; iii < len; iii++) Module.HEAPU8[iii + fileOnWasmHeap + 4] = properArray[iii];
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
                Module.HEAPU8.set(LEN123, fileOnWasmHeap);
                return fileOnWasmHeap
            }
        };
        var _main, _htonl, _htons, _ntohs, _malloc, _setThrew, __emscripten_tempret_set, __emscripten_tempret_get, __emscripten_stack_restore, __emscripten_stack_alloc, _emscripten_stack_get_current, ___cxa_increment_exception_refcount, ___cxa_decrement_exception_refcount, ___cxa_can_catch, ___cxa_get_exception_ptr, wasmMemory, wasmTable;

        function assignWasmExports(wasmExports) {
            _main = Module["_main"] = wasmExports["Ch"];
            Module["_duckdb_web_fs_glob_add_path"] = wasmExports["Eh"];
            Module["_duckdb_web_clear_response"] = wasmExports["Fh"];
            Module["_duckdb_web_fail_with"] = wasmExports["Gh"];
            Module["_duckdb_web_reset"] = wasmExports["Hh"];
            Module["_duckdb_web_connect"] = wasmExports["Ih"];
            Module["_duckdb_web_disconnect"] = wasmExports["Jh"];
            Module["_duckdb_web_flush_files"] = wasmExports["Kh"];
            Module["_duckdb_web_flush_file"] = wasmExports["Lh"];
            Module["_duckdb_web_open"] = wasmExports["Mh"];
            Module["_duckdb_web_get_global_file_info"] = wasmExports["Nh"];
            Module["_duckdb_web_collect_file_stats"] = wasmExports["Oh"];
            Module["_duckdb_web_export_file_stats"] = wasmExports["Ph"];
            Module["_duckdb_web_fs_drop_file"] = wasmExports["Qh"];
            Module["_duckdb_web_fs_drop_files"] = wasmExports["Rh"];
            Module["_duckdb_web_fs_glob_file_infos"] = wasmExports["Sh"];
            Module["_duckdb_web_fs_get_file_info_by_id"] = wasmExports["Th"];
            Module["_duckdb_web_fs_get_file_info_by_name"] = wasmExports["Uh"];
            Module["_duckdb_web_fs_register_file_url"] = wasmExports["Vh"];
            Module["_duckdb_web_fs_register_file_buffer"] = wasmExports["Wh"];
            Module["_duckdb_web_copy_file_to_buffer"] = wasmExports["Xh"];
            Module["_duckdb_web_copy_file_to_path"] = wasmExports["Yh"];
            Module["_duckdb_web_get_version"] = wasmExports["Zh"];
            Module["_duckdb_web_get_feature_flags"] = wasmExports["_h"];
            Module["_duckdb_web_tokenize"] = wasmExports["$h"];
            Module["_duckdb_web_tokenize_buffer"] = wasmExports["ai"];
            Module["_duckdb_web_udf_scalar_create"] = wasmExports["bi"];
            Module["_duckdb_web_prepared_create"] = wasmExports["ci"];
            Module["_duckdb_web_prepared_create_buffer"] = wasmExports["di"];
            Module["_duckdb_web_prepared_close"] = wasmExports["ei"];
            Module["_duckdb_web_prepared_run"] = wasmExports["fi"];
            Module["_duckdb_web_prepared_send"] = wasmExports["gi"];
            Module["_duckdb_web_query_run"] = wasmExports["hi"];
            Module["_duckdb_web_query_run_buffer"] = wasmExports["ii"];
            Module["_duckdb_web_pending_query_start"] = wasmExports["ji"];
            Module["_duckdb_web_pending_query_start_buffer"] = wasmExports["ki"];
            Module["_duckdb_web_pending_query_poll"] = wasmExports["li"];
            Module["_duckdb_web_pending_query_cancel"] = wasmExports["mi"];
            Module["_duckdb_web_query_fetch_results"] = wasmExports["ni"];
            Module["_duckdb_web_get_tablenames"] = wasmExports["oi"];
            Module["_duckdb_web_get_tablenames_buffer"] = wasmExports["pi"];
            Module["_duckdb_web_insert_arrow_from_ipc_stream"] = wasmExports["qi"];
            Module["_duckdb_web_insert_csv_from_path"] = wasmExports["ri"];
            Module["_duckdb_web_insert_json_from_path"] = wasmExports["si"];
            _htonl = wasmExports["ti"];
            _htons = wasmExports["ui"];
            _ntohs = wasmExports["vi"];
            _malloc = Module["_malloc"] = wasmExports["wi"];
            Module["_free"] = wasmExports["xi"];
            Module["_calloc"] = wasmExports["yi"];
            _setThrew = wasmExports["zi"];
            __emscripten_tempret_set = wasmExports["Ai"];
            __emscripten_tempret_get = wasmExports["Bi"];
            __emscripten_stack_restore = wasmExports["Ci"];
            __emscripten_stack_alloc = wasmExports["Di"];
            _emscripten_stack_get_current = wasmExports["Ei"];
            ___cxa_increment_exception_refcount = wasmExports["Fi"];
            ___cxa_decrement_exception_refcount = wasmExports["Gi"];
            ___cxa_can_catch = wasmExports["Hi"];
            ___cxa_get_exception_ptr = wasmExports["Ii"];
            wasmMemory = wasmExports["Ah"];
            wasmTable = wasmExports["Dh"]
        }
        var wasmImports = {
            z: function(ptr) {
                ptr >>>= 0;
                var info = new ExceptionInfo(ptr);
                if (!info.get_caught()) {
                    info.set_caught(true);
                    uncaughtExceptionCount--
                }
                info.set_rethrown(false);
                exceptionCaught.push(info);
                return ___cxa_get_exception_ptr(ptr)
            },
            nf: function() {
                if (!exceptionCaught.length) return 0;
                var info = exceptionCaught[exceptionCaught.length - 1];
                ___cxa_increment_exception_refcount(info.excPtr);
                return info.excPtr
            },
            D: () => {
                _setThrew(0, 0);
                var info = exceptionCaught.pop();
                ___cxa_decrement_exception_refcount(info.excPtr);
                exceptionLast = null
            },
            a: function() {
                return findMatchingCatch([])
            },
            m: function(arg0) {
                arg0 >>>= 0;
                return findMatchingCatch([arg0])
            },
            ca: function(arg0, arg1) {
                arg0 >>>= 0;
                arg1 >>>= 0;
                return findMatchingCatch([arg0, arg1])
            },
            gc: function(arg0, arg1, arg2) {
                arg0 >>>= 0;
                arg1 >>>= 0;
                arg2 >>>= 0;
                return findMatchingCatch([arg0, arg1, arg2])
            },
            ee: () => {
                if (!exceptionCaught.length) abort("no exception to throw");
                var info = exceptionCaught.at(-1);
                var ptr = info.excPtr;
                info.set_rethrown(true);
                info.set_caught(false);
                uncaughtExceptionCount++;
                ___cxa_increment_exception_refcount(ptr);
                ptr = exceptionLast = new CppException(ptr);
                __Unwind_RaiseException(ptr)
            },
            ff: function(ptr) {
                ptr >>>= 0;
                if (!ptr) return;
                var info = new ExceptionInfo(ptr);
                info.set_rethrown(true);
                info.set_caught(false);
                uncaughtExceptionCount++;
                ___cxa_increment_exception_refcount(ptr);
                ptr = exceptionLast = new CppException(ptr);
                __Unwind_RaiseException(ptr)
            },
            B: function(ptr, type, destructor) {
                ptr >>>= 0;
                type >>>= 0;
                destructor >>>= 0;
                var info = new ExceptionInfo(ptr);
                info.init(type, destructor);
                ___cxa_increment_exception_refcount(ptr);
                ptr = exceptionLast = new CppException(ptr);
                uncaughtExceptionCount++;
                __Unwind_RaiseException(ptr)
            },
            Ca: () => uncaughtExceptionCount,
            c: function(ptr) {
                ptr >>>= 0;
                ptr = exceptionLast ??= new CppException(ptr);
                __Unwind_Resume(ptr)
            },
            vh: function(fd, addr, len) {
                addr >>>= 0;
                var sock = getSocketFromFD(fd);
                var info = getSocketAddress(addr, len);
                sock.sock_ops.bind(sock, info.addr, info.port);
                return 0
            },
            uh: function(fd, addr, len) {
                addr >>>= 0;
                var sock = getSocketFromFD(fd);
                var info = getSocketAddress(addr, len);
                sock.sock_ops.connect(sock, info.addr, info.port);
                return 0
            },
            cg: function(dirfd, path) {
                path >>>= 0
            },
            wb: function(fd, cmd, varargs) {
                varargs >>>= 0;
                SYSCALLS.varargs = varargs;
                return 0
            },
            bg: function(fd, buf) {
                buf >>>= 0
            },
            Xf: function(fd, length) {
                length = bigintToI53Checked(length)
            },
            dg: function(buf, size) {
                buf >>>= 0;
                size >>>= 0
            },
            Vf: function(fd, dirp, count) {
                dirp >>>= 0;
                count >>>= 0
            },
            nh: function(fd, addr, len) {
                addr >>>= 0;
                len >>>= 0;
                var sock = getSocketFromFD(fd);
                if (!sock.daddr) return -53;
                writeSockaddr(addr, sock.family, sock.daddr, sock.dport, len);
                return 0
            },
            oh: function(fd, addr, len) {
                addr >>>= 0;
                len >>>= 0;
                var sock = getSocketFromFD(fd);
                writeSockaddr(addr, sock.family, sock.saddr || "0.0.0.0", sock.sport, len);
                return 0
            },
            rh: function(fd, level, optname, optval, optlen) {
                optval >>>= 0;
                optlen >>>= 0;
                var sock = getSocketFromFD(fd);
                if (level === 1)
                    if (optname === 4) {
                        HEAP32[optval >>> 2 >>> 0] = sock.error;
                        HEAP32[optlen >>> 2 >>> 0] = 4;
                        sock.error = null;
                        return 0
                    } return -50
            },
            vd: function(fd, op, varargs) {
                varargs >>>= 0;
                SYSCALLS.varargs = varargs;
                return 0
            },
            _f: function(path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            Wf: function(dirfd, path) {
                path >>>= 0
            },
            $f: function(dirfd, path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            _d: function(dirfd, path, flags, varargs) {
                path >>>= 0;
                varargs >>>= 0;
                SYSCALLS.varargs = varargs
            },
            sh: function(fds, nfds) {
                fds >>>= 0;
                var count = doPollSync(fds, nfds);
                return count
            },
            th: function(fds, nfds) {
                fds >>>= 0;
                return doPollSync(fds, nfds)
            },
            ph: function(fd, buf, len, flags, addr, alen) {
                buf >>>= 0;
                len >>>= 0;
                addr >>>= 0;
                alen >>>= 0;
                var sock = getSocketFromFD(fd);
                var msg = sock.sock_ops.recvmsg(sock, len, flags);
                if (!msg) return 0;
                if (addr) writeSockaddr(addr, sock.family, msg.addr, msg.port, alen);
                HEAPU8.set(msg.buffer, buf >>> 0);
                return msg.buffer.byteLength
            },
            Tf: function(olddirfd, oldpath, newdirfd, newpath) {
                oldpath >>>= 0;
                newpath >>>= 0
            },
            je: function(path) {
                path >>>= 0
            },
            qh: function(fd, buf, len, flags, addr) {
                buf >>>= 0;
                len >>>= 0;
                addr >>>= 0
            },
            Wd: function(fd, level, optname, optval) {
                optval >>>= 0;
                getSocketFromFD(fd);
                return -50
            },
            xh: fd => {
                getSocketFromFD(fd);
                return -52
            },
            Ue: () => {},
            ag: function(path, buf) {
                path >>>= 0;
                buf >>>= 0
            },
            eg: function(path, size, buf) {
                path >>>= 0;
                size >>>= 0;
                buf >>>= 0
            },
            ke: function(dirfd, path) {
                path >>>= 0
            },
            zh: () => abort(""),
            bf: __emval_create_invoker,
            cf: __emval_decref,
            df: __emval_get_global,
            af: __emval_invoke,
            $e: __emval_run_destructors,
            Qf: function(time, tmPtr) {
                time = bigintToI53Checked(time);
                tmPtr >>>= 0;
                var date = new Date(time * 1e3);
                if (isNaN(date.getTime())) return 1;
                HEAP32[tmPtr >>> 2 >>> 0] = date.getSeconds();
                HEAP32[tmPtr + 4 >>> 2 >>> 0] = date.getMinutes();
                HEAP32[tmPtr + 8 >>> 2 >>> 0] = date.getHours();
                HEAP32[tmPtr + 12 >>> 2 >>> 0] = date.getDate();
                HEAP32[tmPtr + 16 >>> 2 >>> 0] = date.getMonth();
                HEAP32[tmPtr + 20 >>> 2 >>> 0] = date.getFullYear() - 1900;
                HEAP32[tmPtr + 24 >>> 2 >>> 0] = date.getDay();
                var yday = ydayFromDate(date) | 0;
                HEAP32[tmPtr + 28 >>> 2 >>> 0] = yday;
                HEAP32[tmPtr + 36 >>> 2 >>> 0] = -date.getTimezoneOffset() * 60;
                var start = new Date(date.getFullYear(), 0, 1);
                var summerOffset = new Date(date.getFullYear(), 6, 1).getTimezoneOffset();
                var winterOffset = start.getTimezoneOffset();
                var dst = (summerOffset != winterOffset && date.getTimezoneOffset() == Math.min(winterOffset, summerOffset)) | 0;
                HEAP32[tmPtr + 32 >>> 2 >>> 0] = dst;
                return 0
            },
            ng: function(timezone, daylight, std_name, dst_name) {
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
            Ye: function(clk_id, ignored_precision, ptime) {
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
            uf: function(path, pathLen) {
                path >>>= 0;
                return globalThis.DUCKDB_RUNTIME.createDirectory(Module, path, pathLen)
            },
            vf: function(path, pathLen) {
                path >>>= 0;
                return globalThis.DUCKDB_RUNTIME.checkDirectory(Module, path, pathLen)
            },
            sf: function(path, pathLen) {
                path >>>= 0;
                return globalThis.DUCKDB_RUNTIME.listDirectoryEntries(Module, path, pathLen)
            },
            tf: function(path, pathLen) {
                path >>>= 0;
                return globalThis.DUCKDB_RUNTIME.removeDirectory(Module, path, pathLen)
            },
            be: function(fileId) {
                return globalThis.DUCKDB_RUNTIME.closeFile(Module, fileId)
            },
            yf: function(fileName, fileNameLen) {
                fileName >>>= 0;
                return globalThis.DUCKDB_RUNTIME.dropFile(Module, fileName, fileNameLen)
            },
            qf: function(path, pathLen) {
                path >>>= 0;
                return globalThis.DUCKDB_RUNTIME.checkFile(Module, path, pathLen)
            },
            rf: function(from, fromLen, to, toLen) {
                from >>>= 0;
                to >>>= 0;
                return globalThis.DUCKDB_RUNTIME.moveFile(Module, from, fromLen, to, toLen)
            },
            xf: function(fileId, flags) {
                return globalThis.DUCKDB_RUNTIME.openFile(Module, fileId, flags)
            },
            Qc: function(fileId, buf, size, location) {
                buf >>>= 0;
                return globalThis.DUCKDB_RUNTIME.readFile(Module, fileId, buf, size, location)
            },
            wf: function(fileId, newSize) {
                return globalThis.DUCKDB_RUNTIME.truncateFile(Module, fileId, newSize)
            },
            xd: function(fileId, buf, size, location) {
                buf >>>= 0;
                return globalThis.DUCKDB_RUNTIME.writeFile(Module, fileId, buf, size, location)
            },
            zf: function(Module) {
                return globalThis.DUCKDB_RUNTIME.getDefaultDataProtocol(Module)
            },
            pf: function(path, pathLen) {
                path >>>= 0;
                return globalThis.DUCKDB_RUNTIME.glob(Module, path, pathLen)
            },
            ae: function(feature) {
                return globalThis.DUCKDB_RUNTIME.testPlatformFeature(Module, feature)
            },
            Bf: function(funcId, descPtr, descSize, ptrsPtr, ptrsSize, response) {
                funcId >>>= 0;
                descSize >>>= 0;
                ptrsSize >>>= 0;
                return globalThis.DUCKDB_RUNTIME.callScalarUDF(Module, funcId, descPtr, descSize, ptrsPtr, ptrsSize, response)
            },
            wc: function(code, sigPtr, argbuf) {
                code >>>= 0;
                sigPtr >>>= 0;
                argbuf >>>= 0;
                return runEmAsmFunction(code, sigPtr, argbuf)
            },
            Ze: function() {
                return getHeapMax()
            },
            Vd: _emscripten_get_now,
            Hf: function(requestedSize) {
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
            Mf: function(__environ, environ_buf) {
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
            Sf: function(penviron_count, penviron_buf_size) {
                penviron_count >>>= 0;
                penviron_buf_size >>>= 0;
                var strings = getEnvStrings();
                HEAPU32[penviron_count >>> 2 >>> 0] = strings.length;
                var bufSize = 0;
                for (var string of strings) bufSize += lengthBytesUTF8(string) + 1;
                HEAPU32[penviron_buf_size >>> 2 >>> 0] = bufSize;
                return 0
            },
            mh: _exit,
            rc: () => 52,
            dh: function(fd, pbuf) {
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
            Zf: function(fd, iov, iovcnt, offset, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                offset = bigintToI53Checked(offset);
                pnum >>>= 0;
                return 52
            },
            Yf: function(fd, iov, iovcnt, offset, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                offset = bigintToI53Checked(offset);
                pnum >>>= 0;
                return 52
            },
            He: function(fd, iov, iovcnt, pnum) {
                iov >>>= 0;
                iovcnt >>>= 0;
                pnum >>>= 0;
                return 52
            },
            Zg: function(fd, offset, whence, newOffset) {
                offset = bigintToI53Checked(offset);
                newOffset >>>= 0;
                return 70
            },
            Uf: () => 52,
            Ld: function(fd, iov, iovcnt, pnum) {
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
            wh: function(node, service, hint, out) {
                node >>>= 0;
                service >>>= 0;
                hint >>>= 0;
                out >>>= 0;
                var addr = 0;
                var port = 0;
                var flags = 0;
                var family = 0;
                var type = 0;
                var proto = 0;
                var ai;

                function allocaddrinfo(family, type, proto, canon, addr, port) {
                    var sa, salen, ai;
                    salen = family === 10 ? 28 : 16;
                    addr = family === 10 ? inetNtop6(addr) : inetNtop4(addr);
                    sa = _malloc(salen);
                    writeSockaddr(sa, family, addr, port);
                    ai = _malloc(32);
                    HEAP32[ai + 4 >>> 2 >>> 0] = family;
                    HEAP32[ai + 8 >>> 2 >>> 0] = type;
                    HEAP32[ai + 12 >>> 2 >>> 0] = proto;
                    HEAPU32[ai + 24 >>> 2 >>> 0] = canon;
                    HEAPU32[ai + 20 >>> 2 >>> 0] = sa;
                    if (family === 10) HEAP32[ai + 16 >>> 2 >>> 0] = 28;
                    else HEAP32[ai + 16 >>> 2 >>> 0] = 16;
                    HEAP32[ai + 28 >>> 2 >>> 0] = 0;
                    return ai
                }
                if (hint) {
                    flags = HEAP32[hint >>> 2 >>> 0];
                    family = HEAP32[hint + 4 >>> 2 >>> 0];
                    type = HEAP32[hint + 8 >>> 2 >>> 0];
                    proto = HEAP32[hint + 12 >>> 2 >>> 0]
                }
                if (type && !proto) proto = type === 2 ? 17 : 6;
                if (!type && proto) type = proto === 17 ? 2 : 1;
                if (!proto) proto = 6;
                if (!type) type = 1;
                if (!node && !service) return -2;
                if (flags & -1088) return -1;
                if (hint && HEAP32[hint >>> 2 >>> 0] & 2 && !node) return -1;
                if (flags & 32) return -2;
                if (type && type !== 1 && type !== 2) return -7;
                if (family !== 0 && family !== 2 && family !== 10) return -6;
                if (service) {
                    service = UTF8ToString(service);
                    port = parseInt(service, 10);
                    if (isNaN(port)) {
                        if (flags & 1024) return -2;
                        return -8
                    }
                }
                if (!node) {
                    if (family === 0) family = 2;
                    if (!(flags & 1))
                        if (family === 2) addr = _htonl(2130706433);
                        else addr = [0, 0, 0, _htonl(1)];
                    ai = allocaddrinfo(family, type, proto, null, addr, port);
                    HEAPU32[out >>> 2 >>> 0] = ai;
                    return 0
                }
                node = UTF8ToString(node);
                addr = inetPton4(node);
                if (addr !== null)
                    if (family === 0 || family === 2) family = 2;
                    else if (family === 10 && flags & 8) {
                    addr = [0, 0, _htonl(65535), addr];
                    family = 10
                } else return -2;
                else {
                    addr = inetPton6(node);
                    if (addr !== null)
                        if (family === 0 || family === 10) family = 10;
                        else return -2
                }
                if (addr != null) {
                    ai = allocaddrinfo(family, type, proto, node, addr, port);
                    HEAPU32[out >>> 2 >>> 0] = ai;
                    return 0
                }
                if (flags & 4) return -2;
                node = DNS.lookup_name(node);
                addr = inetPton4(node);
                if (family === 0) family = 2;
                else if (family === 10) addr = [0, 0, _htonl(65535), addr];
                ai = allocaddrinfo(family, type, proto, null, addr, port);
                HEAPU32[out >>> 2 >>> 0] = ai;
                return 0
            },
            Te: function(sa, salen, node, nodelen, serv, servlen, flags) {
                sa >>>= 0;
                node >>>= 0;
                serv >>>= 0;
                var info = readSockaddr(sa, salen);
                if (info.errno) return -6;
                var port = info.port;
                var addr = info.addr;

                function write(lookup) {
                    var overflowed = false;
                    if (node && nodelen) {
                        if (!lookup) {
                            if (flags & 8) return -2
                        } else addr = lookup;
                        var numBytesWrittenExclNull = stringToUTF8(addr, node, nodelen);
                        if (numBytesWrittenExclNull + 1 >= nodelen) overflowed = true
                    }
                    if (serv && servlen) {
                        port = "" + port;
                        numBytesWrittenExclNull = stringToUTF8(port, serv, servlen);
                        if (numBytesWrittenExclNull + 1 >= servlen) overflowed = true
                    }
                    if (overflowed) return -12;
                    return 0
                }
                if (node && nodelen && !(flags & 1)) return write(DNS.lookup_addr(addr));
                return write(null)
            },
            Ja: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Mc: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ta: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ch: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Cb: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ue: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            _b: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Bb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            lb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            pc: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            fb: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            me: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Pe: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            mb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Lb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Je: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            oc: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            sb: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            xe: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Rc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ab: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            nb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Mb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            t: function(index) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)()
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ra: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Pf: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Lf: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            qb: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Oc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Uc: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            _a: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Of: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Nf: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ab: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            d: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Fa: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ge: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ja: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            de: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ce: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            kg: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Cd: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ec: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            b: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Vb: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ce: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            g: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            eh: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            l: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            _e: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            u: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            mg: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            O: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            J: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            na: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            hb: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Yb: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Wb: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            G: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            aa: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Be: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Db: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            P: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ee: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ae: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ef: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17, a18)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ye: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Og: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            De: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Qe: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ze: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16, a17)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Gc: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ld: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Wg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Kd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Kc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            kd: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            jc: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ve: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ka: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            lc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Td: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Md: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ig: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15, a16)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            te: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            M: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Wa: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Nc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ud: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ge: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Vg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Tg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Qb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ng: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Mg: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            re: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            E: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ka: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ob: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Hc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Lg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Kg: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ac: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            jf: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ea: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Hb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            jb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Re: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            dc: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            kf: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Fb: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            v: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            A: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Aa: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ea: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            yd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Df: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            oe: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Bd: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ie: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            zb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            db: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            hh: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            C: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            eb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            se: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            We: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Qg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ag: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Za: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ne: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Nd: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            zg: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            nd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Fg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            p: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            xc: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            W: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ba: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            La: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ub: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Pd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            hd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ef: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            zd: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Zc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            kh: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ba: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            vc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Dc: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Xd: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Fe: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ig: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            jg: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            yb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            R: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Sa: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            _: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Rd: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Fc: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Zd: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            yh: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            da: function(index) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)()
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Ta: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Ua: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            n: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            X: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            za: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            wa: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            $a: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            md: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Rg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            le: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            kb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            ya: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Pa: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            uc: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Wc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Bc: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            qe: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Q: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Cg: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Nb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            oa: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            qd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            ed: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            od: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Jd: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            ga: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Y: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            kc: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            tb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Xc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Ya: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Bg: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Xb: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            lg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            fa: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            pe: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            wd: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            gb: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Zb: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            mf: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            xg: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            ih: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Cf: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            H: function(index, a1) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            rb: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            ha: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            ra: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Se: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            S: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Tb: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            Ie: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    return getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0);
                    return 0n
                }
            },
            k: function(index) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)()
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            h: function(index, a1) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Z: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ke: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Jf: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Sc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ia: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Kf: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Tc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            e: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            cd: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Af: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            f: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            td: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ad: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            bd: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            j: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            r: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            s: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            $: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            F: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Na: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            qa: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Pc: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            we: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ic: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Vc: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13, a14, a15)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            fg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Xe: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Gg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Qa: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            pg: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            gg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            wg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ve: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            yc: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ob: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ib: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            pd: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            N: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Hd: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            sd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            hg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Dd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            U: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ia: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Hg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ad: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            $g: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ah: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            xb: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            gd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            vg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            hf: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Me: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            la: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Fd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Oa: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Le: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Xa: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            $c: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            gf: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            x: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            bc: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            K: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ua: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            cb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ed: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            qg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            gh: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            fh: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            rd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ec: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            mc: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            jh: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            tc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Gf: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            L: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Pb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            $b: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ic: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            rg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            sc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Pg: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Eb: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Cc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            sg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Yg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Lc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Id: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            tg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Xg: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ug: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12, a13)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            q: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Yc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            I: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            bb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Va: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            fd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            y: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            dd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            vb: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            yg: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            If: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ib: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ub: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            va: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            fe: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Sb: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ne: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Gb: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            hc: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            jd: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            xa: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            T: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ha: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Sg: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Jg: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ga: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ud: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            of: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            id: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Eg: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11, a12)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            o: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            bh: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            i: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            pa: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            ma: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            cc: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            _g: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            nc: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            $d: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            lf: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ff: function(index, a1, a2, a3, a4, a5, a6, a7, a8) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Gd: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            he: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            _c: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            qc: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Sd: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ug: function(index, a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7, a8, a9, a10, a11)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Jc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            lh: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Oe: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            fc: function(index, a1, a2, a3, a4, a5, a6, a7) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6, a7)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            sa: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            w: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            zc: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Rb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ma: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Jb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Da: function(index, a1) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Ac: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Kb: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            pb: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Od: function(index, a1, a2, a3, a4, a5) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Qd: function(index, a1, a2, a3) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            og: function(index, a1, a2) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Yd: function(index, a1, a2, a3, a4) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            Dg: function(index, a1, a2, a3, a4, a5, a6) {
                var sp = stackSave();
                try {
                    getWasmTableEntry(index)(a1, a2, a3, a4, a5, a6)
                } catch (e) {
                    stackRestore(sp);
                    if (!(e instanceof EmscriptenEH)) throw e;
                    _setThrew(1, 0)
                }
            },
            V: function(type) {
                type >>>= 0;
                return type
            },
            Rf: function(buffer, size) {
                buffer >>>= 0;
                size >>>= 0;
                return randomFill(HEAPU8.subarray(buffer >>> 0, buffer + size >>> 0))
            }
        };

        function applySignatureConversions(wasmExports) {
            wasmExports = Object.assign({}, wasmExports);
            var makeWrapper_pp = f => a0 => f(a0) >>> 0;
            wasmExports["wi"] = makeWrapper_pp(wasmExports["wi"]);
            wasmExports["yi"] = (f => (a0, a1) => f(a0, a1) >>> 0)(wasmExports["yi"]);
            wasmExports["Di"] = makeWrapper_pp(wasmExports["Di"]);
            wasmExports["Ei"] = (f => () => f() >>> 0)(wasmExports["Ei"]);
            wasmExports["Ii"] = makeWrapper_pp(wasmExports["Ii"]);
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
if (typeof exports === "object" && typeof module === "object") {
    module.exports = DuckDB;
    module.exports.default = DuckDB
} else if (typeof define === "function" && define["amd"]) define([], () => DuckDB);
