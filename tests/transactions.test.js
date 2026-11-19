const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const bcrypt = require('bcryptjs');

process.env.DB_PATH = path.join(__dirname, '..', 'data', 'transactions_test.db');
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

function query(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
  });
}

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, (err) => (err ? reject(err) : resolve()));
  });
}

async function login(port, username, password) {
  const response = await sendForm(port, '/login', 'POST', { username, password });
  return { location: response.headers.location, cookies: [response.headers['set-cookie'][0].split(';')[0]] };
}

(async () => {
  let server;
  try {
    await initializeDatabase();
    server = app.listen(0);
    const port = server.address().port;

    const passwordHash = await bcrypt.hash('secret1', 10);
    await run("INSERT INTO users (username, password_hash, full_name, roles, is_active, all_warehouses) VALUES ('counter', ?, 'Cycle Counter', '[\"inventory\"]', 1, 1)", [passwordHash]);
    await run("INSERT INTO users (username, password_hash, full_name, roles, is_active, all_warehouses) VALUES ('viewer', ?, 'Report Viewer', '[\"reports\"]', 1, 1)", [passwordHash]);

    const admin = await login(port, 'superuser', 'welcome5');
    assert.equal(admin.location, '/dashboard', 'Superusers should land on the dashboard');

    await sendForm(port, '/products', 'POST', { code: 'MAT-1', name: 'Steel Bolt', base_uom: 'EA' }, admin.cookies);
    await sendForm(port, '/products', 'POST', { code: 'MAT-2', name: 'Steel Nut', base_uom: 'EA' }, admin.cookies);
    const [bin] = await query("SELECT id, warehouse_id FROM resources WHERE code = 'BIN-001'");
    const [bolt] = await query("SELECT id FROM products WHERE code = 'MAT-1'");
    const [nut] = await query("SELECT id FROM products WHERE code = 'MAT-2'");
    await run("INSERT INTO inventory (warehouse_id, resource_id, product_id, batch, quantity, uom) VALUES (?, ?, ?, 'B1', 4321, 'EA')", [bin.warehouse_id, bin.id, bolt.id]);

    const counter = await login(port, 'counter', 'secret1');
    assert.equal(counter.location, '/transactions', 'Users without admin roles should land on Transactions');

    const home = await sendForm(port, '/', 'GET', {}, counter.cookies);
    assert.equal(home.headers.location, '/transactions', 'The home page should send operators to Transactions');

    // The counter can use every warehouse, so Transactions asks for one first.
    const pickerPage = await sendForm(port, '/transactions', 'GET', {}, counter.cookies);
    assert.match(pickerPage.body, /Select warehouse/, 'Users with several warehouses should pick one first');
    assert.match(pickerPage.body, /name="warehouse_id" value="\d+"/, 'The picker should list the warehouses');
    assert.doesNotMatch(pickerPage.body, /href="\/transactions\/cycle-count"/, 'Options should wait until a warehouse is chosen');
    const tooEarly = await sendForm(port, '/transactions/cycle-count', 'GET', {}, counter.cookies);
    assert.match(redirectMessage(tooEarly), /Select a warehouse first/, 'Counts need a selected warehouse');
    const badWarehouse = await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: '9999' }, counter.cookies);
    assert.match(redirectMessage(badWarehouse), /select one of your warehouses/i, 'Unknown warehouses cannot be selected');
    const chosen = await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: bin.warehouse_id }, counter.cookies);
    assert.equal(chosen.headers.location, '/transactions', 'Choosing a warehouse should open Transactions');

    const transactionsPage = await sendForm(port, '/transactions', 'GET', {}, counter.cookies);
    assert.match(transactionsPage.body, /current-warehouse">\s*<strong>WH_MAIN/, 'Transactions should show the selected warehouse');
    assert.match(transactionsPage.body, /href="\/transactions\/warehouse" title="Change warehouse"/, 'Users with several warehouses can change it');
    assert.match(transactionsPage.body, /href="\/transactions\/cycle-count"/, 'Inventory users should see Cycle Count');
    assert.match(transactionsPage.body, /href="\/transactions\/blind-cycle-count"/, 'Inventory users should see Blind Cycle Count');

    const viewer = await login(port, 'viewer', 'secret1');
    await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: bin.warehouse_id }, viewer.cookies);
    const viewerPage = await sendForm(port, '/transactions', 'GET', {}, viewer.cookies);
    assert.match(viewerPage.body, /current-warehouse">/, 'The viewer should be past the warehouse picker');
    assert.doesNotMatch(viewerPage.body, /href="\/transactions\/cycle-count"/, 'Users without the inventory role should not see counts');
    const viewerCount = await sendForm(port, '/transactions/cycle-count', 'GET', {}, viewer.cookies);
    assert.match(redirectMessage(viewerCount), /do not have permission/i, 'Users without the inventory role cannot open a count');

    const pickPage = await sendForm(port, '/transactions/cycle-count', 'GET', {}, counter.cookies);
    assert.match(pickPage.body, /BIN-001/, 'Countable bins should be offered');

    const standardForm = await sendForm(port, `/transactions/cycle-count?resource_id=${bin.id}`, 'GET', {}, counter.cookies);
    assert.match(standardForm.body, /System Qty/, 'Standard counts should show the system quantity column');
    assert.match(standardForm.body, /4321/, 'Standard counts should show the system quantity');

    const blindForm = await sendForm(port, `/transactions/blind-cycle-count?resource_id=${bin.id}`, 'GET', {}, counter.cookies);
    assert.match(blindForm.body, /MAT-1/, 'Blind counts should still list the expected product');
    assert.doesNotMatch(blindForm.body, /System Qty|4321/, 'Blind counts must not reveal the system quantity');

    const missingLine = await sendForm(port, '/transactions/cycle-count', 'POST', { resource_id: bin.id }, counter.cookies);
    assert.match(redirectMessage(missingLine), /Enter a counted quantity for MAT-1/, 'Every expected line must be counted');

    const negative = await sendForm(port, '/transactions/cycle-count', 'POST', {
      resource_id: bin.id, 'lines[0][product_id]': bolt.id, 'lines[0][batch]': 'B1', 'lines[0][counted_quantity]': '-1'
    }, counter.cookies);
    assert.match(redirectMessage(negative), /zero or more/i, 'Negative counts should be rejected');

    const duplicate = await sendForm(port, '/transactions/cycle-count', 'POST', {
      resource_id: bin.id,
      'lines[0][product_id]': bolt.id, 'lines[0][batch]': 'B1', 'lines[0][counted_quantity]': '1',
      'lines[1][product_id]': bolt.id, 'lines[1][batch]': 'b1', 'lines[1][counted_quantity]': '2'
    }, counter.cookies);
    assert.match(redirectMessage(duplicate), /more than once/i, 'Duplicate product and batch lines should be rejected');

    const submitted = await sendForm(port, '/transactions/cycle-count', 'POST', {
      resource_id: bin.id,
      'lines[0][product_id]': bolt.id, 'lines[0][batch]': 'B1', 'lines[0][counted_quantity]': '4300',
      'lines[1][product_id]': nut.id, 'lines[1][batch]': 'n7', 'lines[1][counted_quantity]': '15',
      'lines[2][product_id]': '', 'lines[2][batch]': '', 'lines[2][counted_quantity]': '',
      notes: 'Shelf partly blocked'
    }, counter.cookies);
    assert.match(redirectMessage(submitted), /Cycle Count CC-\d{6} submitted for BIN-001/, 'Cycle count should be submitted');
    const countPath = submitted.headers.location.split('?')[0];

    const items = await query('SELECT * FROM cycle_count_items ORDER BY product_id');
    assert.equal(items.length, 2, 'Blank extra rows should be ignored');
    assert.equal(items[0].system_quantity, 4321, 'System quantity should be snapshotted on submit');
    assert.equal(items[0].counted_quantity, 4300);
    assert.equal(items[1].system_quantity, 0, 'Unexpected items should have a system quantity of zero');
    assert.equal(items[1].batch, 'N7', 'Batches should be stored in upper case');
    const [stockAfter] = await query('SELECT quantity FROM inventory WHERE product_id = ?', [bolt.id]);
    assert.equal(stockAfter.quantity, 4321, 'Submitting a count should not change stock');

    const detail = await sendForm(port, countPath, 'GET', {}, counter.cookies);
    assert.match(detail.body, /Variance/, 'Standard count results should show the variance');
    assert.match(detail.body, /-21/, 'Variance should be counted minus system quantity');

    const blindSubmitted = await sendForm(port, '/transactions/blind-cycle-count', 'POST', {
      resource_id: bin.id, 'lines[0][product_id]': bolt.id, 'lines[0][batch]': 'B1', 'lines[0][counted_quantity]': '4321'
    }, counter.cookies);
    const blindPath = blindSubmitted.headers.location.split('?')[0];
    assert.match(redirectMessage(blindSubmitted), /BCC-\d{6}/, 'Blind counts should be numbered BCC');

    const blindForCounter = await sendForm(port, blindPath, 'GET', {}, counter.cookies);
    assert.doesNotMatch(blindForCounter.body, /System Qty|Variance/, 'Blind counters should not see system quantities after submitting');
    const blindForAdmin = await sendForm(port, blindPath, 'GET', {}, admin.cookies);
    assert.match(blindForAdmin.body, /System Qty/, 'Admins should see system quantities on blind counts');

    const viewerDetail = await sendForm(port, countPath, 'GET', {}, viewer.cookies);
    assert.match(redirectMessage(viewerDetail), /not found/i, "Users cannot open other people's counts");

    const recent = await sendForm(port, '/transactions', 'GET', {}, counter.cookies);
    assert.match(recent.body, /My recent counts/, 'Operators should see their own recent counts');
    assert.match(recent.body, /CC-\d{6}/);

    const deleteProduct = await sendForm(port, `/products/${bolt.id}/delete`, 'POST', {}, admin.cookies);
    assert.match(redirectMessage(deleteProduct), /is in stock|cycle count history/i, 'Products with stock or counts should not be deletable');

    console.log('Transactions test passed');
    server.close();
    process.exit(0);
  } catch (error) {
    console.error('Transactions test failed:', error.message);
    if (server) server.close();
    process.exit(1);
  }
})();
