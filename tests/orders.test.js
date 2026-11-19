const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

process.env.DB_PATH = path.join(__dirname, '..', 'data', 'orders_test.db');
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

function queryOne(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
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
    const cookies = [loginRes.headers['set-cookie'][0].split(';')[0]];

    const dashboard = await sendForm(port, '/dashboard', 'GET', {}, cookies);
    assert.match(dashboard.body, /href="\/goods-receipts"/, 'Orders menu should include Goods Receipts');
    assert.match(dashboard.body, /href="\/goods-issues"/, 'Orders menu should include Goods Issues');
    const menuOrder = [...dashboard.body.matchAll(/class="menu-trigger"[^>]*>([^<▾]+)/g)].map((match) => match[1].trim());
    assert.deepEqual(menuOrder, ['Dashboard', 'Transactions', 'Orders', 'Master Data', 'Reports', 'Admin'], 'Menu should be in the agreed order');

    const transactionsPage = await sendForm(port, '/transactions', 'GET', {}, cookies);
    assert.equal(transactionsPage.statusCode, 200, 'Transactions page should load');
    assert.match(transactionsPage.body, /class="menu-item active">\s*<a class="menu-trigger" href="\/transactions"/, 'Transactions should be highlighted on its own page');

    await sendForm(port, '/partners', 'POST', { code: 'V100', name: 'Steel Supplier', partner_type: 'Vendor' }, cookies);
    await sendForm(port, '/partners', 'POST', { code: 'C200', name: 'Retail Customer', partner_type: 'Customer' }, cookies);
    await sendForm(port, '/products', 'POST', { code: 'MAT-1', name: 'Steel Bolt', base_uom: 'EA' }, cookies);

    const warehouse = await queryOne('SELECT id FROM warehouses ORDER BY id LIMIT 1');
    const vendor = await queryOne("SELECT id FROM partners WHERE code = 'V100'");
    const customer = await queryOne("SELECT id FROM partners WHERE code = 'C200'");
    const product = await queryOne("SELECT id FROM products WHERE code = 'MAT-1'");
    assert.ok(warehouse && vendor && customer && product, 'Master data should be set up');

    const listPage = await sendForm(port, '/goods-receipts', 'GET', {}, cookies);
    assert.equal(listPage.statusCode, 200, 'Goods receipt list should load');
    assert.match(listPage.body, /Purchase Order/, 'Goods receipt list should use purchase order labels');
    assert.match(listPage.body, /Steel Supplier/, 'Vendors should be offered on goods receipts');
    assert.doesNotMatch(listPage.body, /Retail Customer/, 'Customers should not be offered on goods receipts');

    const wrongPartner = await sendForm(port, '/goods-receipts', 'POST', {
      document_number: '4500000001', warehouse_id: warehouse.id, partner_id: customer.id, status: 'Open'
    }, cookies);
    assert.match(redirectMessage(wrongPartner), /valid vendor/i, 'Goods receipts should require a vendor');

    const createGr = await sendForm(port, '/goods-receipts', 'POST', {
      document_number: '4500000001', warehouse_id: warehouse.id, partner_id: vendor.id,
      document_date: '2026-09-28', planned_date: '2026-10-02', status: 'Open'
    }, cookies);
    const grPath = createGr.headers.location.split('?')[0];
    assert.match(grPath, /^\/goods-receipts\/\d+$/, 'Creating a goods receipt should open its detail page');

    const duplicateGr = await sendForm(port, '/goods-receipts', 'POST', {
      document_number: '4500000001', warehouse_id: warehouse.id, partner_id: vendor.id, status: 'Open'
    }, cookies);
    assert.match(redirectMessage(duplicateGr), /already exists/i, 'Duplicate purchase orders should be rejected');

    const addItem = await sendForm(port, `${grPath}/items`, 'POST', {
      item_number: '10', product_id: product.id, quantity: '100'
    }, cookies);
    assert.match(redirectMessage(addItem), /Item 10 added/, 'Item should be added');

    const item = await queryOne('SELECT * FROM order_items WHERE item_number = 10');
    assert.equal(item.uom, 'EA', 'Item UoM should default to the product base UoM');

    const duplicateItem = await sendForm(port, `${grPath}/items`, 'POST', {
      item_number: '10', product_id: product.id, quantity: '5'
    }, cookies);
    assert.match(redirectMessage(duplicateItem), /already exists/i, 'Duplicate item numbers should be rejected');

    const overReceived = await sendForm(port, `${grPath}/items/${item.id}`, 'POST', {
      item_number: '10', product_id: product.id, quantity: '100', processed_quantity: '150'
    }, cookies);
    assert.match(redirectMessage(overReceived), /between zero and the ordered quantity/i, 'Processed quantity cannot exceed ordered quantity');

    const updateItem = await sendForm(port, `${grPath}/items/${item.id}`, 'POST', {
      item_number: '10', product_id: product.id, quantity: '100', processed_quantity: '40', batch: 'b-01'
    }, cookies);
    assert.match(redirectMessage(updateItem), /Item 10 updated/, 'Item should be updated');

    const updateHeader = await sendForm(port, grPath, 'POST', {
      warehouse_id: warehouse.id, partner_id: vendor.id, document_date: '2026-09-28', planned_date: '2026-10-02',
      reference: 'DN-77', status: 'In Progress'
    }, cookies);
    assert.match(redirectMessage(updateHeader), /header updated/i, 'Header should be updated');

    const detailPage = await sendForm(port, grPath, 'GET', {}, cookies);
    assert.equal(detailPage.statusCode, 200, 'Goods receipt detail should load');
    assert.match(detailPage.body, /Steel Bolt/, 'Detail page should list the item');
    assert.match(detailPage.body, /B-01/, 'Batch should be stored in upper case');
    assert.match(detailPage.body, /DN-77/, 'Detail page should show the header reference');
    assert.match(detailPage.body, /value="20"/, 'Next item number should step by 10');

    const listWith = async (query) => (await sendForm(port, `/goods-receipts?${query}`, 'GET', {}, cookies)).body;
    assert.match(await listWith('status=In%20Progress'), />4500000001</, 'Status filter should include matching documents');
    assert.doesNotMatch(await listWith('status=Open'), />4500000001</, 'Status filter should exclude other statuses');
    assert.match(await listWith('planned_from=2026-10-01&planned_to=2026-10-02'), />4500000001</, 'Date range should be inclusive');
    assert.doesNotMatch(await listWith('planned_to=2026-10-01'), />4500000001</, 'Date filter should exclude later dates');
    assert.doesNotMatch(await listWith('planned_from=2026-10-03'), />4500000001</, 'Date filter should exclude earlier dates');
    assert.match(await listWith('status=Bogus&planned_from=not-a-date'), />4500000001</, 'Invalid filter values should be ignored');
    assert.match(await listWith('status=Open'), /match these filters/, 'An empty filtered list should say so');
    assert.match(await listWith(''), /data-sort="text"/, 'List columns should be sortable');
    assert.match(await listWith('product=mat-1'), />4500000001</, 'Product filter should match the product code');
    assert.match(await listWith('product=bolt'), />4500000001</, 'Product filter should match the product description');
    assert.doesNotMatch(await listWith('product=NOPE'), />4500000001</, 'Product filter should exclude orders without the product');
    assert.match(await listWith('product=NOPE'), /match these filters/, 'A product with no orders should say so');

    const grId = grPath.split('/').pop();
    const crossType = await sendForm(port, `/goods-issues/${grId}`, 'GET', {}, cookies);
    assert.match(redirectMessage(crossType), /not found/i, 'A goods receipt should not open as a goods issue');

    const deleteProduct = await sendForm(port, `/products/${product.id}/delete`, 'POST', {}, cookies);
    assert.match(redirectMessage(deleteProduct), /used on order items/i, 'Products used on orders should not be deletable');
    const deletePartner = await sendForm(port, `/partners/${vendor.id}/delete`, 'POST', {}, cookies);
    assert.match(redirectMessage(deletePartner), /used by orders/i, 'Partners used on orders should not be deletable');

    const giList = await sendForm(port, '/goods-issues', 'GET', {}, cookies);
    assert.match(giList.body, /Outbound Delivery/, 'Goods issue list should use outbound delivery labels');
    assert.match(giList.body, /Retail Customer/, 'Customers should be offered on goods issues');

    const createGi = await sendForm(port, '/goods-issues', 'POST', {
      document_number: '80000001', warehouse_id: warehouse.id, partner_id: customer.id, status: 'Open'
    }, cookies);
    assert.match(createGi.headers.location, /^\/goods-issues\/\d+/, 'Creating a goods issue should open its detail page');

    const deleteGr = await sendForm(port, `${grPath}/delete`, 'POST', {}, cookies);
    assert.match(redirectMessage(deleteGr), /deleted/i, 'Goods receipt should be deleted');
    const leftoverItems = await queryOne('SELECT COUNT(*) AS count FROM order_items');
    assert.equal(leftoverItems.count, 0, 'Deleting a document should delete its items');

    console.log('Orders test passed');
    server.close();
    process.exit(0);
  } catch (error) {
    console.error('Orders test failed:', error.message);
    if (server) server.close();
    process.exit(1);
  }
})();
