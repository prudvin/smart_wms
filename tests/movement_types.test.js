const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

process.env.DB_PATH = path.join(__dirname, '..', 'data', 'movement_types_test.db');
fs.rmSync(process.env.DB_PATH, { force: true });
const { app, initializeDatabase, db } = require('../server.js');

async function sendForm(serverPort, route, method, formData, cookies = []) {
  const payload = new URLSearchParams(formData).toString();
  const headers = {
    'Content-Type': 'application/x-www-form-urlencoded',
    'Content-Length': Buffer.byteLength(payload)
  };

  if (cookies.length) {
    headers.Cookie = cookies.join('; ');
  }

  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: 'localhost',
      port: serverPort,
      path: route,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString()
      }));
    });

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

function redirectMessage(response) {
  return decodeURIComponent(response.headers.location || '');
}

function getMovementType(code) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM movement_types WHERE code = ?', [code], (err, row) => (err ? reject(err) : resolve(row)));
  });
}

function getResourceTypeIds() {
  return new Promise((resolve, reject) => {
    db.all('SELECT id FROM resource_types ORDER BY id', [], (err, rows) => (err ? reject(err) : resolve(rows.map((row) => row.id))));
  });
}

(async () => {
  let server;
  try {
    await initializeDatabase();
    server = app.listen(0);
    const port = server.address().port;

    const loginRes = await sendForm(port, '/login', 'POST', {
      username: 'superuser',
      password: 'welcome5'
    });
    const sessionCookie = loginRes.headers['set-cookie'][0].split(';')[0];

    const movementPage = await sendForm(port, '/movement-types', 'GET', {}, [sessionCookie]);
    assert.equal(movementPage.statusCode, 200, 'Movement type page should load successfully');
    assert.match(movementPage.body, /<h2>Movement type<\/h2>/i, 'Movement type page should render a list heading');
    assert.match(movementPage.body, /Three digit ID/i, 'Movement type page should include the three-digit identification field');
    assert.match(movementPage.body, /Source resource type/i, 'Movement type page should include source resource type');
    assert.match(movementPage.body, /Destination resource type/i, 'Movement type page should include destination resource type');
    assert.match(movementPage.body, /<option value="GR">Goods Receipt<\/option>/, 'Order type should offer Goods Receipt');
    assert.match(movementPage.body, /<option value="GI">Goods Issue<\/option>/, 'Order type should offer Goods Issue');

    const [sourceTypeId, destinationTypeId = sourceTypeId] = await getResourceTypeIds();
    assert.ok(sourceTypeId, 'At least one resource type should be available for movement definitions');

    const createRes = await sendForm(port, '/movement-types', 'POST', {
      code: '001',
      name: 'Putaway',
      description: 'Move inventory to storage',
      source_resource_type_id: sourceTypeId,
      destination_resource_type_id: destinationTypeId,
      order_type: 'GR'
    }, [sessionCookie]);
    assert.match(redirectMessage(createRes), /created successfully/i, 'Movement type creation should succeed');
    assert.equal((await getMovementType('001')).order_type, 'GR', 'Order type should be stored');

    const internalRes = await sendForm(port, '/movement-types', 'POST', {
      code: '002',
      name: 'Bin transfer',
      source_resource_type_id: sourceTypeId,
      destination_resource_type_id: destinationTypeId
    }, [sessionCookie]);
    assert.match(redirectMessage(internalRes), /created successfully/i, 'Order type should be optional');
    assert.equal((await getMovementType('002')).order_type, '', 'A movement type without an order type stores blank');

    const badTypeRes = await sendForm(port, '/movement-types', 'POST', {
      code: '003',
      name: 'Bad',
      source_resource_type_id: sourceTypeId,
      destination_resource_type_id: destinationTypeId,
      order_type: 'XX'
    }, [sessionCookie]);
    assert.match(redirectMessage(badTypeRes), /Goods Receipt or Goods Issue/, 'Unknown order types should be rejected');
    assert.equal(await getMovementType('003'), undefined, 'Rejected movement types should not be created');

    const putaway = await getMovementType('001');
    const updateRes = await sendForm(port, `/movement-types/${putaway.id}`, 'POST', {
      name: 'Putaway',
      source_resource_type_id: sourceTypeId,
      destination_resource_type_id: destinationTypeId,
      order_type: 'GI'
    }, [sessionCookie]);
    assert.match(redirectMessage(updateRes), /updated successfully/i, 'Order type should be editable');
    assert.equal((await getMovementType('001')).order_type, 'GI', 'Updated order type should be stored');

    const refreshedPage = await sendForm(port, '/movement-types', 'GET', {}, [sessionCookie]);
    assert.match(refreshedPage.body, /Putaway/i, 'Movement type should appear in the list after creation');
    assert.match(refreshedPage.body, /<td data-label="Order Type">Goods Issue<\/td>/, 'The list should show the order type');
    assert.match(refreshedPage.body, /data-order-type="GI"/, 'The edit button should carry the order type');

    // Every active movement type in the selected warehouse gets a button on Transactions.
    const [warehouseRow] = await new Promise((resolve, reject) => db.all(
      'SELECT warehouse_id FROM resource_types WHERE id = ?', [sourceTypeId], (err, rows) => (err ? reject(err) : resolve(rows))
    ));
    await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: warehouseRow.warehouse_id }, [sessionCookie]);
    const transactionsPage = await sendForm(port, '/transactions', 'GET', {}, [sessionCookie]);
    assert.match(transactionsPage.body, /Movements<\/h3>/, 'Transactions should list movements');
    assert.match(transactionsPage.body, new RegExp(`href="/transactions/movements/${putaway.id}"`), 'Each movement type should have a button');
    assert.match(transactionsPage.body, /001 Putaway/, 'Movement buttons should show code and name');
    assert.match(transactionsPage.body, /002 Bin transfer/, 'Movement types without an order type should also have a button');

    const movementDetail = await sendForm(port, `/transactions/movements/${putaway.id}`, 'GET', {}, [sessionCookie]);
    assert.equal(movementDetail.statusCode, 200, 'A movement button should open its page');
    assert.match(movementDetail.body, /Goods Issue/, 'The movement page should show the order type');

    // Movement types with an order type ask for the order first: here 001 is linked to Goods Issue.
    const warehouseId = warehouseRow.warehouse_id;
    const otherWarehouseRow = await new Promise((resolve, reject) => db.get(
      'SELECT id FROM warehouses WHERE id != ? ORDER BY id LIMIT 1', [warehouseId], (err, row) => (err ? reject(err) : resolve(row))
    ));
    await sendForm(port, '/partners', 'POST', { code: 'C1', name: 'Retail Customer', partner_type: 'Customer' }, [sessionCookie]);
    await sendForm(port, '/products', 'POST', { code: 'MAT-1', name: 'Steel Bolt', base_uom: 'EA' }, [sessionCookie]);
    const [customer] = await new Promise((resolve, reject) => db.all("SELECT id FROM partners WHERE code = 'C1'", (err, rows) => (err ? reject(err) : resolve(rows))));
    const [bolt] = await new Promise((resolve, reject) => db.all("SELECT id FROM products WHERE code = 'MAT-1'", (err, rows) => (err ? reject(err) : resolve(rows))));
    const createIssue = async (number, warehouse, status) => {
      const created = await sendForm(port, '/goods-issues', 'POST', {
        document_number: number, warehouse_id: warehouse, partner_id: customer.id, planned_date: '2026-10-20', status
      }, [sessionCookie]);
      return created.headers.location.split('?')[0];
    };
    const deliveryPath = await createIssue('80000001', warehouseId, 'Open');
    await sendForm(port, `${deliveryPath}/items`, 'POST', { item_number: '10', product_id: bolt.id, quantity: '50', processed_quantity: '20' }, [sessionCookie]);
    await createIssue('80000002', warehouseId, 'Completed');
    if (otherWarehouseRow) await createIssue('80000003', otherWarehouseRow.id, 'Open');

    const prompt = await sendForm(port, `/transactions/movements/${putaway.id}`, 'GET', {}, [sessionCookie]);
    assert.match(prompt.body, /Outbound Delivery number — scan a barcode or pick from the list/, 'Goods issue movements should ask for the outbound delivery');
    assert.match(prompt.body, /<option value="80000001">/, 'Open deliveries in the warehouse should be offered');
    assert.doesNotMatch(prompt.body, /<option value="80000002">/, 'Completed deliveries should not be offered');
    assert.doesNotMatch(prompt.body, /<option value="80000003">/, 'Deliveries in other warehouses should not be offered');
    assert.doesNotMatch(prompt.body, /<table class="resource-table">/, 'No order should be shown before one is entered');

    const withOrder = await sendForm(port, `/transactions/movements/${putaway.id}?document=80000001`, 'GET', {}, [sessionCookie]);
    assert.match(withOrder.body, /Outbound Delivery 80000001/, 'The entered delivery should be shown');
    assert.match(withOrder.body, /Retail Customer/, 'The delivery header should be shown');
    assert.match(withOrder.body, /Steel Bolt/, 'The delivery items should be shown');
    assert.match(withOrder.body, /<td data-label="Open"><strong>30<\/strong>/, 'Open quantity should be ordered minus issued');

    const missing = await sendForm(port, `/transactions/movements/${putaway.id}?document=999`, 'GET', {}, [sessionCookie]);
    assert.match(missing.body, /Outbound Delivery 999 was not found/, 'Unknown deliveries should be reported');
    const done = await sendForm(port, `/transactions/movements/${putaway.id}?document=80000002`, 'GET', {}, [sessionCookie]);
    assert.match(done.body, /is completed and cannot be used/, 'Completed deliveries should be rejected');
    if (otherWarehouseRow) {
      const elsewhereOrder = await sendForm(port, `/transactions/movements/${putaway.id}?document=80000003`, 'GET', {}, [sessionCookie]);
      assert.match(elsewhereOrder.body, /belongs to warehouse/, 'Deliveries from other warehouses should be rejected');
    }
    const receiptNumber = await sendForm(port, `/transactions/movements/${putaway.id}?document=4500000001`, 'GET', {}, [sessionCookie]);
    assert.match(receiptNumber.body, /was not found/, 'A goods issue movement should only look up outbound deliveries');

    const noOrderType = await sendForm(port, `/transactions/movements/${(await getMovementType('002')).id}`, 'GET', {}, [sessionCookie]);
    assert.doesNotMatch(noOrderType.body, /scan a barcode or pick from the list/, 'Movements without an order type should not ask for an order');

    const binTransfer = await getMovementType('002');
    await sendForm(port, `/movement-types/${binTransfer.id}/toggle`, 'POST', {}, [sessionCookie]);
    const afterToggle = await sendForm(port, '/transactions', 'GET', {}, [sessionCookie]);
    assert.doesNotMatch(afterToggle.body, /002 Bin transfer/, 'Inactive movement types should not have a button');
    const inactiveOpen = await sendForm(port, `/transactions/movements/${binTransfer.id}`, 'GET', {}, [sessionCookie]);
    assert.match(redirectMessage(inactiveOpen), /not available in this warehouse/, 'Inactive movement types cannot be opened');

    const otherWarehouse = await new Promise((resolve, reject) => db.get(
      'SELECT id FROM warehouses WHERE id != ? ORDER BY id LIMIT 1', [warehouseRow.warehouse_id], (err, row) => (err ? reject(err) : resolve(row))
    ));
    if (otherWarehouse) {
      await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: otherWarehouse.id }, [sessionCookie]);
      const elsewhere = await sendForm(port, '/transactions', 'GET', {}, [sessionCookie]);
      assert.doesNotMatch(elsewhere.body, /001 Putaway/, "Movement types from another warehouse's resource types should not show");
    }

    console.log('Movement type test passed');
    server.close();
    process.exit(0);
  } catch (error) {
    console.error('Movement type test failed:', error.message);
    if (server) server.close();
    process.exit(1);
  }
})();
