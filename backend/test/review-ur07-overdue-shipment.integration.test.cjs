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

const inDays = (days) => new Date(Date.now() + days * DAY).toISOString();

const createShipment = async (coordinator, allocation, handover_due_at) =>
  send("/carrier-demo/shipments", {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `rv-${randomUUID()}` },
    body: { allocation_id: allocation.id, carrier_id: await newCarrier(), handover_due_at },
  });

/** Đơn đặt hạn giao sau 5 ngày; hạn bị khóa sau khi xác nhận nên dùng SQL để giả lập thời gian trôi qua. */
async function packedOrder() {
  const coordinator = await login("coordinator01");
  const staff = await makeAccount("warehouse01");
  const lot = await readyLot(coordinator, staff, [5], { expected_delivery_at: inDays(5) });
  return { coordinator, staff, ...lot };
}

const makeOverdue = (order) =>
  rows("UPDATE orders SET expected_delivery_at = now() - interval '1 day' WHERE id=$1", [order.id]);

test("UR 07: đơn đã quá hạn giao vẫn lập được vận đơn với hạn bàn giao ở tương lai", async () => {
  const { coordinator, order, allocation } = await packedOrder();
  await makeOverdue(order);
  const result = await createShipment(coordinator, allocation, inDays(1));
  assert.equal(result.status, 201, JSON.stringify(result.data));
  assert.equal(result.data.status, "DRAFT");
});

test("UR 07: vận đơn nháp của đơn đã quá hạn vẫn dời được hạn bàn giao", async () => {
  const { coordinator, order, allocation } = await packedOrder();
  const draft = await createShipment(coordinator, allocation, inDays(1));
  assert.equal(draft.status, 201, JSON.stringify(draft.data));
  await makeOverdue(order);
  const moved = await send(`/carrier-demo/shipments/${draft.data.id}`, {
    method: "PATCH",
    session: coordinator,
    body: { expected_version: draft.data.version, handover_due_at: inDays(2), reason: "Dời lịch bàn giao" },
  });
  assert.equal(moved.status, 200, JSON.stringify(moved.data));
});

test("UR 07: giao thiếu, nhận hoàn, quá hạn rồi vẫn giao bù được đến cùng", async () => {
  const lot = await handedOverLot([5], { expected_delivery_at: inDays(5) });
  const { coordinator, staff, order, warehouse, shipment } = lot;
  const record = (target, delivered, reason) =>
    request(`/reconciliation/shipments/${target.id}/results`, 201, {
      method: "POST",
      session: coordinator,
      headers: { "Idempotency-Key": `rv-${randomUUID()}` },
      body: {
        lines: [
          {
            allocation_item_id: target.lines[0].allocation_item_id,
            delivered_quantity: delivered,
            ...(reason ? { reason } : {}),
          },
        ],
      },
    });
  const attempt = await record(shipment, 3, "Khách chỉ nhận 3");
  await request("/reconciliation/returns", 201, {
    method: "POST",
    session: staff,
    headers: { "Idempotency-Key": `rv-${randomUUID()}` },
    body: {
      delivery_attempt_id: attempt.delivery_attempt_id,
      lines: [
        { allocation_item_id: shipment.lines[0].allocation_item_id, eligible_quantity: 2, damaged_quantity: 0 },
      ],
    },
  });
  await makeOverdue(order);
  const { allocation_id } = await post(`/reconciliation/orders/${order.id}/supplements`, coordinator, {
    warehouse_id: warehouse.id,
    lines: [{ order_item_id: order.items[0].id, quantity: 2 }],
    reason: "Khách yêu cầu giao bù",
  });
  const supplement = (await get(`/fulfillment?order_id=${order.id}`, coordinator)).items.find(
    (item) => item.id === allocation_id,
  );
  await pick(coordinator, staff, supplement);

  const second = await createShipment(coordinator, supplement, inDays(1));
  assert.equal(second.status, 201, JSON.stringify(second.data));
  await handover(coordinator, second.data);
  assert.equal((await record(second.data, 2)).outcome, "DELIVERED");
  const progress = await get(`/reconciliation/orders/${order.id}`, coordinator);
  assert.equal(progress.items[0].missing_quantity, 0);
});

test("UR 07 đối chứng: hạn bàn giao ở quá khứ vẫn bị từ chối, kể cả khi đơn đã quá hạn", async () => {
  const { coordinator, order, allocation } = await packedOrder();
  await makeOverdue(order);
  const result = await createShipment(coordinator, allocation, inDays(-0.5));
  assert.equal(result.status, 409);
  assert.equal(result.data.code, "HANDOVER_BUSINESS_DATE_PASSED");
});

test("UR 07 đối chứng: đơn còn hạn thì hạn bàn giao vẫn phải trước hạn giao", async () => {
  const { coordinator, allocation } = await packedOrder();
  const late = await createShipment(coordinator, allocation, inDays(6));
  assert.equal(late.status, 409);
  assert.equal(late.data.code, "INVALID_HANDOVER_DEADLINE");
  assert.equal((await createShipment(coordinator, allocation, inDays(1))).status, 201);
});
