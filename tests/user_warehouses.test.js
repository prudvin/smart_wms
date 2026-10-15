const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

process.env.DB_PATH = path.join(__dirname, '..', 'data', 'user_warehouses_test.db');
fs.rmSync(process.env.DB_PATH, { force: true });
const { app, initializeDatabase, db } = require('../server.js');

async function sendForm(serverPort, route, method, formData, cookies = []) {
  // Arrays become repeated fields, as a browser sends multiple checked checkboxes.
  const params = new URLSearchParams();
  Object.entries(formData).forEach(([key, value]) => {
    (Array.isArray(value) ? value : [value]).forEach((item) => params.append(key, item));
  });
  const payload = params.toString();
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

async function login(port, username, password) {
  const response = await sendForm(port, '/login', 'POST', { username, password });
  return [response.headers['set-cookie'][0].split(';')[0]];
}

(async () => {
  let server;
  try {
    await initializeDatabase();
    server = app.listen(0);
    const port = server.address().port;
    const admin = await login(port, 'superuser', 'welcome5');

    const [main] = await query("SELECT id FROM warehouses WHERE code = 'WH_MAIN'");
    const [returns] = await query("SELECT id FROM warehouses WHERE code = 'WH_RETURN'");
    const [superuserRow] = await query("SELECT all_warehouses FROM users WHERE username = 'superuser'");
    assert.equal(superuserRow.all_warehouses, 1, 'The superuser should have access to all warehouses');

    const usersPage = await sendForm(port, '/users', 'GET', {}, admin);
    assert.match(usersPage.body, /All warehouses, including ones added later/, 'User form should offer access to all warehouses');
    assert.match(usersPage.body, /name="warehouse_ids" value="\d+"/, 'User form should list warehouses');

    const noWarehouse = await sendForm(port, '/users', 'POST', {
      username: 'nobody', full_name: 'No Warehouse', password: 'secret1', roles: 'inventory'
    }, admin);
    assert.match(redirectMessage(noWarehouse), /at least one warehouse/i, 'Users must be assigned a warehouse');
    assert.equal((await query("SELECT id FROM users WHERE username = 'nobody'")).length, 0, 'Rejected users should not be created');

    const badWarehouse = await sendForm(port, '/users', 'POST', {
      username: 'ghost', full_name: 'Ghost', password: 'secret1', roles: 'inventory', warehouse_ids: '9999'
    }, admin);
    assert.match(redirectMessage(badWarehouse), /no longer exists/i, 'Unknown warehouses should be rejected');

    const createMain = await sendForm(port, '/users', 'POST', {
      username: 'maincounter', full_name: 'Main Counter', password: 'secret1', roles: 'inventory', warehouse_ids: String(main.id)
    }, admin);
    assert.match(redirectMessage(createMain), /created successfully/i, 'User with one warehouse should be created');
    const [mainUser] = await query("SELECT id, all_warehouses FROM users WHERE username = 'maincounter'");
    assert.equal(mainUser.all_warehouses, 0);
    assert.deepEqual((await query('SELECT warehouse_id FROM user_warehouses WHERE user_id = ?', [mainUser.id])).map((row) => row.warehouse_id), [main.id]);

    const createAll = await sendForm(port, '/users', 'POST', {
      username: 'roamer', full_name: 'Roaming Counter', password: 'secret1', roles: 'inventory', all_warehouses: '1', warehouse_ids: String(main.id)
    }, admin);
    assert.match(redirectMessage(createAll), /created successfully/i, 'User with all warehouses should be created');
    const [roamer] = await query("SELECT id, all_warehouses FROM users WHERE username = 'roamer'");
    assert.equal(roamer.all_warehouses, 1);
    assert.equal((await query('SELECT * FROM user_warehouses WHERE user_id = ?', [roamer.id])).length, 0, 'All-warehouse users need no individual assignments');

    const listed = await sendForm(port, '/users', 'GET', {}, admin);
    assert.match(listed.body, /All warehouses<\/span>/, 'The user list should show all-warehouse access');
    assert.match(listed.body, /data-warehouse-ids="\d+"/, 'Edit buttons should carry the assigned warehouses');

    // Location access during counts follows the warehouse assignment.
    const mainCounter = await login(port, 'maincounter', 'secret1');
    const [mainBin] = await query("SELECT r.id FROM resources r WHERE r.code = 'BIN-001'");
    const [returnBin] = await query("SELECT r.id FROM resources r WHERE r.code = 'BIN-002'");
    // With only one warehouse, Transactions skips the picker and selects it.
    const mainHome = await sendForm(port, '/transactions', 'GET', {}, mainCounter);
    assert.match(mainHome.body, /Warehouse:<\/span>\s*<strong>WH_MAIN/, 'A single warehouse should be selected automatically');
    assert.doesNotMatch(mainHome.body, /href="\/transactions\/warehouse">Change/, 'There is nothing to change with a single warehouse');
    const mainPicker = await sendForm(port, '/transactions/warehouse', 'GET', {}, mainCounter);
    assert.equal(mainPicker.headers.location, '/transactions', 'The picker should be skipped with a single warehouse');
    const pick = await sendForm(port, '/transactions/cycle-count', 'GET', {}, mainCounter);
    assert.match(pick.body, /BIN-001/, 'Users should see locations in their warehouses');
    assert.doesNotMatch(pick.body, /BIN-002/, 'Users should not see locations in other warehouses');
    const blocked = await sendForm(port, `/transactions/cycle-count?resource_id=${returnBin.id}`, 'GET', {}, mainCounter);
    assert.match(redirectMessage(blocked), /valid location in this warehouse/i, 'Users cannot open a count in another warehouse');
    const blockedPost = await sendForm(port, '/transactions/cycle-count', 'POST', { resource_id: returnBin.id, confirm_empty: '1' }, mainCounter);
    assert.match(redirectMessage(blockedPost), /valid location in this warehouse/i, 'Users cannot submit a count in another warehouse');

    // A warehouse created later is covered by "all warehouses" but not by individual assignments.
    await sendForm(port, '/warehouses', 'POST', { code: 'WH_NEW', name: 'New Warehouse', address: '1 Test Road' }, admin);
    const [newWarehouse] = await query("SELECT id FROM warehouses WHERE code = 'WH_NEW'");
    assert.ok(newWarehouse, 'A new warehouse should be created');
    const [category] = await query("SELECT id FROM resource_categories WHERE code = 'BIN'");
    const [type] = await query("SELECT id FROM resource_types WHERE code = 'STORAGE'");
    await new Promise((resolve, reject) => db.run(
      "INSERT INTO resources (warehouse_id, resource_category_id, resource_type_id, code, name) VALUES (?, ?, ?, 'BIN-NEW', 'New Bin')",
      [newWarehouse.id, category.id, type.id], (err) => (err ? reject(err) : resolve())
    ));
    const roamerCookies = await login(port, 'roamer', 'secret1');
    const roamerPicker = await sendForm(port, '/transactions', 'GET', {}, roamerCookies);
    assert.match(roamerPicker.body, new RegExp('name="warehouse_id" value="' + newWarehouse.id + '"'), 'New warehouses should appear in the picker for all-warehouse users');
    await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: newWarehouse.id }, roamerCookies);
    assert.match((await sendForm(port, '/transactions/cycle-count', 'GET', {}, roamerCookies)).body, /BIN-NEW/, 'All-warehouse users should get new warehouses automatically');
    assert.doesNotMatch((await sendForm(port, '/transactions/cycle-count', 'GET', {}, mainCounter)).body, /BIN-NEW/, 'Assigned users should not get new warehouses automatically');

    // Editing replaces the assignment, and changes apply without logging in again.
    const edit = await sendForm(port, `/users/${mainUser.id}`, 'POST', {
      username: 'maincounter', full_name: 'Main Counter', roles: 'inventory', warehouse_ids: [String(main.id), String(returns.id)]
    }, admin);
    assert.match(redirectMessage(edit), /updated successfully/i, 'User warehouses should be editable');
    const switched = await sendForm(port, '/transactions/warehouse', 'POST', { warehouse_id: returns.id }, mainCounter);
    assert.equal(switched.headers.location, '/transactions', 'New access should apply immediately');
    assert.match((await sendForm(port, '/transactions/cycle-count', 'GET', {}, mainCounter)).body, /BIN-002/, 'Counts should follow the newly selected warehouse');
    assert.equal(mainBin.id > 0, true);

    const clearAll = await sendForm(port, `/users/${mainUser.id}`, 'POST', {
      username: 'maincounter', full_name: 'Main Counter', roles: 'inventory'
    }, admin);
    assert.match(redirectMessage(clearAll), /at least one warehouse/i, 'Editing cannot remove every warehouse');

    const [superuserId] = await query("SELECT id FROM users WHERE username = 'superuser'");
    await sendForm(port, `/users/${superuserId.id}`, 'POST', {
      username: 'superuser', full_name: 'Super User', roles: 'superuser', warehouse_ids: String(main.id)
    }, admin);
    const [superuserAfter] = await query("SELECT all_warehouses FROM users WHERE username = 'superuser'");
    assert.equal(superuserAfter.all_warehouses, 1, 'The primary administrator cannot be limited to some warehouses');

    await sendForm(port, `/users/${mainUser.id}/delete`, 'POST', {}, admin);
    assert.equal((await query('SELECT * FROM user_warehouses WHERE user_id = ?', [mainUser.id])).length, 0, 'Deleting a user should remove their warehouse assignments');

    console.log('User warehouses test passed');
    server.close();
    process.exit(0);
  } catch (error) {
    console.error('User warehouses test failed:', error.message);
    if (server) server.close();
    process.exit(1);
  }
})();
