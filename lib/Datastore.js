const uuidv4 = require("./uuid.js");
const EventEmitter = require("events");
const uuid_regex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TIMEOUT_MS = 2147483647; // Longer setTimeout delays fire after 1 ms

/**
 * Check that an optional signal looks like an AbortSignal
 *
 * @private
 * @param {AbortSignal} [signal] the signal to check.
 * @throws {TypeError} if signal is not undefined or an AbortSignal.
 */
function check_signal(signal) {
    if (signal === undefined) return;
    if (signal === null || typeof (signal.addEventListener) != "function"
        || typeof (signal.removeEventListener) != "function")
        throw TypeError("signal must be an AbortSignal");
}

/**
 * Look up an existing local value at path without invoking functions.
 *
 * @private
 * @param {object} root the local datastore object.
 * @param {string} path the dot-separated path.
 * @return {{ found: boolean, blocked: boolean, value: * }} lookup result.
 */
function get_local_value(root, path) {
    if (path === "") return { found: true, blocked: false, value: root };

    let current = root;
    for (let part of path.split(".")) {
        if (current === null || typeof (current) !== "object") {
            return { found: false, blocked: true, value: undefined };
        }
        if (!Object.prototype.hasOwnProperty.call(current, part)) {
            return { found: false, blocked: false, value: undefined };
        }
        current = current[part];
    }

    return { found: true, blocked: false, value: current };
}

const Entangld_Message = require("./Message.js");
const Subscription = require("./Subscription.js");
const { EntangldError, EntangldTimeoutError, EntangldAbortError, RPCError } = require("./error.js");
const {
    is_beneath,
    extract_from_path,
    partial_copy,
    dereferenced_copy,
    parameter_parser
} = require("./utils.js");

/**
 * Synchronized Event Store
 *
 * @extends EventEmitter
 */
class Entangld extends EventEmitter {

    constructor({
        deref_mode = false,
    }={}) {
        super();

        this._stores = new Map();
        this._namespaces = new Map();

        this._transmit = () => { };
        this._local_data = {};
        this._requests = {};
        this._subscriptions = [];

        // If this is turned on, when someone .get()s an object we will query
        // its children to see if they are functions. We will then call those
        // functions and return their values.  This should be the default
        // behavior, but it is rather expensive.  TODO
        this._deref_mode = deref_mode == undefined ? false : deref_mode;
    }

    /**
     * Get namespaces
     *
     * @readonly
     * @return {array} namespaces - an array of attached namespaces
     */
    get namespaces() {

        return Array.from(this._stores.keys());
    }

    /**
     * Get list of subscriptions associated with this object
     *
     * Note, this will include `head`, `terminal` and `pass through` subscriptions,
     * which can be checked using getter methods of the subscription object.
     *
     * @readonly
     * @return {Subscription[]} array of Subscriptions associated with this object
     */
    get subscriptions() {
        return this._subscriptions.map(v => v.static_copy());
    }

    /**
     * Get namespace for a store
     *
     * @readonly
     * @return {string} namespace for the given store
     */
    namespace(store) {

        // return this._namespaces(store);
        return this._namespaces.get(store);
    }

    /**
     * Attach a namespace and a store
     *
     * @param {string} namespace a namespace for this store.
     * @param {object} obj an object that will be sent along with "transmit"
     * callbacks when we need something from this store.
     * @throws {TypeError} if namespace/obj is null or empty.
     * @throws {EntangldError} if you try to attach to the same namespace twice.
     */
    attach(namespace, obj) {

        // Sanity checks
        if (!namespace)
            throw TypeError("You cannot attach() a null or empty namespace");

        if (!obj)
            throw TypeError("You cannot attach() a null or empty object");

        if (this._stores.has(namespace))
            throw new EntangldError("You already attach()ed that namespace");

        // Attach the store and namespace
        this._stores.set(namespace, obj);
        this._namespaces.set(obj, namespace);

        // Create an empty local node so that this attach point is visible
        this._set_local(namespace, {});

        // Find and update any subscriptions that fall beneath the new namespace
        const subscriptions = this._subscriptions.filter(
            s => s.is_beneath(namespace)
        );

        // Clean up the old entries
        this._unsubscribe(subscriptions);

        // Re-subscribe
        subscriptions.forEach(s => {
            this._subscribe(s.path, s.callback, s.upstream, s.uuid, s.every, s.signal);
        });
    }

