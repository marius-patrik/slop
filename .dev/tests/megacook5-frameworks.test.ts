// MEGACOOK5 frameworks: new categories realtime/queue/cache/search/
// payments/email, generated pair coverage, stricter registry
// validation (identity imports, malformed alias names, alias-vs-call
// disagreement) and alias-collision inventory for the new synonyms.
// Alias-level only: every rename T1, concepts with no counterpart
// stay verbatim + fw/alias-unmapped, T1/T2 concept notes surface as
// fw/note. Run: bun test tests/megacook5-frameworks.test.ts
import { describe, expect, test } from "bun:test";
import {
  FRAMEWORK_GROUPS, definePair, frameworkAliasCollisions,
  frameworkPairCoverage, getAliasMap, getFramework, listFrameworks,
  translateFramework, validateFrameworkRegistry,
} from "../../packages/kernel/src/index";

const unmapped = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/alias-unmapped")
    .map((e) => e.message.split(" ")[0]);
const notes = (r: ReturnType<typeof translateFramework>) =>
  r.report.entries.filter((e) => e.construct === "fw/note").map((e) => e.message);

describe("megacook5 registry", () => {
  test("498 base + 4552 pairs = 5050 (was 364/3370 before megacook8); coverage generated", () => {
    const cov = frameworkPairCoverage();
    expect(cov.base).toBe(498);
    expect(cov.pairs).toBe(4552);
    expect(cov.base + cov.pairs).toBe(listFrameworks().length);
    // Derived sum counts cypress<->playwright twice (testing + e2e);
    // the overlap list is exactly that pair, nothing else double-counted.
    expect(cov.derivedPairs).toBe(4554);
    expect(cov.overlaps).toEqual([
      { pair: "cypress->playwright", categories: ["e2e", "testing"] },
      { pair: "playwright->cypress", categories: ["e2e", "testing"] },
    ]);
    expect(cov.derivedPairs - cov.pairs).toBe(cov.overlaps.length);
    let sum = 0;
    for (const c of Object.values(cov.categories)) sum += c.derivedPairs;
    expect(sum).toBe(cov.derivedPairs);
    expect(Object.keys(cov.categories).length).toBe(64); // was 56 before megacook9
    expect(validateFrameworkRegistry()).toEqual([]);
    expect(FRAMEWORK_GROUPS.realtime).toEqual([
      "socketio", "ws", "pusher", "ably", "signalr", "sockjs", "uwebsockets"]);
    expect(cov.categories.realtime).toEqual({ members: 7, derivedPairs: 42 });
    expect(cov.categories.queue).toEqual({ members: 8, derivedPairs: 56 });
    expect(cov.categories.cache).toEqual({ members: 8, derivedPairs: 56 });
    expect(cov.categories.search).toEqual({ members: 8, derivedPairs: 56 });
    expect(cov.categories.payments).toEqual({ members: 6, derivedPairs: 30 });
    expect(cov.categories.email).toEqual({ members: 7, derivedPairs: 42 });
    expect(getFramework("celery").lang).toBe("python");
    expect(getFramework("sidekiq").lang).toBe("ruby");
    expect(getFramework("railscache").lang).toBe("ruby");
    expect(getFramework("djangoemail").lang).toBe("python");
    // Cross-category pairs still have no preset, reported not faked.
    expect(getAliasMap("stripe", "socketio")).toBeUndefined();
    expect(getAliasMap("ioredis", "resend")).toBeUndefined();
    expect(getAliasMap("bullmq", "elasticsearch")).toBeUndefined();
  });

  test("validation rejects identity imports, malformed names, alias/call clash", () => {
    // Custom pairs registered here are the negative fixtures; each is
    // overwritten by the next definePair for the same ordered pair,
    // and the derived pair captured first is restored verbatim at the
    // end so no other test file sees a mutated registry.
    const derived = listFrameworks().find((f) => f.id === "fw/socketio->ws")!;
    definePair("socketio", "ws", {}, { "socket.io": "socket.io" },
      { Server: "WebSocketServer" }, { Server: "T1 fixture" });
    expect(validateFrameworkRegistry().some((i) =>
      i.includes("fw/socketio->ws") && i.includes("rewrites to itself"))).toBe(true);
    definePair("socketio", "ws", {}, { "socket.io": "ws" },
      { "socket..emit": "ws.send" }, { Server: "T1 fixture" });
    expect(validateFrameworkRegistry().some((i) =>
      i.includes("fw/socketio->ws") && i.includes("malformed alias"))).toBe(true);
    definePair("socketio", "ws", { "socket.emit": "ws.close" },
      { "socket.io": "ws" }, { "socket.emit": "ws.send" },
      { "socket.emit": "T1 fixture" });
    expect(validateFrameworkRegistry().some((i) =>
      i.includes("fw/socketio->ws") && i.includes("as alias but"))).toBe(true);
    // Restore the derived pair exactly as the category table made it.
    definePair("socketio", "ws", derived.calls, derived.imports,
      derived.aliases, derived.notes);
    expect(validateFrameworkRegistry()).toEqual([]);
  });

  test("alias-collision inventory covers new synonyms", () => {
    const collisions = frameworkAliasCollisions();
    expect(collisions).toContainEqual(
      { pair: "socketio->pusher", target: "channel.bind",
        sources: ["io.on", "socket.on"] });
    expect(collisions).toContainEqual(
      { pair: "celery->bullmq", target: "queue.add",
        sources: ["app.send_task", "task.delay"] });
    expect(collisions).toContainEqual(
      { pair: "minisearch->fusejs", target: "fuse.remove",
        sources: ["miniSearch.discard", "miniSearch.remove"] });
    expect(collisions).toContainEqual(
      { pair: "rq->sidekiq", target: "perform_in",
        sources: ["queue.enqueue_at", "queue.enqueue_in"] });
    for (const c of collisions) {
      const [from, to] = c.pair.split("->");
      const map = getAliasMap(from!, to!)!;
      for (const s of c.sources) expect(map[s]).toBe(c.target);
    }
  });

  test("many-to-one collapse in a new pair is reported, not silent", () => {
    const r = translateFramework(
      `import { Server } from "socket.io";\nio.on("a", f);\nsocket.on("b", g);\n`,
      "socketio", "pusher");
    expect(r.code).toContain(`channel.bind("a", f)`);
    expect(r.code).toContain(`channel.bind("b", g)`);
    expect(r.report.entries.some((e) => e.construct === "fw/alias-collision"
      && e.message.includes("channel.bind"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 event handler"))).toBe(true);
  });
});

describe("realtime: socketio/ws/pusher/ably/signalr/sockjs/uwebsockets", () => {
  test("socketio -> pusher factory/send rename with T2/T1 notes", () => {
    const r = translateFramework(
      `import { Server } from "socket.io";\nconst io = Server();\nsocket.emit("hi");\n`,
      "socketio", "pusher");
    expect(r.code).toContain(`import { Pusher } from "pusher-js"`);
    expect(r.code).toContain(`channel.trigger("hi")`);
    expect(notes(r).some((n) => n.startsWith("T2 realtime bootstrap"))).toBe(true);
    expect(notes(r).some((n) => n.startsWith("T1 send"))).toBe(true);
    expect(r.report.tier).toBe("T1");
  });

  test("signalr/ably/uwebsockets/sockjs alias maps; join has no pusher name", () => {
    expect(getAliasMap("signalr", "socketio")?.["connection.send"])
      .toBe("socket.emit");
    expect(getAliasMap("signalr", "socketio")?.["connection.start"])
      .toBeUndefined(); // socket.io client connects implicitly
    expect(getAliasMap("ably", "pusher")?.["channel.publish"])
      .toBe("channel.trigger");
    expect(getAliasMap("uwebsockets", "ws")?.["ws.publish"]).toBeUndefined();
    expect(getAliasMap("sockjs", "ws")?.["sock.onmessage"]).toBe("wss.on");
    expect(getAliasMap("socketio", "pusher")?.["socket.join"]).toBeUndefined();
    expect(getAliasMap("ws", "socketio")?.WebSocket).toBe("io");
  });
});

describe("queue: bullmq/bull/agenda/pgboss/beequeue/celery/rq/sidekiq", () => {
  test("bullmq -> celery queue renames, Worker specifier unmapped (dotted target)", () => {
    const r = translateFramework(
      `import { Queue, Worker } from "bullmq";\nconst q = Queue();\n`,
      "bullmq", "celery");
    expect(r.code).toContain("from celery import Celery, Worker");
    expect(r.code).toContain("q = Celery()");
    expect(unmapped(r)).toEqual(["Worker"]);
    expect(notes(r).some((n) => n.startsWith("T2 queue backend"))).toBe(true);
    expect(getAliasMap("bullmq", "celery")?.Worker).toBe("app.task");
    expect(getAliasMap("celery", "bullmq")?.["task.delay"]).toBe("queue.add");
  });

  test("beequeue/agenda/sidekiq/rq enqueue and schedule maps", () => {
    const r = translateFramework(
      `import { Queue } from "bee-queue";\nqueue.createJob({});\nqueue.process(f);\n`,
      "beequeue", "bullmq");
    expect(r.code).toContain("queue.add({})");
    expect(r.code).toContain("Worker(f)");
    expect(notes(r).some((n) => n.startsWith("T1 enqueue"))).toBe(true);
    expect(getAliasMap("agenda", "pgboss")?.["agenda.define"]).toBe("boss.work");
    expect(getAliasMap("agenda", "bullmq")?.["agenda.every"]).toBeUndefined();
    expect(getAliasMap("sidekiq", "bullmq")?.perform_async).toBe("queue.add");
    expect(getAliasMap("rq", "celery")?.["queue.enqueue"]).toBe("task.delay");
    expect(getFramework("beequeue").lang).toBe("typescript");
  });
});

describe("cache: ioredis/noderedis/upstash/keyv/cachemanager/memcached/djangocache/railscache", () => {
  test("ioredis -> keyv get renames; publish has no keyv counterpart", () => {
    const r = translateFramework(
      `import { Redis } from "ioredis";\nconst r = Redis();\nredis.get("k");\nredis.publish("c", "m");\n`,
      "ioredis", "keyv");
    expect(r.code).toContain(`import { Keyv } from "keyv"`);
    expect(r.code).toContain(`keyv.get("k")`);
    // No publish concept on keyv: dotted use kept verbatim, not renamed
    // into a pub/sub API keyv does not have.
    expect(r.code).toContain(`redis.publish("c", "m")`);
    expect(getAliasMap("ioredis", "keyv")?.["redis.publish"]).toBeUndefined();
    expect(notes(r).some((n) => n.startsWith("T2 cache backend"))).toBe(true);
  });

  test("expire maps to touch with TTL-unit note; wrap/clear maps", () => {
    const r = translateFramework(
      `import { Redis } from "ioredis";\nredis.expire("k", 60);\n`,
      "ioredis", "memcached");
    expect(r.code).toContain(`memcached.touch("k", 60)`);
    expect(notes(r).some((n) => n.startsWith("T1 cache expire"))).toBe(true);
    expect(getAliasMap("ioredis", "cachemanager")?.["redis.expire"])
      .toBeUndefined(); // cache-manager TTL rides on set, no expire name
    expect(getAliasMap("djangocache", "railscache")?.["cache.get_or_set"])
      .toBe("Rails.cache.fetch");
    expect(getAliasMap("keyv", "djangocache")?.["keyv.clear"]).toBe("cache.clear");
    expect(getAliasMap("noderedis", "upstash")?.createClient).toBe("Redis");
    expect(getAliasMap("upstash", "ioredis")?.Redis).toBe("Redis");
  });
});

describe("search: elasticsearch/opensearch/algolia/meilisearch/typesense/lunr/minisearch/fusejs", () => {
  test("elasticsearch -> meilisearch client/search rename, T2 query note", () => {
    const r = translateFramework(
      `import { Client } from "@elastic/elasticsearch";\nconst c = Client();\nclient.search({});\n`,
      "elasticsearch", "meilisearch");
    expect(r.code).toContain(`import { MeiliSearch } from "meilisearch"`);
    expect(r.code).toContain("index.search({})");
    expect(notes(r).some((n) => n.startsWith("T2 search query"))).toBe(true);
    expect(getAliasMap("elasticsearch", "opensearch")?.Client).toBe("Client");
  });

  test("algolia/lunr/minisearch maps; lunr has no delete", () => {
    expect(getAliasMap("algolia", "typesense")?.["index.saveObject"])
      .toBe("documents.create");
    expect(getAliasMap("lunr", "minisearch")?.["idx.search"])
      .toBe("miniSearch.search");
    expect(getAliasMap("minisearch", "lunr")?.["miniSearch.remove"])
      .toBeUndefined(); // lunr index is immutable once built
    expect(getAliasMap("fusejs", "elasticsearch")?.Fuse).toBe("Client");
    expect(getAliasMap("meilisearch", "algolia")?.["index.addDocuments"])
      .toBe("index.saveObject");
  });
});

describe("payments: stripe/paddle/razorpay/square/braintree/mollie", () => {
  test("stripe -> paddle customer renames; subscription creation unmapped", () => {
    const r = translateFramework(
      `import { Stripe } from "stripe";\nstripe.customers.create({});\nstripe.subscriptions.create({});\n`,
      "stripe", "paddle");
    expect(r.code).toContain(`import { Paddle } from "@paddle/paddle-node-sdk"`);
    expect(r.code).toContain("paddle.customers.create({})");
    // Paddle subscriptions start via checkout/transaction: no create
    // name, so the dotted use stays verbatim instead of being faked.
    expect(r.code).toContain("stripe.subscriptions.create({})");
    expect(getAliasMap("stripe", "paddle")?.["stripe.subscriptions.create"])
      .toBeUndefined();
    expect(notes(r).some((n) => n.startsWith("T1 payment customer"))).toBe(true);
  });

  test("mollie/razorpay/braintree/square maps; mollie webhook gap", () => {
    expect(getAliasMap("mollie", "stripe")?.["mollie.payments.create"])
      .toBe("stripe.paymentIntents.create");
    expect(getAliasMap("stripe", "mollie")?.["stripe.webhooks.constructEvent"])
      .toBeUndefined(); // mollie: fetch payment by id, no signature helper
    expect(getAliasMap("razorpay", "braintree")?.["razorpay.orders.create"])
      .toBe("gateway.transaction.sale");
    expect(getAliasMap("square", "stripe")?.["client.refundsApi.refundPayment"])
      .toBe("stripe.refunds.create");
    expect(getAliasMap("paddle", "razorpay")?.["paddle.adjustments.create"])
      .toBe("razorpay.payments.refund");
  });
});

describe("email: resend/sendgrid/mailgun/postmark/nodemailer/ses/djangoemail", () => {
  test("resend -> nodemailer send renames; domain creation unmapped", () => {
    const r = translateFramework(
      `import { Resend } from "resend";\nresend.emails.send({});\nresend.domains.create({});\n`,
      "resend", "nodemailer");
    expect(r.code).toContain(`import { createTransport } from "nodemailer"`);
    expect(r.code).toContain("transporter.sendMail({})");
    expect(r.code).toContain("resend.domains.create({})");
    expect(getAliasMap("resend", "nodemailer")?.["resend.domains.create"])
      .toBeUndefined();
    expect(notes(r).some((n) => n.startsWith("T1 email send"))).toBe(true);
  });

  test("djangoemail -> resend cross-language; template/batch gaps", () => {
    const r = translateFramework(
      `from django.core.mail import send_mail, EmailMessage\ndef f():\n    return send_mail("s", "b", "a@b.c", ["d@e.f"])\n`,
      "djangoemail", "resend");
    expect(r.code).toContain("resend.emails.send(");
    expect(unmapped(r)).toEqual(["EmailMessage", "send_mail"]);
    expect(getAliasMap("postmark", "nodemailer")?.["client.sendEmailWithTemplate"])
      .toBeUndefined(); // provider templates have no nodemailer equivalent
    expect(getAliasMap("ses", "sendgrid")?.["client.send"]).toBe("sgMail.send");
    expect(getAliasMap("sendgrid", "mailgun")?.["sgMail.send"])
      .toBe("mg.messages.create");
    expect(getAliasMap("djangoemail", "postmark")?.send_mass_mail)
      .toBe("client.sendEmailBatch");
  });
});
