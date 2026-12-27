var Entangld=require("../index.js");
var assert=require("assert");

describe("Circular References", function() {
    let s,a,b;

    beforeEach(function() {
        s = new Entangld();
        a = new Entangld();
        b = new Entangld();

        s.attach("path1.A",a);
        s.attach("path2.B",b);
        a.attach("path3.B",b);
        b.attach("path4.A",a);

        s.transmit((msg, store)=>store.receive(msg, s));
        a.transmit((msg, store)=>store.receive(msg, a));
        b.transmit((msg, store)=>store.receive(msg, b));
    });

    afterEach(function() {
        delete s; // eslint-disable-line no-delete-var
        delete a; // eslint-disable-line no-delete-var
        delete b; // eslint-disable-line no-delete-var
    });

    it("Circular subscriptions don't break", function(done) {
        s.subscribe("path1.A.path3.B.path4.A.data", () => {
            done();
        });
        a.set("data",1);
    });

    it("Circular wildcard subscriptions don't recurse infinitely", function() {
        const events = [];
        s.subscribe("path1.A.path3.B.path4.A.*", (path, val) => {
            events.push({ path, val });
        });
        a.set("data", 1);
        assert.deepStrictEqual(events, [
            { path: "path1.A.path3.B.path4.A.data", val: 1 }
        ]);
    });

    it("Double-loop circular wildcard subscriptions don't recurse infinitely", function() {
        const events = [];
        s.subscribe("path1.A.path3.B.path4.A.path3.B.*", (path, val) => {
            events.push({ path, val });
        });
        b.set("x", 2);
        assert.deepStrictEqual(events, [
            { path: "path1.A.path3.B.path4.A.path3.B.x", val: 2 }
        ]);
    });

    it("Self-loop wildcard subscriptions don't recurse infinitely", function() {
        const root = new Entangld();
        const node = new Entangld();
        root.attach("a", node);
        node.attach("self", node);
        root.transmit((msg, store) => store.receive(msg, root));
        node.transmit((msg, store) => store.receive(msg, node));

        const events = [];
        root.subscribe("a.self.self.*", (path, val) => {
            events.push({ path, val });
        });
        node.set("data", 3);
        assert.deepStrictEqual(events, [
            { path: "a.self.self.data", val: 3 }
        ]);
    });
});