    /**
     * Detach a namespace / obj pair.
     *
     * If you only pass a namespace or a store, it will find the missing item
     * before detaching.
     *
     * @param {string} [namespace] the namespace.
     * @param {object} [obj] the store object.
     * @return {boolean} true if the element existed and was removed.
     * @throws {EntangldError} Error will be thrown if you don't pass at least
     * one parameter.
     */
    detach(namespace, obj) {

        if (!namespace && !obj) {
            const msg = "You must specify at least one of either namespace or "
                + "object when calling detach()";
            throw new EntangldError(msg);
        }

        if (!obj) obj = this._stores.get(namespace);
        if (!namespace) namespace = this._namespaces.get(obj);

        // Detach this namespace placeholder from the local store
        this._set_local(namespace, undefined);

        return this._stores.delete(namespace)
            && this._namespaces.delete(obj);
    }

    /**
     * Abort every request waiting on a reply from an attached store
     *
     * Each one rejects with reason, and its time limit and signal listener
     * are cleared, so nothing is left to hold the process open. A reply
     * which arrives later is ignored. Attachments, subscriptions, local
     * functions which are still running and requests made afterwards are
     * not affected, so this is safe to call more than once.
     *
     * Use it when no reply can arrive any more, for example when a process
     * is shutting down or its link has closed. detach() doesn't do this: a
     * request doesn't belong to a store, and its reply can still arrive if
     * the same store is attached again.
     *
     * Future work: abort(reason, obj), to abort only the requests sent to
     * one store, for example when one of several sockets closes. Requests
     * are kept by uuid alone (see get()), and a reply is matched by its
     * uuid whichever store it came from, so each request would first need
     * to record the obj it was sent to. That obj must be the one passed to
     * attach(), not its namespace, since a namespace can be detached and
     * attached to another store while a request waits. See the README.
     *
     * @param {*} [reason] what the requests reject with. Defaults to an
     * EntangldAbortError.
     * @return {number} how many requests were aborted.
     */
    abort(reason = new EntangldAbortError()) {
        const requests = Object.values(this._requests);
        this._requests = {};

        for (const request of requests) request.reject(reason);

        return requests.length;
    }

    /**
     * Transmit
     *
     * Specify a callback to be used so we can transmit data to another store.
     * Callback will be passed (message, obj) where 'message' is an
     * Entangld_Message object and obj is the object provided by attach().
     *
     * @param {function} func the callback function.
     * @throws {TypeError} if func is not a function.
     */
    transmit(func) {
        if (typeof (func) != "function")
            throw TypeError("func must be a function");

        this._transmit = func;
    }

