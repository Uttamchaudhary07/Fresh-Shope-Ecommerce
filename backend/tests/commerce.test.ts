import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { spawn, execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mongoose from "mongoose";
import { io } from "socket.io-client";
import "dotenv/config";
const dist = fileURLToPath(new URL("../dist/", import.meta.url)),
  port = Number(process.env.TEST_PORT || 4059);
const base = "http://127.0.0.1:" + port;
const name = "fresh_test_" + randomBytes(8).toString("hex");
const uri = new URL(
  process.env.MONGODB_URI || "mongodb://127.0.0.1:27018/?replicaSet=rs0",
);
uri.pathname = "/" + name;
const secret = randomBytes(32).toString("hex");
const env = {
  ...process.env,
  NODE_ENV: "test",
  MONGODB_URI: uri.href,
  JWT_ACCESS_SECRET: secret,
  PORT: String(port),
  REDIS_URL: "redis://127.0.0.1:6379",
  SMTP_HOST: "",
  GOOGLE_CLIENT_ID: "",
  RAZORPAY_WEBHOOK_SECRET: secret,
  RAZORPAY_KEY_ID: "rzp_test_fixture",
  RAZORPAY_KEY_SECRET: secret,
};
let dir, server, db, credentials;
const auths = {};
const sockets = [];
test("admin catalog CRUD, inventory adjustment and archival", async () => {
  const t = auths.admin.access;
  const fields = {
    name: "Test pears",
    slug: "test-pears",
    sku: "TEST-PEAR",
    category: "Fresh Fruits",
    unit: "1 kg",
    price: 15000,
    original: 18000,
    image: "",
    description: "Test catalog item",
    organic: false,
    featured: false,
  };
  assert.equal(
    (await request("POST", "/products", auths.customer.access, fields)).status,
    403,
  );
  const p = await ok("POST", "/products", t, fields);
  await ok("PATCH", "/products/" + p._id, t, { price: 14000 });
  await ok("POST", "/inventory", auths.warehouse.access, {
    product: p._id,
    code: "new",
    expires: new Date(Date.now() + 864000000).toISOString(),
    delta: 9,
  });
  const product = await ok("GET", "/products/test-pears");
  assert.equal(product.stock, 9);
  assert.equal(product.price, 14000);
  await ok("DELETE", "/products/" + p._id, t);
  assert.equal((await request("GET", "/products/test-pears")).status, 404);
});
test("catalog supports filtered wishlist IDs including variants and paginated offers", async () => {
  const all = await ok("GET", "/products?limit=200&variants=true");
  const variant = all.find((p) => p.parent);
  assert.ok(variant);
  const match = await ok("GET", "/products?variants=true&ids=" + variant._id);
  assert.equal(match.length, 1);
  assert.equal(match[0]._id, variant._id);
  const offered = await request("GET", "/products?offers=true&limit=2");
  assert.equal(offered.status, 200);
  assert.ok(offered.data.every((p) => p.original > p.price));
  assert.ok(offered.body.meta.total >= offered.data.length);
});
test("ticket assignment, escalation and resolution restrict conversation membership", async () => {
  const customer = auths.customer.access,
    support = auths.support.access;
  const t = await ok("POST", "/tickets", customer, {
    subject: "Order help",
    body: "Please check the delivery slot",
  });
  const room = "ticket:" + t._id;
  assert.equal(
    (await request("GET", "/conversations/" + room + "/messages", support))
      .status,
    403,
  );
  await ok("PATCH", "/tickets/" + t._id, support, {
    status: "OPEN",
    priority: "urgent",
    note: "Private operations note",
  });
  assert.deepEqual(
    await ok("GET", "/conversations/" + room + "/messages", support),
    [],
  );
  assert.equal((await ok("GET", "/tickets", customer))[0].notes, undefined);
  await ok("PATCH", "/tickets/" + t._id, support, { status: "RESOLVED" });
  assert.equal(
    (await request("GET", "/conversations/" + room + "/messages", customer))
      .status,
    403,
  );
});
async function request(method, url, token, body, extra = {}) {
  const r = await fetch(base + "/api/v1" + url, {
    method,
    headers: {
      "Content-Type": "application/json",
      "X-Fresh-Request": "1",
      ...(token ? { Authorization: "Bearer " + token } : {}),
      ...extra,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const txt = await r.text();
  let json;
  try {
    json = JSON.parse(txt);
  } catch {
    json = txt;
  }
  return {
    status: r.status,
    data: json?.data,
    body: json,
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}
async function ok(method, url, token, body) {
  const r = await request(method, url, token, body);
  assert.ok(r.status < 300, JSON.stringify([method, url, r.status, r.body]));
  return r.data;
}
async function start() {
  server = spawn(process.execPath, [path.join(dist, "server.js")], {
    cwd: dir,
    env,
    stdio: ["ignore", "ignore", "inherit"],
  });
  for (let i = 0; i < 300; i++) {
    try {
      if ((await fetch(base + "/ready")).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw Error("API startup timed out");
}
async function stop() {
  if (server && server.exitCode === null) {
    const done = new Promise((r) => server.once("exit", r));
    server.kill();
    await done;
  }
}
before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "fresh-test-"));
  execFileSync(process.execPath, [path.join(dist, "seed.js")], {
    env,
    cwd: dir,
  });
  credentials = await readFile(path.join(dir, ".local/accounts.txt"), "utf8");
  db = await mongoose.createConnection(uri.href).asPromise();
  await start();
  for (const l of credentials.trim().split(/\r?\n/)) {
    const [email, password] = l.split(" ");
    auths[email.split("@")[0]] = await ok("POST", "/auth/login", null, {
      email,
      password,
    });
  }
});
after(async () => {
  for (const s of sockets) s.disconnect();
  await stop();
  if (db) {
    assert.equal(db.name, name);
    await db.dropDatabase();
    await db.close();
  }
  if (dir) await rm(dir, { recursive: true, force: true });
});
let product, address, slot, order, other, deliveryCode;
test("public catalog has 64 seeded items, search filters and RBAC are enforced", async () => {
  const all = await ok("GET", "/products?limit=100");
  assert.equal(all.length, 64);
  product = all[0];
  const filtered = await ok("GET", "/products?q=apple&category=Fresh%20Fruits");
  assert.equal(filtered.length, 1);
  assert.equal((await request("GET", "/orders")).status, 401);
  assert.equal(
    (await request("GET", "/staff", auths.customer.access)).status,
    403,
  );
});
test("registration creates customers, rotates sessions, rejects reused refresh cookies", async () => {
  const r = await request("POST", "/auth/register", null, {
    email: "new@fresh.example",
    name: "Shopper",
    password: secret,
    role: "admin",
  });
  assert.equal(r.status, 201);
  other = r.data;
  assert.equal(other.user.role, "customer");
  assert.equal(other.user.verified, false);
  assert.equal((await request("POST", "/orders", other.access, {})).status, 403);
  await ok("POST", "/auth/resend-verification", other.access);
  const link = await readFile(path.join(dir, ".local/mail", other.user.id + "-verify.txt"), "utf8");
  await ok("POST", "/auth/verify", null, { token: new URL(link).hash.slice(1) });

  const headers = { Cookie: r.cookie, Origin: "http://localhost:5173" };
  assert.equal(
    (await request("POST", "/auth/refresh", null, {}, headers)).status,
    200,
  );
  assert.equal(
    (await request("POST", "/auth/refresh", null, {}, headers)).status,
    401,
  );
  assert.equal(
    (
      await request(
        "POST",
        "/auth/refresh",
        null,
        {},
        { ...headers, Origin: "https://invalid.example" },
      )
    ).status,
    403,
  );
});
test("checkout validates coupon, commits one stock reservation and survives concurrent retries", async () => {
  const t = auths.customer.access;
  const newAddress = {
    label: "Home",
    line: "Test address 12",
    postcode: "3060801",
  };
  [slot] = await ok("GET", "/slots");
  await ok("PUT", "/basket", t, { lines: [{ product: product._id, qty: 3 }] });
  const input = {
    address: newAddress,
    slot: slot._id,
    method: "COD",
    key: randomUUID(),
    coupon: "INVALID",
    phone: "9800000000",
  };
  assert.equal((await request("POST", "/orders", t, input)).status, 422);
  assert.equal((await ok("GET", "/addresses", t)).length, 0);
  input.coupon = "FRESH10";
  const [a, b] = await Promise.all([
    ok("POST", "/orders", t, input),
    ok("POST", "/orders", t, input),
  ]);
  assert.equal(a._id, b._id);
  const savedAddresses = await ok("GET", "/addresses", t);
  assert.equal(savedAddresses.length, 1);
  [address] = savedAddresses;
  order = a;
  assert.equal(order.discount, Math.floor((product.price * 3) / 10));
  assert.equal(
    (await ok("GET", "/products/" + product.slug)).stock,
    product.stock - 3,
  );
  assert.equal(
    (await request("GET", "/orders/" + a._id, other.access)).status,
    404,
  );
});
test("two customers competing for the last pack cannot oversell; cancellation releases stock", async () => {
  const p = (await ok("GET", "/products?q=Papaya"))[0];
  await db
    .collection("inventorybatches")
    .updateMany(
      { product: new mongoose.Types.ObjectId(p._id) },
      { $set: { qty: 1 } },
    );
  const a2 = await ok("POST", "/addresses", other.access, {
    label: "Home",
    line: "Test address 34",
    postcode: "3060801",
  });
  const buyers = [
    [auths.customer.access, address],
    [other.access, a2],
  ];
  await Promise.all(
    buyers.map(([t]) =>
      ok("PUT", "/basket", t, { lines: [{ product: p._id, qty: 1 }] }),
    ),
  );
  const responses = await Promise.all(
    buyers.map(([t, a]) =>
      request("POST", "/orders", t, {
        address: a._id,
        slot: slot._id,
        key: randomUUID(),
        method: "COD",
      }),
    ),
  );
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  const i = responses.findIndex((r) => r.status === 201);
  await ok(
    "POST",
    "/orders/" + responses[i].data._id + "/status",
    buyers[i][0],
    { status: "CANCELLED" },
  );
  assert.equal((await ok("GET", "/products/" + p.slug)).stock, 1);
});
test("warehouse packs; assigned delivery partner picks up; tracking denies unrelated customer", async () => {
  const route = "/orders/" + order._id + "/status";
  assert.equal(
    (
      await request("POST", route, auths.customer.access, {
        status: "PREPARING",
      })
    ).status,
    409,
  );
  for (const status of ["PREPARING", "PACKED"])
    await ok("POST", route, auths.warehouse.access, { status });
  await ok("POST", route, auths.admin.access, {
    status: "PARTNER_ASSIGNED",
    partner: auths.delivery.user.id,
  });
  const second = await ok(
    "POST",
    "/admin/delivery-partners",
    auths.admin.access,
    {
      name: "Test Courier",
      email: "second-courier@fresh.example",
      password: randomBytes(20).toString("hex"),
    },
  );
  await ok("PATCH", "/admin/people/" + second.id, auths.admin.access, {
    online: true,
  });
  const staffId = auths.support.user.id;
  await ok("PATCH", "/staff/" + staffId, auths.admin.access, {
    role: "dispatch",
  });
  assert.equal(
    (await request("GET", "/admin/orders", auths.support.access)).status,
    403,
  );
  await ok("POST", route, auths.support.access, {
    status: "PARTNER_ASSIGNED",
    partner: second.id,
    expectedPartner: auths.delivery.user.id,
  });
  assert.equal(
    (
      await request("POST", route, auths.admin.access, {
        status: "PARTNER_ASSIGNED",
        partner: auths.delivery.user.id,
        expectedPartner: null,
      })
    ).status,
    409,
  );
  await ok("POST", route, auths.admin.access, {
    status: "PARTNER_ASSIGNED",
    partner: auths.delivery.user.id,
    expectedPartner: second.id,
  });
  await ok("PATCH", "/staff/" + staffId, auths.admin.access, {
    role: "support",
  });
  await ok("POST", route, auths.delivery.access, { status: "PICKED_UP" });
  await ok("POST", route, auths.delivery.access, {
    status: "OUT_FOR_DELIVERY",
  });
  deliveryCode = (
    await ok("GET", "/orders/" + order._id, auths.customer.access)
  ).deliveryCode;
  assert.match(deliveryCode, /^\d{6}$/);
  assert.equal(
    (await request("GET", "/tracking/" + order._id, other.access)).status,
    403,
  );
});
async function connect(t) {
  const s = io(base, {
    auth: { access: t },
    transports: ["websocket"],
    forceNew: true,
  });
  sockets.push(s);
  await new Promise((resolve, reject) => {
    s.once("connect", resolve);
    s.once("connect_error", reject);
  });
  return s;
}
const emit = (s, e, v) => s.timeout(4000).emitWithAck(e, v);
test("separate accounts exchange persistent messages, location and authorized call signaling", async () => {
  const c = await connect(auths.customer.access),
    d = await connect(auths.delivery.access),
    outsider = await connect(other.access);
  const room = "order:" + order._id;
  const v = { room, clientId: randomUUID(), text: "Arriving at the gate" };
  assert.equal((await emit(outsider, "message:send", v)).ok, false);
  const received = new Promise((resolve) => c.once("message:new", resolve));
  const m = await emit(d, "message:send", v);
  assert.equal((await received)._id, m.data._id);
  assert.equal((await emit(d, "message:send", v)).data._id, m.data._id);
  assert.equal(
    (
      await ok(
        "GET",
        "/conversations/" + room + "/messages",
        auths.customer.access,
      )
    ).length,
    1,
  );
  const location = {
    order: order._id,
    lat: 27.7172,
    lng: 85.324,
    accuracy: 10,
    at: Date.now(),
    simulated: true,
  };
  assert.equal((await emit(outsider, "tracking:update", location)).ok, false);
  assert.equal(
    (await emit(outsider, "tracking:subscribe", { deliveryId: order._id })).ok,
    false,
  );
  assert.equal(
    (await emit(c, "tracking:subscribe", { deliveryId: order._id })).ok,
    true,
  );
  const privateUpdate = new Promise((resolve) =>
    c.once("delivery:location:received", resolve),
  );
  const moved = new Promise((resolve) => c.once("tracking:point", resolve));
  assert.equal((await emit(d, "tracking:update", location)).ok, true);
  assert.deepEqual((await moved).point.coordinates, [85.324, 27.7172]);
  assert.equal((await privateUpdate).order, order._id);
  assert.equal((await emit(d, "tracking:update", location)).ok, true);
  assert.equal(
    await db
      .collection("deliverylocationhistories")
      .countDocuments({ order: new mongoose.Types.ObjectId(order._id) }),
    1,
  );
  const delayed = await emit(d, "delivery:location:update", {
    deliveryId: order._id,
    latitude: 27.71,
    longitude: 85.32,
    accuracy: 8,
    timestamp: location.at - 100,
  });
  assert.equal(delayed.ok, true);
  assert.deepEqual(
    (await ok("GET", "/tracking/" + order._id, auths.customer.access)).point
      .coordinates,
    [85.324, 27.7172],
  );
  const reconnected = await connect(auths.customer.access);
  assert.equal(
    (await emit(reconnected, "tracking:subscribe", { deliveryId: order._id }))
      .ok,
    true,
  );
  assert.equal(
    (await emit(reconnected, "tracking:unsubscribe", { deliveryId: order._id }))
      .ok,
    true,
  );
  reconnected.disconnect();
  const call = await emit(d, "call:invite", { room, video: false });
  assert.ok(call.ok);
  assert.equal(
    (await emit(outsider, "call:accept", { id: call.data._id })).ok,
    false,
  );
  assert.ok((await emit(c, "call:accept", { id: call.data._id })).ok);
  assert.ok(
    (
      await emit(d, "webrtc:offer", {
        id: call.data._id,
        payload: { type: "offer", sdp: "test signaling" },
      })
    ).ok,
  );
  await emit(c, "call:end", { id: call.data._id });
});
test("delivery OTP, generated invoice, notifications, refunds, real analytics and restart persistence", async () => {
  const route = "/orders/" + order._id + "/status";
  assert.equal(
    (
      await request("POST", route, auths.delivery.access, {
        status: "DELIVERED",
        code: deliveryCode === "000000" ? "111111" : "000000",
      })
    ).status,
    422,
  );
  await ok("POST", route, auths.delivery.access, {
    status: "DELIVERED",
    code: deliveryCode,
  });
  assert.equal(
    (await request("GET", "/tracking/" + order._id, auths.customer.access))
      .status,
    403,
  );
  assert.ok(
    (
      await request(
        "GET",
        "/orders/" + order._id + "/invoice",
        auths.customer.access,
      )
    ).body.includes("Gala Apples"),
  );
  assert.ok((await ok("GET", "/notifications", auths.customer.access)).length);
  assert.equal(
    (await ok("GET", "/analytics", auths.admin.access)).revenue,
    order.total,
  );
  await ok("POST", "/refunds", auths.customer.access, {
    order: order._id,
    reason: "Damaged item",
  });
  sockets.forEach((s) => s.disconnect());
  await stop();
  await start();
  assert.equal(
    (await ok("GET", "/orders/" + order._id, auths.customer.access)).status,
    "DELIVERED",
  );
});
test("approved substitution moves stock atomically, respects customer ownership and preserves purchase snapshot", async () => {
  const customer = auths.customer.access,
    warehouse = auths.warehouse.access;
  const a = (await ok("GET", "/products?q=Papaya"))[0],
    b = (await ok("GET", "/products?q=Apple%20Juice"))[0];
  const alt = await ok("POST", "/products", auths.admin.access, {
    name: "Replacement papaya",
    slug: "replacement-papaya",
    sku: "SUB-PAPAYA",
    unit: a.unit,
    price: a.price,
    original: a.original,
    category: a.category,
    image: "",
    organic: false,
    featured: false,
    description: "Test substitution",
  });
  await ok("POST", "/inventory", warehouse, {
    product: alt._id,
    code: "replacement",
    delta: 2,
    expires: new Date(Date.now() + 8640000000).toISOString(),
  });
  await ok("PUT", "/basket", customer, { lines: [{ product: a._id, qty: 1 }] });
  const o = await ok("POST", "/orders", customer, {
    address: address._id,
    slot: slot._id,
    key: randomUUID(),
    method: "COD",
    substitution: "Contact me",
  });
  await ok("POST", "/orders/" + o._id + "/status", warehouse, {
    status: "PREPARING",
  });
  await ok("POST", "/orders/" + o._id + "/substitutions", warehouse, {
    original: a._id,
    alternative: alt._id,
  });
  const [r] = await ok("GET", "/orders/" + o._id + "/substitutions", customer);
  assert.equal(
    (
      await request("POST", "/orders/" + o._id + "/status", warehouse, {
        status: "PACKED",
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await request("PATCH", "/substitutions/" + r._id, other.access, {
        accept: true,
      })
    ).status,
    404,
  );
  await ok("PATCH", "/substitutions/" + r._id, customer, { accept: true });
  assert.equal((await ok("GET", "/products/" + alt.slug)).stock, 1);
  assert.equal((await ok("GET", "/products/" + a.slug)).stock, a.stock);
  assert.equal(
    (await ok("GET", "/orders/" + o._id, customer)).items[0].product,
    a._id,
  );
  await ok("POST", "/orders/" + o._id + "/status", warehouse, {
    status: "PACKED",
  });
  await ok("POST", "/orders/" + o._id + "/auto-assign", auths.admin.access);
  assert.equal(
    (await ok("GET", "/orders/" + o._id, customer)).partner,
    auths.delivery.user.id,
  );
  await ok("POST", "/wastage", warehouse, {
    product: b._id,
    code: "opening",
    qty: 1,
    reason: "Damaged",
  });
  assert.equal((await ok("GET", "/products/" + b.slug)).stock, b.stock - 1);
  const fleet = await ok("GET", "/active-deliveries", auths.warehouse.access);
  assert.ok(fleet.some((delivery) => delivery.id === o._id));
  assert.ok(fleet.every((delivery) => delivery.address === undefined));
  assert.equal(
    (await request("GET", "/active-deliveries", customer)).status,
    403,
  );
  const mix = await ok("GET", "/sales-mix", auths.admin.access);
  assert.ok(mix.departments.some((department) => department.gross > 0));
  assert.ok(mix.products.some((product) => product.units > 0));
});
test("webhook rejects invalid signatures and deduplicates signed payment confirmations", async () => {
  const payload = {
    event: "payment.captured",
    payload: {
      payment: {
        entity: {
          order_id: "order_fixture",
          id: "pay_fixture",
          status: "captured",
          currency: "NPR",
          amount: order.total,
        },
      },
    },
  };
  const sig = createHmac("sha256", secret)
    .update(JSON.stringify(payload))
    .digest("hex");
  await db.collection("orders").updateOne(
    { _id: new mongoose.Types.ObjectId(order._id) },
    {
      $set: {
        paid: false,
        gatewayId: "order_fixture",
        status: "PENDING_PAYMENT",
        method: "RAZORPAY",
      },
    },
  );
  assert.equal(
    (
      await request("POST", "/payments/webhook", null, payload, {
        "x-razorpay-signature": "bad",
      })
    ).status,
    400,
  );
  for (let i = 0; i < 2; i++)
    assert.equal(
      (
        await request("POST", "/payments/webhook", null, payload, {
          "x-razorpay-signature": sig,
        })
      ).status,
      204,
    );
  assert.equal(await db.collection("paymentevents").countDocuments(), 1);
});
test("admin reports, order search and contact disclosure respect role and audit boundaries", async () => {
  const t = auths.admin.access;
  assert.equal(
    (await request("GET", "/admin/dashboard", auths.customer.access)).status,
    403,
  );
  const dashboard = await ok("GET", "/admin/dashboard", t);
  assert.equal(
    dashboard.metrics.orders,
    await db.collection("orders").countDocuments(),
  );
  const found = await ok("GET", "/admin/orders?page=1", t);
  assert.ok(found.total > 0);
  const id = found.rows[0]._id;
  assert.equal((await ok("GET", "/admin/orders?q=" + id, t)).total, 1);
  const detail = await ok("GET", "/admin/orders/" + id, t);
  assert.ok(detail.products.length);
  assert.ok(!detail.email || detail.email.includes("***"));
  const snapshot = await ok("GET", "/admin/orders/" + order._id, t);
  assert.ok(snapshot.phone.endsWith("000"));
  assert.notEqual(snapshot.phone, "9800000000");
  const revealed = await ok(
    "POST",
    "/admin/orders/" + order._id + "/contact",
    t,
    { reason: "Coordinate delivery" },
  );
  assert.equal(revealed.phone, "9800000000");
  assert.equal(
    (
      await request(
        "POST",
        "/admin/orders/" + id + "/contact",
        auths.warehouse.access,
        { reason: "Delivery follow-up" },
      )
    ).status,
    403,
  );
  await ok("POST", "/admin/orders/" + id + "/contact", t, {
    reason: "Delivery follow-up",
  });
  assert.ok(
    await db
      .collection("auditlogs")
      .findOne({ target: id, action: /contact viewed/ }),
  );
  assert.match(
    (await request("GET", "/admin/reports?format=csv", t)).body,
    /order_id,date/,
  );
  assert.match(
    (await request("GET", "/admin/reports?format=pdf", t)).body,
    /^%PDF/,
  );
  assert.equal(
    (await request("GET", "/admin/orders?from=2025-02-31", t)).status,
    422,
  );
});
test("serviceability selects the nearest store serving the confirmed postcode", async () => {
  await db.collection("stores").insertOne({
    code: "fixture-east",
    name: "Fixture East",
    postcodes: ["3060801"],
    point: { type: "Point", coordinates: [85.35, 27.72] },
  });
  const store = await ok("POST", "/geo/service", auths.customer.access, {
    postcode: "3060801",
    point: { lat: 27.72, lng: 85.35001 },
  });
  assert.equal(store.code, "fixture-east");
  assert.equal(
    await ok("POST", "/geo/service", auths.customer.access, {
      postcode: "99999",
    }),
    null,
  );
});

// Additional audit-only checks against isolated seeded MongoDB data.
test("audit: password reset invalidates old credentials and sessions", async () => {
  const email = "audit-reset@fresh.example";
  const registration = await request("POST", "/auth/register", null, { email, name: "Audit customer", password: secret });
  assert.equal(registration.status, 201);
  const account = registration.data;
  await ok("POST", "/auth/forgot", null, { email });
  const link = await readFile(path.join(dir, ".local/mail", account.user.id + "-reset.txt"), "utf8");
  const token = new URL(link).hash.slice(1);
  const newPassword = randomBytes(32).toString("hex");
  await ok("POST", "/auth/reset", null, { token, password: newPassword });
  assert.equal((await request("POST", "/auth/reset", null, { token, password: newPassword })).status, 400);
  assert.equal((await request("POST", "/auth/login", null, { email, password: secret })).status, 401);
  assert.equal((await request("GET", "/orders", account.access)).status, 401);
  assert.equal((await request("POST", "/auth/login", null, { email, password: newPassword })).status, 200);
});

test("audit: malformed signed payment events and unconfigured Google login", async () => {
  assert.equal((await request("POST", "/auth/google", null, { credential: "invalid" })).status, 503);
  const payload = { event: "payment.captured" };
  const sig = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
  const malformed = await request("POST", "/payments/webhook", null, payload, { "x-razorpay-signature": sig });
  const wrongContent = await fetch(base + "/api/v1/payments/webhook", { method: "POST", headers: { "Content-Type": "text/plain" }, body: "invalid" });
  console.log("AUDIT_WEBHOOK", JSON.stringify({ signedMalformed: malformed.status, wrongContentType: wrongContent.status }));
});

test("audit: catalog load on seeded database", async () => {
  for (const concurrency of [5, 20, 50, 100]) {
    const samples = [];
    const start = performance.now();
    for (let batch = 0; batch < 3; batch++) {
      await Promise.all(Array.from({ length: concurrency }, async () => {
        const t = performance.now();
        const r = await request("GET", "/products?limit=20");
        samples.push({ ms: performance.now() - t, status: r.status, count: r.data?.length });
      }));
    }
    const duration = performance.now() - start;
    const times = samples.map(s => s.ms).sort((a,b) => a-b);
    const errors = samples.filter(s => s.status !== 200 || s.count !== 20).length;
    console.log("AUDIT_LOAD", JSON.stringify({ concurrency, requests: samples.length, errors, p95Ms: Math.round(times[Math.ceil(times.length * .95) - 1]), requestsPerSecond: Math.round(samples.length * 1000 / duration) }));
    assert.equal(errors, 0);
  }
});

test("audit: authentication rate limiting rejects excess requests", async () => {
  const statuses = [];
  for (let i=0; i<45; i++) statuses.push((await request("POST", "/auth/login", null, {})).status);
  console.log("AUDIT_RATE_LIMIT", JSON.stringify({ rateLimited: statuses.filter(s => s === 429).length, requests: statuses.length }));
  assert.ok(statuses.includes(429));
});

test("audit: real Redis presence and notification queue", async () => {
  const { default: Redis } = await import("ioredis");
  const redis = new Redis(env.REDIS_URL);
  try {
    assert.equal(await redis.ping(), "PONG");
    const keys = await redis.keys("bull:market-notices:*");
    console.log("AUDIT_REDIS", JSON.stringify({ queueKeys: keys.length }));
    assert.ok(keys.length > 0);
  } finally {
    await redis.quit();
  }
});
