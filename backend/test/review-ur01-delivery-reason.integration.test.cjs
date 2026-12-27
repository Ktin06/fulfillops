const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const { setup } = require("./fulfillment-fixture.cjs");

const { get, login, makeAccount, patch, post, request, rows, send } = setup(after);

const DAY = 86_400_000;

async function handedOverLot(lines, orderFields = {}) {
  const coordinator = await login("coordinator01");
  const staff = await makeAccount("warehouse01");
  const { allocation, order, warehouse, products } = await readyLot(coordinator, staff, lines, orderFields);
  const shipment = await request("/carrier-demo/shipments", 201, {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `rv-${randomUUID()}` },
    body: {
      allocation_id: allocation.id,
      carrier_id: await newCarrier(),
      handover_due_at: new Date(Date.now() + DAY).toISOString(),
    },
  });
  await handover(coordinator, shipment);
  return { coordinator, staff, order, warehouse, products, allocation, shipment };
}

async function readyLot(coordinator, staff, lines, orderFields) {
  const key = randomUUID().replaceAll("-", "").slice(0, 12);
  const warehouse = await post("/warehouses", coordinator, {
    warehouse_code: `RV_${key}`,
    name: `Kho ${key}`,
    address: "Địa chỉ kiểm thử",
  });
  const products = [];
  for (const [index] of lines.entries()) {
    const product = await post("/products", coordinator, {
      product_code: `RV_${key}_${index}`,
      name: `Sản phẩm ${index}`,
      unit: "cai",
      current_unit_price_vnd: "1000",
      unit_weight_kg: "0.500",
    });
    await request(`/warehouses/${warehouse.id}/inventory/${product.id}`, 200, {
      method: "PUT",
      session: coordinator,
      body: { quantity: 50, reason: "Khởi tạo tồn kiểm thử" },
    });
    products.push(product);
  }
  const order = await post("/orders", coordinator, {
    order_code: `RVO_${key}`,
    recipient_name: "Người nhận kiểm thử",
    recipient_phone: "0900000421",
    delivery_address: "Địa chỉ giao kiểm thử",
    items: products.map((product, index) => ({ product_id: product.id, quantity: lines[index] })),
    ...orderFields,
  });
  await post(`/orders/${order.id}/confirm`, coordinator, { warehouse_id: warehouse.id }, 200);
  const allocation = (await get(`/fulfillment?order_id=${order.id}`, coordinator)).items[0];
  await patch(`/fulfillment/staff/${staff.id}`, coordinator, { warehouse_id: warehouse.id });
  await pick(coordinator, staff, allocation);
  return { allocation, order, warehouse, products };
}

async function pick(coordinator, staff, allocation) {
  const task = `/fulfillment/tasks/${allocation.task.id}`;
  await patch(task, coordinator, { action: "assign", assignee_id: staff.id });
  await patch(task, staff, { action: "start" });
  await patch(task, staff, { action: "ready" });
}

async function newCarrier() {
  const [carrier] = await rows(
    "INSERT INTO carriers(code,name,active) VALUES($1,'Đối tác kiểm thử',true) RETURNING id",
    [`RV_${randomUUID().slice(0, 8).toUpperCase()}`],
  );
  return carrier.id;
}

const handover = (coordinator, shipment) =>
  post(
    `/carrier-demo/shipments/${shipment.id}/handover`,
    coordinator,
    {
      expected_version: shipment.version,
      evidence: "Biên bản bàn giao kiểm thử",
      lines: shipment.lines.map((line) => ({
        allocation_item_id: line.allocation_item_id,
        actual_quantity: line.quantity,
      })),
    },
    200,
  );

/** results: [số khách nhận, lý do] theo đúng thứ tự dòng của vận đơn */
async function recordResult({ coordinator, shipment, products }, results) {
  const lines = shipment.lines.map((line) => {
    const index = products.findIndex((product) => product.product_code === line.product_code);
    const [delivered_quantity, reason] = results[index];
    return { allocation_item_id: line.allocation_item_id, delivered_quantity, ...(reason ? { reason } : {}) };
  });
  return send(`/reconciliation/shipments/${shipment.id}/results`, {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `rv-${randomUUID()}` },
    body: { lines },
  });
}

/** Lấy qua API mà màn hình "Lịch sử thay đổi" đang dùng. */
async function historyReason({ coordinator, order }) {
  const { items } = await get(`/orders/${order.id}/audit?page=1&page_size=100`, coordinator);
  const events = items.filter((item) => item.action === "DELIVERY_RESULT_RECORDED");
  assert.equal(events.length, 1);
  return events[0].reason;
}

test("UR 01: lý do giao thiếu phải hiện trong lịch sử thay đổi của đơn", async () => {
  const lot = await handedOverLot([5]);
  const result = await recordResult(lot, [[3, "Khách chỉ nhận 3"]]);
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.equal(await historyReason(lot), "Khách chỉ nhận 3");
});

test("UR 01: hai dòng hai lý do thì lịch sử có cả hai, lý do trùng chỉ ghi một lần", async () => {
  const two = await handedOverLot([5, 4]);
  assert.equal((await recordResult(two, [[3, "Khách chỉ nhận 3"], [0, "Hàng bị vỡ"]])).status, 201);
  const reason = await historyReason(two);
  assert.ok(reason?.includes("Khách chỉ nhận 3") && reason.includes("Hàng bị vỡ"), `reason = ${reason}`);

  const same = await handedOverLot([5, 4]);
  assert.equal((await recordResult(same, [[3, "Khách vắng nhà"], [0, "Khách vắng nhà"]])).status, 201);
  assert.equal(await historyReason(same), "Khách vắng nhà");
});

test("UR 01: tổng lý do dài hơn cột 500 ký tự vẫn lưu được kết quả, bản đầy đủ nằm trong after_state", async () => {
  const lot = await handedOverLot([5, 4]);
  const long = ["a".repeat(400), "b".repeat(400)];
  const result = await recordResult(lot, [[3, long[0]], [0, long[1]]]);
  assert.equal(result.status, 201, JSON.stringify(result.data));
  const [saved] = await rows(
    "SELECT reason, after_state FROM audit_logs WHERE action='DELIVERY_RESULT_RECORDED' AND entity_id=$1",
    [lot.shipment.id],
  );
  assert.ok(saved.reason?.length <= 500 && saved.reason.startsWith(long[0]), `reason = ${saved.reason}`);
  assert.deepEqual(saved.after_state.lines.map((line) => line.reason).sort(), long);
});

test("UR 01 đối chứng: giao đủ thì lịch sử không có lý do", async () => {
  const lot = await handedOverLot([5]);
  assert.equal((await recordResult(lot, [[5]])).status, 201);
  assert.equal(await historyReason(lot), null);
});