    /**
     * Receive
     *
     * Call this function with the data that was sent via the transmit()
     * callback.
     *
     * @param {Entangld_Message} msg the message to process.
     * @param {object} obj the attach() object where the message originted.
     *
     * @throws {ReferenceError} if event object was not provided.
     * @throws {EntangldError} if an unknown message type was received.
     */
    receive(msg, obj) {

        if (msg.type == "set" || msg.type == "push") {
            // Remote "set" request
            this.set(msg.path, msg.value, msg.type, msg.params);

        } else if (msg.type == "get") {
            // Remote "get" request
            this.get(msg.path, msg.value).then((val) => {

                const response = Entangld_Message.value(msg,val);

                this._transmit(response, obj);
            });

        } else if (msg.type == "value") {
            // Incoming value reply
            let request = this._requests[msg.uuid];
            if (request) request.resolve(msg.value);

            //Clean up request
            delete this._requests[msg.uuid];

        } else if (msg.type == "event") {
            // Incoming event
            if (obj === undefined)
                throw new ReferenceError("receive() called without object");

            // From our perspective the path is now prepended with the namespace
            msg.path = this._namespaces.get(obj) + "." + msg.path;

            // Find and dispatch any subscriptions
            let count = 0;
            for (let s of this._subscriptions) {

                if (s.matches_event_message(msg)) {

                    // Call the callback
                    s.call(msg.path, msg.value);
                    count++;
                }
            }

            // No one is listening. This may happen if an event triggers while
            // we are still unsubscribing, or if a downstream subscription gets
            // orphaned
            if (count === 0) {

                // Reply with unsubscribe request
                const response = Entangld_Message.unsubscribe(msg.uuid);
                this._transmit(response, obj);
            }

        } else if (msg.type == "subscribe") {
            // Incoming remote subscription request

            // Create a new subscription that simply transmits when triggered
            //  the "tree" from the subscribe message is scoped to be a "path"
            //  here in this datastore
            this._subscribe(msg.path, (path, val) => {
                // The "path" here is relative to this datastore, and can
                //  potentially be beneath msg.params.tree
                const response = Entangld_Message.event(path,val,msg.uuid);
                this._transmit(response, obj);
            }, obj, msg.uuid, msg.every);

        } else if (msg.type == "unsubscribe") {
            // Incoming remote unsubscribe request

            // Unsubscribe to any matching subscriptions.
            this._unsubscribe(this._subscriptions.filter(
                s => s.matches_unsubscribe_message(msg))
            );

        } else {
            // Default
            throw new EntangldError(
                "Received unknown message: " + JSON.stringify(msg));
        }
    }


    /**
     * Push an object into an array in the store.
     *
     * Convenience method for set(path, o, "push").
     *
     * @param {string} path the path to set (like "system.fan.voltage").
     * @param {object} data the object or function you want to store at path.
     * @param {number} [limit] maximum size of the array. Older entries will be
     * removed until the array size is less than or equal to limit.
     *
     * @throws {TypeError} if path is not a string.
     */
    push(path, data, limit=null) {

        this.set(path, data, "push", { limit });

    }


    /**
     * Set an object into the store
     *
     * @param {string} path the path to set (like "system.fan.voltage").
     * @param {object} data the object or function you want to store at path.
     * @param {string|object} [operation_type="set"] whether to set or push the new
     * data (push only works if the data item exists and is an array), or a params
     * object for a `"set"` operation (e.g. `{ no_republish: true }`).
     * @param {object} [params] additional parameters.
     * @param {boolean} [params.no_republish=false] if true (and operation is `"set"`),
     * skip publishing to subscriptions when the stored value is unchanged (by `Object.is`).
     *
     * @throws {TypeError} if path is not a string.
     */
    set(path, data, operation_type="set", params={}) {

        // Sanity check
        if (typeof (path) != "string")
            throw TypeError("path must be a string");

        if (typeof (operation_type) === "object" && operation_type !== null) {
            params = operation_type;
            operation_type = "set";
        }
        params = params || {};

        let [obj, , tree] = this._get_remote_object(path);

        if (obj === undefined) {
            // Set local or remote item

            // Is this going to mess with an attached store?
            for (let [namespace] of this._stores) {

                if (is_beneath(namespace, path)) {

                    const msg = `Cannot set ${path} - doing so would overwrite `
                              + `remote store attached at ${path}. `
                              + "Please detach first";
                    throw new EntangldError(msg);
                }
            }

            if (operation_type === "set" && params.no_republish) {
                const current = get_local_value(this._local_data, path);
                const unchanged = current.found
                    ? Object.is(current.value, data)
                    : (!current.blocked && data === undefined);
                if (unchanged) return;
            }

            this._set_local(path, data, operation_type, params);

            // Check subscriptions to see if we need to run an event
            for (let s of this._subscriptions) {

                // is this broken? if path="data.element" and s.path="data",
                //  then the callback will get triggered, but with the sub path,
                //  i.e. cb("data.element",data), except, the callbacks often
                //  don't check the path, so it will think it is getting a 'data'
                //  object, not a "data.path" object . . .
                if (s.is_above(path)) s.call(path, data);
            }

        } else {

            const msg = Entangld_Message.setpush({
                type : operation_type,
                tree : tree,
                value : data,
                params : params
            });

            this._transmit(msg, obj);
        }

    }


