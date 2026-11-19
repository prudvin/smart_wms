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

function getScreenFieldId(area, code) {
  return new Promise((resolve, reject) => {
    db.get('SELECT id FROM screen_fields WHERE area = ? AND code = ?', [area, code], (err, row) => (err ? reject(err) : resolve(row && row.id)));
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
    assert.match(movementPage.body, /Three digit ID/i, 'The header form should include the three-digit ID');
    assert.match(movementPage.body, /name="is_active"/, 'The header form should include the status');
    assert.doesNotMatch(movementPage.body, /name="source_resource_type_id"/, 'Source resource types belong to the items, not the header');
    assert.doesNotMatch(movementPage.body, /name="order_type"/, 'The order type comes from the screen design, not the header');

    const typeIds = await getResourceTypeIds();
    const [typeA, typeB = typeA, typeC = typeB] = typeIds;
    assert.ok(typeA, 'At least one resource type should be available for movement definitions');

    const createRes = await sendForm(port, '/movement-types', 'POST', {
      code: '001',
      name: 'Putaway',
      description: 'Move inventory to storage'
    }, [sessionCookie]);
    assert.match(redirectMessage(createRes), /created\. Add its source and destination items and its screen design/i, 'Movement type header creation should succeed');
    const putaway = await getMovementType('001');
    assert.equal(putaway.order_type, '', 'A new movement type has no order type until its screen design has one');

    // Screen design: selection fields (Goods Receipt / Goods Issue / Batch) and input fields (Product / Quantity / Batch).
    const screenFieldsPath = `/movement-types/${putaway.id}/screen-fields`;
    const addScreenField = (area, code, sequence, isRequired = '1') => getScreenFieldId(area, code).then((id) => sendForm(port, screenFieldsPath, 'POST', {
      screen_field_id: id, sequence, ...(isRequired ? { is_required: isRequired } : {})
    }, [sessionCookie]));
    assert.match(redirectMessage(await addScreenField('selection', 'GR', 1)), /Goods Receipt added to the selection fields/, 'A selection field should be added');
    assert.equal((await getMovementType('001')).order_type, 'GR', 'The Goods Receipt selection field sets the order type');
    assert.match(redirectMessage(await addScreenField('selection', 'GI', 2)), /Only one order selection field is allowed/, 'Goods Receipt and Goods Issue cannot both be selection fields');
    assert.match(redirectMessage(await addScreenField('selection', 'GR', 3)), /already on the screen design/, 'A field cannot be added twice');
    assert.match(redirectMessage(await addScreenField('input', 'PRODUCT', 0)), /Sequence must be a positive whole number/, 'Sequence must be positive');
    assert.match(redirectMessage(await addScreenField('input', 'PRODUCT', 1)), /Product added to the input fields/, 'An input field should be added');
    assert.match(redirectMessage(await addScreenField('input', 'QUANTITY', 2)), /Quantity added/, 'Quantity should be added');
    assert.match(redirectMessage(await addScreenField('input', 'BATCH', 3, '')), /Batch added/, 'An optional Batch input should be added');
    assert.match(redirectMessage(await addScreenField('input', 'DEST_RESOURCE', 4, '')), /Destination Space added/, 'A Destination Resource input should be added');
    assert.match(redirectMessage(await addScreenField('input', 'SOURCE_RESOURCE', 4, '')), /Source Space added/, 'A Source Space input should be added');
    const inputOrder = () => new Promise((resolve, reject) => db.all(
      `SELECT f.code, m.sequence, m.id FROM movement_type_screen_fields m JOIN screen_fields f ON f.id = m.screen_field_id
       WHERE m.movement_type_id = ? AND f.area = 'input' ORDER BY m.sequence`, [putaway.id], (err, rows) => (err ? reject(err) : resolve(rows))
    ));
    assert.deepEqual((await inputOrder()).map((row) => `${row.sequence}:${row.code}`), ['1:PRODUCT', '2:QUANTITY', '3:BATCH', '4:SOURCE_RESOURCE', '5:DEST_RESOURCE'],
      'Adding a field at a taken sequence moves the fields at or after it down one place');
    const moved = (await inputOrder()).find((row) => row.code === 'DEST_RESOURCE');
    await sendForm(port, `${screenFieldsPath}/${moved.id}`, 'POST', { sequence: 1 }, [sessionCookie]);
    assert.deepEqual((await inputOrder()).map((row) => `${row.sequence}:${row.code}`), ['1:DEST_RESOURCE', '2:PRODUCT', '3:QUANTITY', '4:BATCH', '5:SOURCE_RESOURCE'],
      'Changing a sequence renumbers the other fields');
    await sendForm(port, `${screenFieldsPath}/${moved.id}`, 'POST', { sequence: 99 }, [sessionCookie]);
    assert.deepEqual((await inputOrder()).map((row) => `${row.sequence}:${row.code}`), ['1:PRODUCT', '2:QUANTITY', '3:BATCH', '4:SOURCE_RESOURCE', '5:DEST_RESOURCE'],
      'A sequence past the end puts the field last, numbered without gaps');
    assert.equal(putaway.is_active, 1, 'New movement types default to active');
    assert.match(createRes.headers.location, new RegExp(`^/movement-types/${putaway.id}\\?`), 'Creating a header should open its detail page');

    const internalRes = await sendForm(port, '/movement-types', 'POST', { code: '002', name: 'Bin transfer' }, [sessionCookie]);
    assert.match(redirectMessage(internalRes), /created/i, 'Order type should be optional');
    assert.equal((await getMovementType('002')).order_type, '', 'A movement type without an order type stores blank');


    const inactiveRes = await sendForm(port, '/movement-types', 'POST', { code: '004', name: 'Parked', is_active: '0' }, [sessionCookie]);
    assert.match(redirectMessage(inactiveRes), /created/i, 'A movement type can be created inactive');
    assert.equal((await getMovementType('004')).is_active, 0, 'The header status should be stored');

    // Items: several sources for one destination and several destinations for one source.
    const itemsPath = `/movement-types/${putaway.id}/items`;
    const addItem = (source, destination, priority) => sendForm(port, itemsPath, 'POST', {
      source_resource_type_id: source, destination_resource_type_id: destination, priority
    }, [sessionCookie]);
    assert.match(redirectMessage(await addItem(typeA, typeC, 1)), /Item added/, 'An item should be added');
    if (typeB !== typeA) {
      assert.match(redirectMessage(await addItem(typeB, typeC, 2)), /Item added/, 'A second source for the same destination should be allowed');
    }
    if (typeB !== typeC) {
      assert.match(redirectMessage(await addItem(typeA, typeB, 3)), /Item added/, 'A second destination for the same source should be allowed');
    }
    assert.match(redirectMessage(await addItem(typeA, typeC, 5)), /combination already exists/, 'Duplicate source/destination pairs should be rejected');
    assert.match(redirectMessage(await addItem(typeA, typeA, 0)), /Priority must be a positive whole number/, 'Priority must be positive');
    assert.match(redirectMessage(await addItem('', typeA, 1)), /Source and destination space types are required/, 'Source is required');

    const savedItems = await new Promise((resolve, reject) => db.all(
      'SELECT * FROM movement_type_items WHERE movement_type_id = ? ORDER BY priority', [putaway.id], (err, rows) => (err ? reject(err) : resolve(rows))
    ));
    assert.equal(savedItems.length, 1 + (typeB !== typeA ? 1 : 0) + (typeB !== typeC ? 1 : 0), 'Only valid items should be stored');
    assert.equal(savedItems[0].priority, 1, 'Priority should be stored');

    const editItemRes = await sendForm(port, `${itemsPath}/${savedItems[0].id}`, 'POST', {
      source_resource_type_id: typeA, destination_resource_type_id: typeC, priority: 7
    }, [sessionCookie]);
    assert.match(redirectMessage(editItemRes), /Item updated/, 'Items should be editable');

    const detailPage = await sendForm(port, `/movement-types/${putaway.id}`, 'GET', {}, [sessionCookie]);
    assert.equal(detailPage.statusCode, 200, 'The movement type detail page should load');
    assert.match(detailPage.body, /<h2>Items<\/h2>/, 'The detail page should list items');
    assert.match(detailPage.body, /<td data-label="Priority">7<\/td>/, 'The detail page should show item priorities');
    assert.match(detailPage.body, /Source Space Type/, 'Items should show the source resource type');
    assert.match(detailPage.body, /Destination Space Type/, 'Items should show the destination resource type');

    const internal = await getMovementType('002');
    await sendForm(port, `/movement-types/${internal.id}/items`, 'POST', {
      source_resource_type_id: typeA, destination_resource_type_id: typeA, priority: 1
    }, [sessionCookie]);

    const updateRes = await sendForm(port, `/movement-types/${putaway.id}`, 'POST', {
      name: 'Putaway',
      is_active: '1'
    }, [sessionCookie]);
    assert.match(redirectMessage(updateRes), /header updated/i, 'The header should be editable');
    assert.equal((await getMovementType('001')).order_type, 'GR', 'Updating the header keeps the order type from the screen design');

    // Switch the order selection field from Goods Receipt to Goods Issue.
    const assignments = await new Promise((resolve, reject) => db.all(
      'SELECT m.id, f.area, f.code FROM movement_type_screen_fields m JOIN screen_fields f ON f.id = m.screen_field_id WHERE m.movement_type_id = ?',
      [putaway.id], (err, rows) => (err ? reject(err) : resolve(rows))
    ));
    const grAssignment = assignments.find((row) => row.area === 'selection' && row.code === 'GR');
    assert.match(redirectMessage(await sendForm(port, `${screenFieldsPath}/${grAssignment.id}/delete`, 'POST', {}, [sessionCookie])), /Screen field removed/, 'A screen field should be removable');
    assert.equal((await getMovementType('001')).order_type, '', 'Removing the order selection field clears the order type');
    assert.match(redirectMessage(await addScreenField('selection', 'GI', 1)), /Goods Issue added/, 'Goods Issue can be added once Goods Receipt is gone');
    assert.equal((await getMovementType('001')).order_type, 'GI', 'Updated order type should be stored');

    const quantityAssignment = assignments.find((row) => row.area === 'input' && row.code === 'QUANTITY');
    assert.match(redirectMessage(await sendForm(port, `${screenFieldsPath}/${quantityAssignment.id}`, 'POST', { sequence: 5, is_required: '1' }, [sessionCookie])), /Screen field updated/, 'A screen field should be editable');

    const designPage = await sendForm(port, `/movement-types/${putaway.id}`, 'GET', {}, [sessionCookie]);
    assert.match(designPage.body, /<h2>Screen design<\/h2>/, 'The detail page should show the screen design');
    assert.match(designPage.body, /<h3>Selection fields<\/h3>[\s\S]*Goods Issue[\s\S]*<h3>Input fields<\/h3>[\s\S]*Product[\s\S]*Batch[\s\S]*Quantity/, 'Fields should be listed by area in sequence order');

    // Functions run after posting; Create Batch is the first one offered.
    const functionsPath = `/movement-types/${putaway.id}/functions`;
    const createBatchFunction = await new Promise((resolve, reject) => db.get("SELECT id FROM movement_functions WHERE code = 'CREATE_BATCH'", (err, row) => (err ? reject(err) : resolve(row))));
    assert.ok(createBatchFunction, 'The Create Batch function should be seeded');
    assert.match(redirectMessage(await sendForm(port, functionsPath, 'POST', { function_id: createBatchFunction.id, sequence: 0 }, [sessionCookie])), /Sequence must be a positive whole number/, 'Function sequence must be positive');
    assert.match(redirectMessage(await sendForm(port, functionsPath, 'POST', { function_id: createBatchFunction.id, sequence: 1 }, [sessionCookie])), /Create Batch added to the functions/, 'A function should be added');
    assert.match(redirectMessage(await sendForm(port, functionsPath, 'POST', { function_id: createBatchFunction.id, sequence: 2 }, [sessionCookie])), /already a function of this movement type/, 'A function cannot be added twice');
    const functionsPage = await sendForm(port, `/movement-types/${putaway.id}`, 'GET', {}, [sessionCookie]);
    assert.match(functionsPage.body, /<h2>Functions<\/h2>[\s\S]*<td data-label="Function">Create Batch<\/td>/, 'The detail page should list the functions');
    assert.equal(
      (await new Promise((resolve, reject) => db.get('SELECT COUNT(*) AS n FROM movement_type_items WHERE movement_type_id = ?', [putaway.id], (err, row) => (err ? reject(err) : resolve(row))))).n,
      savedItems.length,
      'Updating the header should keep the items'
    );

    const refreshedPage = await sendForm(port, '/movement-types', 'GET', {}, [sessionCookie]);
    assert.match(refreshedPage.body, /Putaway/i, 'Movement type should appear in the list after creation');
    assert.match(refreshedPage.body, /<td data-label="Order Type">Goods Issue<\/td>/, 'The list should show the order type');
    assert.match(refreshedPage.body, new RegExp(`<td data-label="Items">${savedItems.length}</td>`), 'The list should show the item count');

    const sourceTypeId = typeA;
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
    assert.doesNotMatch(transactionsPage.body, /004 Parked/, 'Inactive movement types should not have a button');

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

    // Stock in a source space: goods issues and movements without an order can only offer and
    // move what the movement type's source spaces hold. Two spaces of source type A: one holds
    // 40 EA of MAT-1, the other is empty.
    const dbRunAsync = (sql, params = []) => new Promise((resolve, reject) => db.run(sql, params, (err) => (err ? reject(err) : resolve())));
    const sourceCategory = await new Promise((resolve, reject) => db.get(
      'SELECT id FROM resource_categories WHERE warehouse_id = ? ORDER BY id LIMIT 1', [warehouseId], (err, row) => (err ? reject(err) : resolve(row))
    ));
    await dbRunAsync(
      "INSERT INTO resources (warehouse_id, resource_category_id, resource_type_id, code, name) VALUES (?, ?, ?, 'SRC-1', 'SRC-1'), (?, ?, ?, 'SRC-EMPTY', 'SRC-EMPTY')",
      [warehouseId, sourceCategory.id, typeA, warehouseId, sourceCategory.id, typeA]
    );
    await dbRunAsync(
      "INSERT INTO inventory (warehouse_id, resource_id, product_id, batch, quantity, uom) SELECT ?, id, ?, '', 40, 'EA' FROM resources WHERE code = 'SRC-1'",
      [warehouseId, bolt.id]
    );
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
    assert.match(prompt.body, /Outbound Delivery number<\/span>/, 'Goods issue movements should ask for the outbound delivery');
    assert.match(prompt.body, /data-value="80000001"/, 'Open deliveries in the warehouse should be offered');
    assert.doesNotMatch(prompt.body, /data-value="80000002"/, 'Completed deliveries should not be offered');
    assert.doesNotMatch(prompt.body, /data-value="80000003"/, 'Deliveries in other warehouses should not be offered');
    assert.doesNotMatch(prompt.body, /<table class="resource-table">/, 'No order should be shown before one is entered');

    const withOrder = await sendForm(port, `/transactions/movements/${putaway.id}?document=80000001`, 'GET', {}, [sessionCookie]);
    assert.match(withOrder.body, /<td data-label="Space">SRC-1 \(40 EA\)<\/td>/, 'Outbound delivery items show the source space holding the most of the product');
    assert.match(withOrder.body, /Outbound Delivery 80000001/, 'The entered delivery should be shown');
    assert.match(withOrder.body, /Retail Customer/, 'The delivery header should be shown');
    assert.match(withOrder.body, /Steel Bolt/, 'The delivery items should be shown');
    assert.match(withOrder.body, /<td data-label="Issued Qty">20<\/td>/, 'Items should show the issued quantity');
    assert.match(withOrder.body, /<td data-label="Open"><strong>30<\/strong>/, 'Open quantity should be ordered minus issued');
    assert.match(withOrder.body, /<details class="transaction-group order-details">[\s\S]*Steel Bolt[\s\S]*<\/details>/, 'Items should be inside the collapsed order box');
    assert.doesNotMatch(withOrder.body, /movement-document-input/, 'The order input should be hidden once an order is selected');
    assert.match(withOrder.body, /name="product"/, 'The movement should ask for a product');
    assert.match(withOrder.body, /name="quantity"/, 'The movement should ask for a quantity');
    assert.match(withOrder.body, /name="product"[\s\S]*name="batch"[\s\S]*name="dest_resource"[\s\S]*name="quantity"/, 'Input fields should follow the screen design sequence');
    assert.match(withOrder.body, /<input type="text" id="movement-destination-input" name="dest_resource"[^>]*role="combobox"/, 'Destination resource should be one input that also opens a list');
    assert.doesNotMatch(withOrder.body, /movement-destination-select/, 'Destination resource should not have a second dropdown field');

    // Posting: the quantity is limited to what is still open (50 ordered, 20 issued → 30 open).
    const postPath = `/transactions/movements/${putaway.id}/post`;
    const post = (product, quantity) => sendForm(port, postPath, 'POST', { document: '80000001', product, quantity }, [sessionCookie]);
    const deliveryItem = () => new Promise((resolve, reject) => db.get(
      "SELECT i.processed_quantity, o.status FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.document_number = '80000001'",
      (err, row) => (err ? reject(err) : resolve(row))
    ));
    assert.match(redirectMessage(await post('MAT-1', '31')), /cannot be more than the open quantity of 30 EA/, 'Quantities above the open quantity should be rejected');
    assert.match(redirectMessage(await post('MAT-1', '0')), /greater than zero/, 'Zero quantities should be rejected');
    assert.match(redirectMessage(await post('NOPE', '1')), /Product NOPE is not on outbound delivery 80000001/, 'Products not on the order should be rejected');
    const badDestination = await sendForm(port, postPath, 'POST', { document: '80000001', product: 'MAT-1', quantity: '1', dest_resource: 'NOWHERE' }, [sessionCookie]);
    assert.match(redirectMessage(badDestination), /NOWHERE is not a destination space for this movement/, 'Unknown destination resources should be rejected');
    const badSource = await sendForm(port, postPath, 'POST', { document: '80000001', product: 'MAT-1', quantity: '1', source_resource: 'NOWHERE' }, [sessionCookie]);
    assert.match(redirectMessage(badSource), /NOWHERE is not a source space for this movement/, 'Unknown source spaces should be rejected');
    const emptySource = await sendForm(port, postPath, 'POST', { document: '80000001', product: 'MAT-1', quantity: '1', source_resource: 'SRC-EMPTY' }, [sessionCookie]);
    assert.match(redirectMessage(emptySource), /There is no stock of MAT-1 in SRC-EMPTY/, 'A goods issue cannot take stock from an empty source space');
    const tooMuch = await sendForm(port, postPath, 'POST', { document: '80000001', product: 'MAT-1', quantity: '30', source_resource: 'SRC-1', batch: 'B9' }, [sessionCookie]);
    assert.match(redirectMessage(tooMuch), /There is no stock of MAT-1 batch B9 in SRC-1/, 'Source stock is checked per batch');
    assert.equal((await deliveryItem()).processed_quantity, 20, 'Rejected posts should not change the order');

    const partial = await post('mat-1', '10');
    assert.match(redirectMessage(partial), /Issued 10 EA of MAT-1\./, 'A valid quantity should be posted');
    const fromSource = await sendForm(port, postPath, 'POST', { document: '80000001', product: 'MAT-1', quantity: '1', source_resource: 'src-1' }, [sessionCookie]);
    assert.match(redirectMessage(fromSource), /Issued 1 EA of MAT-1 from SRC-1\./, 'Posting names the source space');
    await dbRunAsync("UPDATE order_items SET processed_quantity = processed_quantity - 1 WHERE order_id = (SELECT id FROM orders WHERE document_number = '80000001')");

    // Create Batch ran on both posts: without a Batch entered, batches are numbered automatically.
    assert.match(redirectMessage(partial), /Batch B00000001 created\./, 'Create Batch should number a batch when none is entered');
    assert.match(redirectMessage(fromSource), /Batch B00000002 created\./, 'Each posting creates its own batch');

    // With a Batch entered, that number is used — once per product.
    await dbRunAsync(
      "INSERT INTO inventory (warehouse_id, resource_id, product_id, batch, quantity, uom) SELECT ?, id, ?, 'LOT-7', 5, 'EA' FROM resources WHERE code = 'SRC-1'",
      [warehouseId, bolt.id]
    );
    const lotPost = () => sendForm(port, postPath, 'POST', { document: '80000001', product: 'MAT-1', quantity: '1', batch: 'lot-7', source_resource: 'SRC-1', dest_resource: '' }, [sessionCookie]);
    assert.match(redirectMessage(await lotPost()), /Batch LOT-7 created\./, 'Create Batch should use the Batch entered');
    const duplicateLot = await lotPost();
    assert.match(redirectMessage(duplicateLot), /Batch LOT-7 already exists for product MAT-1/, 'A batch number can only be created once per product');
    await dbRunAsync("UPDATE order_items SET processed_quantity = processed_quantity - 1 WHERE order_id = (SELECT id FROM orders WHERE document_number = '80000001')");
    assert.equal((await deliveryItem()).processed_quantity, 30, 'A rejected Create Batch should not post anything');

    const lotRow = await new Promise((resolve, reject) => db.get("SELECT * FROM batches WHERE batch_number = 'LOT-7'", (err, row) => (err ? reject(err) : resolve(row))));
    assert.equal(lotRow.quantity, 1, 'The batch keeps the quantity entered');
    assert.equal(lotRow.document_number, '80000001', 'The batch keeps the order');
    assert.deepEqual(JSON.parse(lotRow.details).find((input) => input.code === 'SOURCE_RESOURCE').value, 'SRC-1', 'The batch keeps every input field entered');

    const batchReport = await sendForm(port, '/reports/batches', 'GET', {}, [sessionCookie]);
    assert.equal(batchReport.statusCode, 200, 'The batch report should load');
    assert.match(batchReport.body, /href="\/reports\/batches"/, 'Reports should link to the batch report');
    assert.match(batchReport.body, /LOT-7[\s\S]*B00000002[\s\S]*B00000001/, 'The batch report should list batches, newest first');
    const batchDetail = await sendForm(port, `/reports/batches/${lotRow.id}`, 'GET', {}, [sessionCookie]);
    assert.match(batchDetail.body, /<h2>Batch LOT-7<\/h2>/, 'A batch should have a detail page');
    assert.match(batchDetail.body, /<td data-label="Field">Source Space<\/td>\s*<td data-label="Value">SRC-1<\/td>/, 'The batch detail should show the input fields entered');
    assert.match(batchDetail.body, /Outbound Delivery[\s\S]*80000001/, 'The batch detail should show the order');
    assert.match(partial.headers.location, /document=80000001/, 'Partial posts should stay on the order');

    // Reports group on Transactions: stock by product and by space.
    const reportsGroupPage = await sendForm(port, '/transactions', 'GET', {}, [sessionCookie]);
    assert.match(reportsGroupPage.body, /Reports[\s\S]*href="\/transactions\/stock\/product"[\s\S]*href="\/transactions\/stock\/space"/, 'Transactions should offer the stock searches under Reports');
    const productSearch = await sendForm(port, '/transactions/stock/product?product=mat-1', 'GET', {}, [sessionCookie]);
    assert.equal(productSearch.statusCode, 200, 'Search by product should load');
    // Goods issues took the stock out of SRC-1: 40 - 10 - 1 with no batch, 5 - 1 of LOT-7.
    assert.match(productSearch.body, /SRC-1[\s\S]*LOT-7[\s\S]*>4<\/td>/, 'Search by product lists spaces, batches and quantities');
    assert.match(productSearch.body, /Total 33 EA/, 'Search by product totals the quantity');
    assert.doesNotMatch(productSearch.body, /SRC-EMPTY<\/strong><\/a>/, 'Spaces without the product are not listed');
    const spaceSearch = await sendForm(port, '/transactions/stock/space?space=src-1', 'GET', {}, [sessionCookie]);
    assert.match(spaceSearch.body, /MAT-1<\/strong><\/a>[\s\S]*>29<\/td>/, 'Search by space lists its products and quantities');
    const unknownSpace = await sendForm(port, '/transactions/stock/space?space=NOPE', 'GET', {}, [sessionCookie]);
    assert.match(unknownSpace.body, /Space NOPE was not found/, 'Unknown spaces are reported');

    // Space page: every column sorts and has a filter.
    const spacePage = await sendForm(port, '/resources', 'GET', {}, [sessionCookie]);
    assert.equal(spacePage.statusCode, 200, 'The Space page should load');
    assert.equal((spacePage.body.match(/<th data-sort="text">/g) || []).length, 7, 'Every Space column should sort');
    assert.match(spacePage.body, /id="print-space-labels"/, 'The Space page offers to print labels');
    const srcSpace = await new Promise((resolve, reject) => db.get("SELECT id FROM resources WHERE code = 'SRC-1'", (err, row) => (err ? reject(err) : resolve(row))));
    assert.match(spacePage.body, new RegExp(`href="/resources/labels\\?ids=${srcSpace.id}"`), 'Each space has a print label button');
    const labelPage = await sendForm(port, `/resources/labels?ids=${srcSpace.id},abc`, 'GET', {}, [sessionCookie]);
    assert.equal(labelPage.statusCode, 200, 'The label page should load');
    assert.match(labelPage.body, /<div class="label-name">SRC-1<\/div>[\s\S]*<svg class="barcode"[^>]*aria-label="Barcode SRC-1"/, 'A label shows the space name and a barcode');
    assert.doesNotMatch(labelPage.body, /class="label-code"/, 'The name is not repeated under the barcode');
    // Code 128: start B + 5 characters + checksum = 7 symbols of 3 bars each, plus the stop's 4 bars.
    assert.equal((labelPage.body.match(/<rect x=/g) || []).length, 7 * 3 + 4, 'The barcode has the Code 128 bars for its text');
    assert.match(labelPage.body, /1 label</, 'Only valid ids are printed');
    assert.equal((spacePage.body.match(/class="input column-filter"/g) || []).length, 7, 'Every Space column should have a filter');
    assert.match(spacePage.body, /<option value="Active">Active<\/option>/, 'List filters offer the values present');
    assert.deepEqual(await deliveryItem(), { processed_quantity: 30, status: 'In Progress' }, 'The issued quantity should increase');

    const rest = await post('MAT-1', '20');
    assert.match(redirectMessage(rest), /Outbound Delivery 80000001 is now completed/, 'Posting the last open quantity should complete the order');
    assert.doesNotMatch(rest.headers.location, /document=/, 'A completed order should not stay selected');
    assert.deepEqual(await deliveryItem(), { processed_quantity: 50, status: 'Completed' }, 'The order should be completed');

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

    const binTransferId = (await getMovementType('002')).id;
    const noDesign = await sendForm(port, `/transactions/movements/${binTransferId}`, 'GET', {}, [sessionCookie]);
    assert.match(noDesign.body, /has no screen design yet/, 'A movement type without a screen design should say so');

    // A movement type without an order follows its screen design too: Batch selection, then inputs.
    const binFieldsPath = `/movement-types/${binTransferId}/screen-fields`;
    const addBinField = (area, code, sequence) => getScreenFieldId(area, code).then((id) => sendForm(port, binFieldsPath, 'POST', { screen_field_id: id, sequence, is_required: '1' }, [sessionCookie]));
    await addBinField('selection', 'BATCH', 1);
    await addBinField('input', 'QUANTITY', 1);
    await addBinField('input', 'PRODUCT', 2);
    const noOrderType = await sendForm(port, `/transactions/movements/${binTransferId}`, 'GET', {}, [sessionCookie]);
    assert.doesNotMatch(noOrderType.body, /name="document"/, 'Movements without an order type should not ask for an order');
    assert.match(noOrderType.body, /<span>Batch<\/span>[\s\S]*name="batch"/, 'The selection step should show the Batch selection field');
    assert.doesNotMatch(noOrderType.body, /name="quantity"/, 'Input fields wait until the selection is made');
    const missingBatch = await sendForm(port, `/transactions/movements/${binTransferId}?selected=1`, 'GET', {}, [sessionCookie]);
    assert.match(missingBatch.body, /Enter Batch\./, 'Required selection fields must be filled');
    const selectedBatch = await sendForm(port, `/transactions/movements/${binTransferId}?selected=1&batch=b1`, 'GET', {}, [sessionCookie]);
    assert.match(selectedBatch.body, /Batch B1/, 'The chosen selection should be shown');
    assert.match(selectedBatch.body, /name="quantity"[\s\S]*name="product"/, 'Input fields should follow the screen design sequence');
    assert.match(selectedBatch.body, /<span>Batch<\/span>|Batch B1/, 'The batch selection should carry over');
    const noBatchFilter = await sendForm(port, `/transactions/movements/${binTransferId}?selected=1&batch=`, 'GET', {}, [sessionCookie]);
    assert.match(noBatchFilter.body, /Enter Batch\./, 'Batch stays required');
    // Batch B1 has no stock in the source spaces, so nothing can be offered; unbatched stock is offered once the batch selection is optional.
    assert.doesNotMatch(selectedBatch.body, /data-value="MAT-1"/, 'Products are limited to source stock of the selected batch');
    const batchAssignment = await new Promise((resolve, reject) => db.get(
      "SELECT m.id FROM movement_type_screen_fields m JOIN screen_fields f ON f.id = m.screen_field_id WHERE m.movement_type_id = ? AND f.area = 'selection' AND f.code = 'BATCH'",
      [binTransferId], (err, row) => (err ? reject(err) : resolve(row))
    ));
    await sendForm(port, `${binFieldsPath}/${batchAssignment.id}`, 'POST', { sequence: 1 }, [sessionCookie]);
    const anyBatch = await sendForm(port, `/transactions/movements/${binTransferId}?selected=1`, 'GET', {}, [sessionCookie]);
    assert.match(anyBatch.body, /data-value="MAT-1"/, 'Without an order the products in stock in the source spaces are offered');

    // A movement without an order posts too: stock moves from the source to the destination space.
    assert.match(anyBatch.body, /<button type="submit" class="btn btn-primary small-btn" >Post<\/button>/, 'Movements without an order can be posted');
    await addBinField('input', 'SOURCE_RESOURCE', 3);
    const binPostPath = `/transactions/movements/${binTransferId}/post`;
    const noDestination = await sendForm(port, binPostPath, 'POST', { product: 'MAT-1', quantity: '5', source_resource: 'SRC-1' }, [sessionCookie]);
    assert.match(redirectMessage(noDestination), /Add a Destination Space input field/, 'A movement with several destination spaces must ask for one');
    assert.match(noDestination.headers.location, /selected=1/, 'Errors return to the input step');
    await addBinField('input', 'DEST_RESOURCE', 4);
    const sameSpace = await sendForm(port, binPostPath, 'POST', { product: 'MAT-1', quantity: '5', source_resource: 'SRC-1', dest_resource: 'SRC-1' }, [sessionCookie]);
    assert.match(redirectMessage(sameSpace), /cannot be the same/, 'Stock cannot be moved onto itself');
    const transfer = await sendForm(port, binPostPath, 'POST', { product: 'mat-1', quantity: '5', source_resource: 'SRC-1', dest_resource: 'SRC-EMPTY' }, [sessionCookie]);
    assert.match(redirectMessage(transfer), /Moved 5 EA of MAT-1 from SRC-1 to SRC-EMPTY\. Posting P\d{8}\./, 'A movement without an order should post');
    const stockOf = (code) => new Promise((resolve, reject) => db.get(
      "SELECT SUM(i.quantity) AS quantity FROM inventory i JOIN resources r ON r.id = i.resource_id WHERE r.code = ? AND i.batch = ''", [code], (err, row) => (err ? reject(err) : resolve(row.quantity))
    ));
    // SRC-1 held 9 without a batch after the goods issues (40 - 10 - 1 - 20).
    assert.equal(await stockOf('SRC-1'), 4, 'The source space gives up the stock');
    assert.equal(await stockOf('SRC-EMPTY'), 5, 'The destination space receives the stock');

    // Posting log: every posting, newest first.
    const postingLog = await sendForm(port, '/reports/posting-log', 'GET', {}, [sessionCookie]);
    assert.equal(postingLog.statusCode, 200, 'The posting log should load');
    assert.match(postingLog.body, /href="\/reports\/posting-log"/, 'Reports should link to the posting log');
    assert.match(postingLog.body, /002 Bin transfer[\s\S]*MAT-1[\s\S]*>5<\/td>[\s\S]*SRC-1[\s\S]*SRC-EMPTY[\s\S]*001 Putaway[\s\S]*80000001/, 'The posting log lists movements with and without an order, newest first');
    const logLines = await new Promise((resolve, reject) => db.all('SELECT * FROM posting_log', (err, rows) => (err ? reject(err) : resolve(rows))));
    assert.equal(logLines.length, 5, 'Each posting is logged once (four goods issues and one transfer)');
    assert.deepEqual(logLines.map((line) => line.posting_number), [1, 2, 3, 4, 5], 'Postings are numbered in order');

    // Order flow: goods issue movements run in code order (000 Pick → 001 Putaway); each step can
    // only process what the step before it did, and only the last one completes the delivery.
    await dbRunAsync("INSERT INTO movement_types (code, name, description, is_active, order_type) VALUES ('000', 'Pick', 'Pick', 1, 'GI')");
    const pick = await getMovementType('000');
    await dbRunAsync(
      `INSERT INTO movement_type_items (movement_type_id, source_resource_type_id, destination_resource_type_id, priority)
       SELECT ?, source_resource_type_id, destination_resource_type_id, priority FROM movement_type_items WHERE movement_type_id = ?`,
      [pick.id, putaway.id]
    );
    await dbRunAsync(
      `INSERT INTO movement_type_screen_fields (movement_type_id, screen_field_id, sequence, is_required)
       SELECT ?, id, sort_order, 1 FROM screen_fields WHERE (area = 'selection' AND code = 'GI') OR (area = 'input' AND code IN ('PRODUCT', 'QUANTITY'))`,
      [pick.id]
    );
    const flowPath = await createIssue('80000005', warehouseId, 'Open');
    await sendForm(port, `${flowPath}/items`, 'POST', { item_number: '10', product_id: bolt.id, quantity: '3' }, [sessionCookie]);
    const flowItem = () => new Promise((resolve, reject) => db.get(
      "SELECT i.processed_quantity, o.status FROM order_items i JOIN orders o ON o.id = i.order_id WHERE o.document_number = '80000005'",
      (err, row) => (err ? reject(err) : resolve(row))
    ));
    const flowPost = (movementId, quantity) => sendForm(port, `/transactions/movements/${movementId}/post`, 'POST', { document: '80000005', product: 'MAT-1', quantity }, [sessionCookie]);
    const notReady = await sendForm(port, `/transactions/movements/${putaway.id}?document=80000005`, 'GET', {}, [sessionCookie]);
    assert.match(notReady.body, /Nothing on this outbound delivery is ready for Putaway yet\. Post Pick first\./, 'A later step waits for the step before it');
    assert.match(redirectMessage(await flowPost(putaway.id, '1')), /nothing ready for Putaway yet\. Post Pick first/, 'A later step cannot post before the step before it');
    assert.match(redirectMessage(await flowPost(pick.id, '2')), /Issued 2 EA of MAT-1\./, 'The first step posts against the delivery');
    assert.deepEqual(await flowItem(), { processed_quantity: 0, status: 'In Progress' }, 'An earlier step does not issue or complete the delivery');
    const readyPage = await sendForm(port, `/transactions/movements/${putaway.id}?document=80000005`, 'GET', {}, [sessionCookie]);
    assert.match(readyPage.body, /<td data-label="Pick Qty">2<\/td>[\s\S]*<td data-label="Open"><strong>2<\/strong>/, 'A later step shows what the step before it did as open');
    assert.match(redirectMessage(await flowPost(putaway.id, '3')), /open quantity of 2 EA/, 'A later step cannot process more than the step before it');
    assert.match(redirectMessage(await flowPost(pick.id, '1')), /Issued 1 EA/, 'The first step finishes');
    assert.deepEqual(await flowItem(), { processed_quantity: 0, status: 'In Progress' }, 'Finishing an earlier step does not complete the delivery');
    assert.match(redirectMessage(await flowPost(putaway.id, '3')), /Outbound Delivery 80000005 is now completed/, 'The last step completes the delivery');
    assert.deepEqual(await flowItem(), { processed_quantity: 3, status: 'Completed' }, 'The last step issues the quantity');
    await dbRunAsync("UPDATE movement_types SET is_active = 0 WHERE code = '000'");

    // Orders group: a completed outbound delivery is handed to a truck and marked Delivered.
    const ordersGroup = await sendForm(port, '/transactions', 'GET', {}, [sessionCookie]);
    assert.match(ordersGroup.body, /Orders<\/h3>[\s\S]*href="\/transactions\/orders\/goods-issue"/, 'Transactions should offer Goods Issue under Orders');
    assert.match(ordersGroup.body, /Orders<\/h3>[\s\S]*href="\/transactions\/orders\/goods-receipt"/, 'Transactions should offer Goods Receipt under Orders');
    const grLookupEmpty = await sendForm(port, '/transactions/orders/goods-receipt', 'GET', {}, [sessionCookie]);
    assert.match(grLookupEmpty.body, /<h2>Goods Receipt<\/h2>[\s\S]*Purchase Order number/, 'Goods Receipt asks for the purchase order');
    assert.doesNotMatch(grLookupEmpty.body, /data-value="80000005"/, 'Goods Receipt only offers purchase orders');
    const grMissing = await sendForm(port, '/transactions/orders/goods-receipt?document=80000005', 'GET', {}, [sessionCookie]);
    assert.match(grMissing.body, /Purchase Order 80000005 was not found/, 'An outbound delivery is not found as a purchase order');
    await sendForm(port, '/partners', 'POST', { code: 'V1', name: 'Bolt Supplier', partner_type: 'Vendor' }, [sessionCookie]);
    const vendor = await new Promise((resolve, reject) => db.get("SELECT id FROM partners WHERE code = 'V1'", (err, row) => (err ? reject(err) : resolve(row))));
    const receiptPath = (await sendForm(port, '/goods-receipts', 'POST', { document_number: '4500000009', warehouse_id: warehouseId, partner_id: vendor.id, status: 'Open' }, [sessionCookie])).headers.location.split('?')[0];
    await sendForm(port, `${receiptPath}/items`, 'POST', { item_number: '10', product_id: bolt.id, quantity: '7', processed_quantity: '2' }, [sessionCookie]);
    const grLookup = await sendForm(port, '/transactions/orders/goods-receipt?document=4500000009', 'GET', {}, [sessionCookie]);
    assert.match(grLookup.body, /Purchase Order 4500000009[\s\S]*Vendor[\s\S]*Bolt Supplier[\s\S]*Received Qty[\s\S]*Steel Bolt[\s\S]*>7<\/td>[\s\S]*>2<\/td>/, 'Goods Receipt shows the purchase order details');
    assert.doesNotMatch(grLookup.body, /truck_number|Bill of Lading/, 'Goods receipts have no truck or Bill of Lading');
    const giOrderPath = '/transactions/orders/goods-issue';
    const giLookup = await sendForm(port, `${giOrderPath}?document=80000005`, 'GET', {}, [sessionCookie]);
    assert.match(giLookup.body, /data-value="80000005"/, 'Deliveries in the warehouse are offered');
    assert.match(giLookup.body, /Outbound Delivery 80000005[\s\S]*order-status-completed[\s\S]*Steel Bolt/, 'The delivery details are shown');
    assert.match(giLookup.body, /name="truck_number"[\s\S]*>Delivered<\/button>[\s\S]*Print Bill of Lading/, 'A completed delivery asks for the truck number');
    const giId = /goods-issue\/(\d+)\/deliver/.exec(giLookup.body)[1];
    await createIssue('80000006', warehouseId, 'Open');
    const openLookup = await sendForm(port, `${giOrderPath}?document=80000006`, 'GET', {}, [sessionCookie]);
    assert.doesNotMatch(openLookup.body, /name="truck_number"/, 'Only completed deliveries can be delivered');
    assert.match(openLookup.body, /can be delivered once it is completed/, 'An open delivery says why it cannot be delivered yet');    assert.match(redirectMessage(await sendForm(port, `${giOrderPath}/${giId}/deliver`, 'POST', { truck_number: ' ' }, [sessionCookie])), /Enter the truck number/, 'The truck number is required');
    const delivered = await sendForm(port, `${giOrderPath}/${giId}/deliver`, 'POST', { truck_number: 'ka01ab1234' }, [sessionCookie]);
    assert.match(redirectMessage(delivered), /80000005 delivered on truck KA01AB1234/, 'The delivery is marked delivered');
    const deliveredRow = await new Promise((resolve, reject) => db.get("SELECT status, truck_number, delivered_at FROM orders WHERE document_number = '80000005'", (err, row) => (err ? reject(err) : resolve(row))));
    assert.equal(deliveredRow.status, 'Delivered', 'The status changes to Delivered');
    assert.equal(deliveredRow.truck_number, 'KA01AB1234', 'The truck number is stored');
    assert.ok(deliveredRow.delivered_at, 'The delivery time is stored');
    assert.match(redirectMessage(await sendForm(port, `${giOrderPath}/${giId}/deliver`, 'POST', { truck_number: 'X' }, [sessionCookie])), /is delivered; only completed/, 'A delivery cannot be delivered twice');
    const bol = await sendForm(port, `${giOrderPath}/${giId}/bill-of-lading`, 'GET', {}, [sessionCookie]);
    assert.equal(bol.statusCode, 200, 'The Bill of Lading should load');
    assert.match(bol.body, /BILL OF LADING[\s\S]*BL-80000005[\s\S]*Retail Customer[\s\S]*KA01AB1234[\s\S]*MAT-1[\s\S]*Steel Bolt[\s\S]*>3<\/td>/, 'The Bill of Lading lists the parties, truck and issued items');
    const openRow = await new Promise((resolve, reject) => db.get("SELECT id FROM orders WHERE document_number = '80000006'", (err, row) => (err ? reject(err) : resolve(row))));
    const earlyBol = await sendForm(port, `${giOrderPath}/${openRow.id}/bill-of-lading`, 'GET', {}, [sessionCookie]);
    assert.match(redirectMessage(earlyBol), /once the delivery is completed/, 'An open delivery has no Bill of Lading yet');
    const earlyDeliver = await sendForm(port, `${giOrderPath}/${openRow.id}/deliver`, 'POST', { truck_number: 'X' }, [sessionCookie]);
    assert.match(redirectMessage(earlyDeliver), /is open; only completed deliveries can be delivered/, 'An open delivery cannot be delivered');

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
