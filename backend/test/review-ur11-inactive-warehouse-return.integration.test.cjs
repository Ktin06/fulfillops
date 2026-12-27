const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { after, test } = require("node:test");
const { setup } = require("./fulfillment-fixture.cjs");

const { get, login, makeAccount, patch, post, request, rows, send, stock } = setup(after);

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

const assignStaff = (session, staff, warehouseId) =>
  send(`/fulfillment/staff/${staff.id}`, {
    method: "PATCH",
    session,
    body: { warehouse_id: warehouseId },
  });

/** Ngừng kho rồi chuyển nhân viên duy nhất sang kho khác, khi hàng của kho vẫn đang ở ngoài. */
async function closeWarehouseAndMoveStaff({ coordinator, staff, warehouse }) {
  await patch(`/warehouses/${warehouse.id}`, coordinator, { active: false, acknowledge_warnings: true });
  const key = randomUUID().slice(0, 8);
  const other = await post("/warehouses", coordinator, {
    warehouse_code: `RV_${key}`,
    name: `Kho khác ${key}`,
    address: "Địa chỉ kiểm thử",
  });
  assert.equal((await assignStaff(coordinator, staff, other.id)).status, 200);
  return other;
}

const recordResult = ({ coordinator, shipment }, delivered, reason) =>
  request(`/reconciliation/shipments/${shipment.id}/results`, 201, {
    method: "POST",
    session: coordinator,
    headers: { "Idempotency-Key": `rv-${randomUUID()}` },
    body: {
      lines: [
        {
          allocation_item_id: shipment.lines[0].allocation_item_id,
          delivered_quantity: delivered,
          ...(reason ? { reason } : {}),
        },
      ],
    },
  });

const recordReturn = ({ staff, shipment }, attempt, eligible, damaged = 0) =>
  request("/reconciliation/returns", 201, {
    method: "POST",
    session: staff,
    headers: { "Idempotency-Key": `rv-${randomUUID()}` },
    body: {
      delivery_attempt_id: attempt.delivery_attempt_id,
      lines: [
        {
          allocation_item_id: shipment.lines[0].allocation_item_id,
          eligible_quantity: eligible,
          damaged_quantity: damaged,
          ...(damaged ? { damage_reason: "Vỡ khi hoàn" } : {}),
        },
      ],
    },
  });

function assertRejected(result) {
  assert.equal(result.status, 409, JSON.stringify(result.data));
  assert.equal(result.data.code, "WAREHOUSE_INACTIVE");
}

test("UR 11: kho đã ngừng còn hàng chờ hoàn thì gán lại được nhân viên để nhận hàng, nhận xong thì hết", async () => {
  const lot = await handedOverLot([10]);
  const { coordinator, staff, warehouse, products } = lot;
  const other = await closeWarehouseAndMoveStaff(lot);
  const attempt = await recordResult(lot, 6, "Khách chỉ nhận 6");
  assert.deepEqual((await get("/reconciliation/returns/eligible", staff)).items, []);

  const assigned = await assignStaff(coordinator, staff, warehouse.id);
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
  const { items } = await get("/reconciliation/returns/eligible", staff);
  assert.equal(items.length, 1);
  assert.equal(items[0].lines[0].outstanding_quantity, 4);

  const before = await stock(warehouse.id, products[0].id);
  await recordReturn(lot, attempt, 1);
  assert.equal((await assignStaff(coordinator, staff, other.id)).status, 200);
  assert.equal((await assignStaff(coordinator, staff, warehouse.id)).status, 200, "còn 3 chưa về thì vẫn gán được");
  await recordReturn(lot, attempt, 2, 1);
  assert.equal((await stock(warehouse.id, products[0].id)).quantity, before.quantity + 3);

  assert.equal((await assignStaff(coordinator, staff, other.id)).status, 200);
  assertRejected(await assignStaff(coordinator, staff, warehouse.id));
});

test("UR 11: hàng đã bàn giao nhưng chưa có kết quả thì cũng gán được", async () => {
  const lot = await handedOverLot([10]);
  await closeWarehouseAndMoveStaff(lot);
  const assigned = await assignStaff(lot.coordinator, lot.staff, lot.warehouse.id);
  assert.equal(assigned.status, 200, JSON.stringify(assigned.data));
});

test("UR 11 đối chứng: kho ngừng không còn hàng chờ thì vẫn không gán được", async () => {
  const delivered = await handedOverLot([10]);
  await closeWarehouseAndMoveStaff(delivered);
  await recordResult(delivered, 10);
  assertRejected(await assignStaff(delivered.coordinator, delivered.staff, delivered.warehouse.id));

  const closed = await handedOverLot([10]);
  await closeWarehouseAndMoveStaff(closed);
  await recordResult(closed, 6, "Khách chỉ nhận 6");
  await rows("UPDATE orders SET closed_short_at = now() WHERE id=$1", [closed.order.id]);
  assertRejected(await assignStaff(closed.coordinator, closed.staff, closed.warehouse.id));
});