    /**
     * Set a function as an RPC in the datastore
     *
     * @param {string} path the path to set (like "system.fan.voltage").
     * @param {function} func the function you want to store at path.
     * @param {object} opts
     * @param {?string} [opts.description=null] description for the function
     * @param {?string} [opts.function_string=null] optional string of function source code to pass to parameter_parser
     *
     * @throws {TypeError} if path is not a string.
     */
    set_rpc(path, func, {description, function_string}={}) {
        // Sanity check
        if (typeof (path) != "string")
            throw TypeError("path must be a string");
        if (typeof (func) != "function")
            throw TypeError("func must be a function");

        const all_params = parameter_parser(function_string == null ? func.toString() : function_string);
        // const req_params = all_params.filter((p)=>p.includes("="))

        if (!all_params.length) all_params.push("value");

        const usage = all_params.map((p)=>`<${p}>`).join(" ");

        return this.set(path, async (params)=>{
            if (!params) return "Usage: " + usage + " : " +  (description == null ? "No description provided" : description);

            try {
                // Uncomment for requiring all params
                // if (params.length < req_params.length) throw new Error(`Invalid Parameters. (needed: ${req_params.length}, got: ${params.length})`);
                return [true, await func(...params)];
            } catch(e) {
                return [false, RPCError.serialize_local_error(e)];
            }

        });
    }

    /**
     * Set a class instance as an RPC object in the datastore
     *
     * @param {*} object The object to attach
     * @param {Array} key_description_pairs An array of key, description pairs
     * @param {object} opts
     * @param {?string} [opts.description=null] description for the function
     * @param {?string} [opts.function_string=null] optional string of function source code to pass to parameter_parser
     *
     * @throws {TypeError} if path is not a string.
     */
    set_rpc_class(obj, key_description_pairs=[], { namespace="" }={}) {
        for ( const [ key, description ] of (key_description_pairs) ) {
            this.set_rpc(
                (namespace?(namespace+"."):"")+key,
                obj[key].bind(obj),
                { description, function_string:obj[key].toString() }
            );
        }
    }

    /**
     * Call an RPC procedure in the datastore
     *
     * @param {string} path the path to query (like "system.voltage").
     * @param {Array} [args=[]] the arguments to pass to the RPC.
     * @param {object} [options]
     * @param {number} [options.timeout_ms] reject with an EntangldTimeoutError
     * if no reply arrives within this many milliseconds. This stops the wait,
     * not the RPC, which may still run. Omit to wait indefinitely.
     * @param {AbortSignal} [options.signal] reject with signal.reason when
     * this aborts. This also stops the wait, not the RPC.
     * @throws {RPCError} if the rpc call experienced an error
     * @return {Promise} promise resolving to return value of the rpc
     */
    async call_rpc(path, args=[], { timeout_ms, signal }={}) {
        return this.get(path,args,{ timeout_ms, signal }).then((args) => {
            if ( !Array.isArray(args) || args.length != 2) throw new EntangldError(`Endpoint is not configured for RPC: '${path}'`);
            if (args[0] === false) throw RPCError.from_remote_error(args[1]);
            if ( typeof(args[0]) == "string" ) return args[0];
            return args[1];
        });
    }

    /**
     * Get the remote store in a path
     *
     * If path contains a remote store, return the object as well as the
     * relative path to the remote store
     *
     * Example: let A,B be stores. If A.attach("some.path.to.B", B) then
     * _get_remote_object("some.path.to.B.data") will return
     * [B, "some.path.to.B", "data"] and _get_remote_object("nonexistent.path")
     * will return [undefined, undefined, path]
     *
     * @private
     * @param {string} path the path to investigate.
     *
     * @return {array<object, string, string>} array whose elements are
     * [obj, namespace, relative path below store].  If no store is found,
     * return value is [undefined, undefined, path].
     */
    _get_remote_object(path) {

        // We don't know what part of path might be a store key.  So we need to
        // get all store keys and search (vs .get)
        for (let [namespace, obj] of this._stores) {

            if (is_beneath(path, namespace)) {

                // Exact match means path is the root of the attached store
                if (path.length == namespace.length) {

                    return [obj, namespace, ""];
                }

                // Path is longer than namespace. Make sure we match to a period
                if (path.substr(namespace.length, 1) == ".") {

                    path = path.substr(namespace.length + 1);
                    return [obj, namespace, path];
                }
            }
        }

        // Default: we did not find a store
        return [undefined, undefined, path];
    }

    /**
     * Get an object from the store.
     *
     * Note: using max_depth, especially large max_depth, involves a lot of
     * recursion and may be expensive.
     *
     * @param {string} path the path to query (like "system.voltage").
     * @param {object} [params] the parameters to be passed to the remote
     * function (RPC) or the maximum depth of the returned object (normal mode).
     * @param {object} [options]
     * @param {number} [options.timeout_ms] reject with an EntangldTimeoutError
     * if no value arrives within this many milliseconds. Applies to remote
     * paths and to local functions. It is never sent to a remote store. Omit
     * to wait indefinitely.
     * @param {AbortSignal} [options.signal] reject with signal.reason when
     * this aborts. If it has already aborted, nothing is sent and no function
     * is called. This only stops the wait, not any work a remote store or
     * local function has started.
     *
     * @throws {TypeError} if path is not a string, timeout_ms is not a
     * positive number of at most 2147483647, or signal is not an AbortSignal.
     * @return {Promise} promise resolving to the object at that path.
     */
    get(path, params, { timeout_ms, signal }={}) {
        // Sanity check
        if (typeof (path) != "string")
            throw TypeError("path must be a string");
        if (timeout_ms !== undefined
            && !(Number.isFinite(timeout_ms) && timeout_ms > 0 && timeout_ms <= MAX_TIMEOUT_MS))
            throw TypeError(`timeout_ms must be a positive number of at most ${MAX_TIMEOUT_MS}`);
        check_signal(signal);

        if (signal !== undefined && signal.aborted)
            return Promise.reject(signal.reason);

        // If an attach()ed store path masks (matches but is shorter than) the
        // path, we are returning that store
        let [obj, , tree] = this._get_remote_object(path);

        // If object is undefined, we are getting a local item
        if (obj === undefined) {

            // Get a reference to the object
            let [data, remaining_path] = extract_from_path(
                this._local_data, path);

            // If it is a function, call it
            if (typeof (data) == "function") {

                let result = data(params);

                // Get a promise resolving to the result
                let p = (result && result.constructor && result.constructor.name
                    && result.constructor.name == "Promise") ?
                    result : new Promise((res) => res(result));

                return this._with_limits(p, path, { timeout_ms, signal }).then((val) => {

                    // If we have a remaining path, try to navigate it before
                    // returning
                    [data, remaining_path] = extract_from_path(
                        val, remaining_path);

                    return Promise.resolve(
                        (remaining_path === "")? data : undefined);
                });
            }

            // Path does not point to function.  So use params as a max depth
            // and return a Promise resolving to a dereferenced partial copy
            if (typeof (params) == "number") {

                if (this._deref_mode) {

                    return dereferenced_copy(partial_copy(data, params));
                } else {

                    return new Promise(
                        (res) => res(partial_copy(data, params)));
                }
            }

            // Default: return a promise resolving to the entire object as-is
            if (this._deref_mode) {

                return dereferenced_copy(data);

            } else {

                return new Promise((res) => res(data));
            }
        }

        // Request the data from the remote store
        const msg = Entangld_Message.get(tree, params);

        const reply = new Promise((resolve, reject) => {
            this._requests[msg.uuid] = { resolve, reject };
            this._transmit(msg, obj);
        });

        return this._with_limits(reply, path, { timeout_ms, signal }, () => {
            delete this._requests[msg.uuid];
        });
    }

    /**
     * Reject if a promise does not settle in time, or a signal aborts first
     *
     * @private
     * @param {Promise} promise the promise to wait on.
     * @param {string} path the path being read, for the timeout error.
     * @param {object} limits
     * @param {number} [limits.timeout_ms] the time limit.
     * @param {AbortSignal} [limits.signal] the signal to watch.
     * @param {function} [on_limit] cleanup to run if a limit is reached.
     *
     * @return {Promise} the original promise if there are no limits, otherwise
     * a promise which settles as the original does, or rejects when a limit
     * is reached.
     */
    _with_limits(promise, path, { timeout_ms, signal }, on_limit = () => { }) {

        if (timeout_ms === undefined && signal === undefined) return promise;

        let timer;
        let on_abort;

        const stop = () => {
            clearTimeout(timer);
            if (signal !== undefined) signal.removeEventListener("abort", on_abort);
        };

        const limit = new Promise((_, reject) => {
            const give_up = (err) => {
                stop();
                on_limit();
                reject(err);
            };

            if (timeout_ms !== undefined) {
                timer = setTimeout(() => {
                    give_up(new EntangldTimeoutError(path, timeout_ms));
                }, timeout_ms);
            }

            if (signal !== undefined) {
                on_abort = () => give_up(signal.reason);
                signal.addEventListener("abort", on_abort);
            }
        });

        promise.then(stop, stop);

        return Promise.race([promise, limit]);
    }

    /**
     * Subscribe to change events for a path
     *
     * If objects at or below this path change, you will get a callback
     *
     * Subscriptions to keys within attach()ed stores are remote subscriptions.
     * If several stores are attached in some kind of arrangement, a given key
     * may actually traverse multiple stores!  Since each store only knows its
     * immediate neighbors - and has no introspection into those neighbors - each
     * store is only able to keeps track of the neighbor on each side with
     * respect to a particular path and has no knowledge of the eventual
     * endpoints.  This means that subscribing across several datstores is accomplished
     * by daisy-chaining 2-way subscriptions across each datastore interface.
     *
     * For example, let's suppose capital letters represent Entangld stores and
     * lowercase letters are actual objects.  Then  the path "A.B.c.d.E.F.g.h"
     * will represent a subscription that traverses four Entangld stores.
     * From the point of view of a store in the middle - say, E - the "upstream"
     * is B and the "downstream" is F.
     *
     * Each store involved keeps track of any subscriptions with which it is
     * involved.  It tracks the upstream and downstream, and the uuid of the
     * subscription.  The uuid is the same across all stores for a given
     * subscription.  For a particular store, the upstream is null if it is the
     * original link in the chain (called the `head`), and the downstream is
     * null if this store owns the endpoint value (called the `tail`). Any
     * subscription which is not the head of a chain is called a `pass through`
     * subscription, because it exist only to pass `event` messages back up the
     * chain to the head (where the user-provided callback function exists).
     * subscriptions can be checked to see if they are `pass through` type via
     * the getter `sub.is_pass_through`.
     *
     * @param {string} path the path to watch.  Use of '*' is allowed as a wildcard (e.g. "system.*")
     * @param {function} func the callback - will be of the form (path, value).
     * @param {number|null|object} [options=null] an options object, or the value of options.every.
     * @param {number|null} [options.every=null] the number of `set` messages to wait before calling callback
     * @param {AbortSignal} [options.signal] unsubscribe when this aborts. If it
     * has already aborted, no subscription is created. The uuid is still
     * returned, as it would be for a subscription which has since ended.
     * Calling unsubscribe() after an abort throws, see unsubscribe().
     *
     * @throws {TypeError} if path is not a string, or signal is not an AbortSignal.
     * @return {uuidv4} - the uuid of the subscription
     */
    subscribe(path, func, options = null) {

        const is_object = typeof (options) == "object" && options !== null;
        const { every = null, signal } = is_object ? options : { every: options };

        check_signal(signal);

        return this._subscribe(path, func, null, null, every, signal);
    }

    /**
     * Create a subscription
     *
     * This is an internal function that allows us to specify the new
     * subscription's upstream and UUID.
     *
     * @private
     * @param {string} path the path to watch.
     * @param {function} func the callback - will be of the form (path, value).
     * @param {(Entangld|null)} [upstream=null] the Engangld next upstream in the path.
     * @param {(uuidv4|null)} [uuid=null] the UUID to use for this subscription.
     * @param {number|null} [every=null] the number of `set` messages to wait before calling callback
     * @param {AbortSignal} [signal] unsubscribe when this aborts.
     *
     * @emits {str} subscription - when this datastore is the terminal datastore of a
     *                             subscription request, this datastore emits the path
     *                             and uuid.
     * @throws {TypeError} if path is not a string.
     * @return {uuidv4} - the uuid of the subscription
     */
    _subscribe(path, func, upstream = null, uuid = null, every = null, signal = undefined) {


        // Supply a UUID if none provided
        uuid = uuid || uuidv4();


        // Sanity check
        if (typeof (path) != "string")
            throw TypeError("path must be a string");

        if (signal !== undefined && signal.aborted) return uuid;

        let [obj, /*namespace*/, tree] = this._get_remote_object(path);

        // Create the subscription object
        let new_sub = new Subscription({
            path : path,
            downstream : obj,
            upstream : upstream,
            uuid : uuid,
            callback : func,
            every : every
        });
        // Filter out any residual subscriptions
        // Note, residual subscriptions should only exist if a remote datastore (connected via a
        // socket, or something like that) re-attaches this datastore after the connection between
        // the two was uncerimonally destroyed, otherwise the internal clean up of the attach
        // should have propegated down to prevent this.
        // Note, this should still allow circular references, since "match_subscriptions" requires
        // both the uuid and path to match
        this._subscriptions = this._subscriptions.filter(sub => !new_sub.matches_subscription(sub));

        // Add the new subscription here
        this._subscriptions.push(new_sub);

        if (signal !== undefined) {
            new_sub.watch_signal(signal, () => {
                // Unlike unsubscribe(), finding nothing here isn't an error
                this._unsubscribe(this._subscriptions.filter(
                    s => s.matches_uuid(uuid) && !s.is_pass_through
                ));
            });
        }

        // Commission any subscribes downstream, if this is a remote subscription
        if (new_sub.has_downstream) {
            const msg = Entangld_Message.subscribe(tree, uuid, every);
            this._transmit(msg, obj);

        } else { // this is the terminal datastore, so emit subscription received
            this.emit("subscription", path, uuid);
        }

        return new_sub.uuid;
    }

    /**
     * Check for subscription
     *
     * Are we subscribed to a particular remote path?
     *
     * @param {String} subscription the subscription to check for.
     *
     * @return {Boolean} true if we are subscribed.
     */
    subscribed_to(path) {

        for (let s of this._subscriptions) {

            if (s.matches_path(path)) return true;
        }

        return false;
    }

    /**
     * Unubscribe to change events for a given path or uuid.
     *
     * Caution - if a path is provided, _all_ events belonging to you with that
     * path will be deleted, so if you have multiple subscriptions on a single path,
     * and only want one of them to be removed, you must provide the uuid instead.
     *
     * Caution - this throws if the subscription has already ended. That includes
     * a subscription ended by its signal, or a signal which had already aborted
     * when subscribe() was called. If you mix signals with explicit unsubscribes,
     * check `signal.aborted` first or catch the error.
     *
     * @param {(String|uuidv4)} path_or_uuid - the path (or uuid) to unwatch.
     * @throws {EntangldError} if no subscriptions were found.
     * @return {number} count of subscriptions removed.
     */
    unsubscribe(path_or_uuid) {

        let matching_subs = [];

        if (path_or_uuid.match(uuid_regex)) {
            // `path_or_uuid` is a uuid, so find any matching subs with that uuid
            matching_subs = this._subscriptions.filter(
                s => s.matches_uuid(path_or_uuid) && !s.is_pass_through
            );
        } else {
            // the arg is a path
            matching_subs = this._subscriptions.filter(
            // search for subs which both have the correct path AND are not
            // pass through, so that pass through subs don't get orphaned
                s => s.matches_path(path_or_uuid) && !s.is_pass_through
            );
        }

        // Throw an error if none found
        if (matching_subs.length == 0) {

            throw new EntangldError(`unsubscribe found no subscriptions matching ${path_or_uuid}`);
        }

        this._unsubscribe(matching_subs);

        return matching_subs.length;
    }

    /**
     * Unsubscribe tree.
     *
     * Remove any subscriptions that are beneath a path.
     *
     * @param {string} path the tree to unwatch.
     *
     * @throws {EntangldError} error if there are stores we cannot detach
     * (i.e. they belong to someone else / upstream != null)
     */
    unsubscribe_tree(path) {

        let matching_subscriptions = this._subscriptions.filter(
            // Get all the subs beneath this path, which are not pass throughs,
            // so that subscriptions don't get orphaned
            s => s.is_beneath(path) && !s.is_pass_through
        );

        this._unsubscribe(matching_subscriptions);

        // Error on any remaining `pass through` subscriptions
        matching_subscriptions = this._subscriptions.filter(
            s => s.is_beneath(path)
        );

        if (matching_subscriptions.length != 0) {

            const msg = `Unable to completely unsubscribe the tree '${path}' `
                + "because some subscriptions are remote or passthrough "
                + "(we are not the owner, just a downstream)";

            throw new EntangldError(msg);
        }
    }

    /**
     * Unubscribe to change events
     *
     * This is an internal function that does not check for safety.  It simply
     * deletes the requested paths and notifies any downstream.
     *
     * @private
     * @param {Subscription[]} subscriptions an array of objects containing at minimum
     * uuid and upstream keys
     */
    _unsubscribe(subscriptions) {

        // Get a list of uuids to remove
        const uuids = subscriptions.map(s => s.uuid);

        // Drop all subscriptions with matching uuid
        this._subscriptions = this._subscriptions.filter((s) => {
            if (!uuids.includes(s.uuid)) return true;

            s.unwatch_signal();
            return false;
        });

        // Notify the downstream for any deleted subscriptions that are remote
        subscriptions.forEach((s) => {
            if (!s.has_downstream) { // emit unsubscription
                this.emit("unsubscription", s.path, s.uuid);
            } else { // Notify downstreams
                const msg = Entangld_Message.unsubscribe(s.uuid);
                this._transmit(msg, s.downstream);
            }
        });
    }

    /**
     * Set local object
     *
     * Sets object into local data store.
     *
     * @private
     * @param {string} path the path at which to store the object.
     * @param {object} data the object to store. If undefined, it unsets path.
     * @param {string} [op_type] whether to set or push the new
     * data (push only works if the data item exists and is an array).
     * @param {object} [params] additional parameters.
     *
     * @throws {EntangldError} if attempting to set root store to a non-object.
     * @throws {TypeError} if attempting to push to a non-array.
     */
    _set_local(path, data, op_type="set", params={}) {
        // Empty path means set everything
        if (path === "") {
            if(data === undefined)
                data = {};

            // Sanity check
            if (typeof (data) != "object") {
                const msg = "You are trying to set the root store to something "
                    + `(${typeof (data)}) besides an object!`;

                throw EntangldError(msg);
            }

            this._local_data = data;
            return;
        }

        let elements = path.split(".");
        let last = elements.pop();
        let pointer = this._local_data;

        for (let el of elements) {

            if (!pointer[el]) pointer[el] = {};
            pointer = pointer[el];
        }

        // Handle unset operations
        if (data === undefined) {

            delete (pointer[last]);
            return;
        }

        if (op_type == "push") {

            if (pointer[last] && typeof (pointer[last].push) == "function") {

                pointer[last].push(data);
                if(params.limit) {
                    while(pointer[last].length > params.limit)
                        pointer[last].shift(data);
                }

            } else {

                throw new TypeError("You cannot .push() to that object");
            }

        } else {

            // Default to set
            pointer[last] = data;
        }
    }
}


module.exports = exports = Entangld;
