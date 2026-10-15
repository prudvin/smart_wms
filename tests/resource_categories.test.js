const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

process.env.DB_PATH = path.join(__dirname, '..', 'data', 'resource_categories_test.db');
const { app, initializeDatabase } = require('../server.js');

async function sendForm(serverPort, path, method, formData, cookies = []) {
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
      path,
      method,
      headers
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        resolve({
          statusCode: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString()
        });
      });
    });

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

(async () => {
  try {
    await initializeDatabase();
    const server = app.listen(0, async () => {
      const port = server.address().port;

      const loginRes = await sendForm(port, '/login', 'POST', {
        username: 'superuser',
        password: 'welcome5'
      });

      const sessionCookie = loginRes.headers['set-cookie'][0].split(';')[0];

      const pageResponse = await sendForm(port, '/resource-categories', 'GET', {}, [sessionCookie]);
      assert.equal(pageResponse.statusCode, 200, 'Resource category page should load successfully');
      assert.match(pageResponse.body, /<table[^>]*class="[^"]*resource-table[^"]*"/i, 'Resource category page should render a table view');
      assert.match(pageResponse.body, /Edit/i, 'Resource category table should include an edit action');
      assert.match(pageResponse.body, /Delete/i, 'Resource category table should include a delete action');
      assert.match(pageResponse.body, /value="inventory"/i, 'Resource actions should include inventory checkbox');
      assert.match(pageResponse.body, /value="consume"/i, 'Resource actions should include consume checkbox');
      assert.match(pageResponse.body, /value="generate"/i, 'Resource actions should include generate checkbox');

      const categoryRes = await sendForm(port, '/resource-categories', 'POST', {
        code: 'DUMMY',
        name: 'Dummy Category',
        description: 'Temporary hold area',
        allowed_actions: 'store inventory',
        is_active: '1'
      }, [sessionCookie]);

      assert.equal(categoryRes.statusCode, 302, 'Category creation should redirect successfully');

      const updateRes = await sendForm(port, '/resource-categories/1', 'POST', {
        code: 'RENAMED',
        name: 'Bin',
        description: 'Storage location for inventory.',
        allowed_actions: 'inventory'
      }, [sessionCookie]);

      assert.equal(updateRes.statusCode, 302, 'Updates should be allowed when non-key fields change');

      const refreshedPage = await sendForm(port, '/resource-categories', 'GET', {}, [sessionCookie]);
      assert.match(refreshedPage.body, /BIN/i, 'Resource code should remain unchanged after update');
      assert.doesNotMatch(refreshedPage.body, /RENAMED/i, 'Modified code should not appear in the list');

      const usersPage = await sendForm(port, '/users', 'GET', {}, [sessionCookie]);
      assert.equal(usersPage.statusCode, 200, 'Users page should load successfully');
      assert.match(usersPage.body, /User list/i, 'Users page should render a list heading');
      assert.match(usersPage.body, /Create/i, 'Users page should include a create action');
      assert.match(usersPage.body, /Edit/i, 'Users page should include an edit action');
      assert.match(usersPage.body, /Delete/i, 'Users page should include a delete action');

      const resourceTypesPage = await sendForm(port, '/resource-types', 'GET', {}, [sessionCookie]);
      assert.equal(resourceTypesPage.statusCode, 200, 'Resource type page should load successfully');
      assert.match(resourceTypesPage.body, /Resource type list/i, 'Resource type page should render a list heading');
      assert.match(resourceTypesPage.body, /Pricing priority/i, 'Resource type page should include pricing priority');
      assert.match(resourceTypesPage.body, /Create/i, 'Resource type page should include a create action');

      const dashboardPage = await sendForm(port, '/dashboard', 'GET', {}, [sessionCookie]);
      assert.match(dashboardPage.body, /href="\/warehouses"/i, 'Configuration menu should include Warehouse');
      assert.ok(dashboardPage.body.indexOf('/warehouses') < dashboardPage.body.indexOf('/resource-categories'), 'Warehouse should appear before Resource Category');
      assert.ok(dashboardPage.body.indexOf('/resource-categories') < dashboardPage.body.indexOf('/resource-types'), 'Resource Category should appear before Resource Type');
      assert.match(dashboardPage.body, /href="\/resources"/i, 'Configuration menu should include Resource');

      const resourcesPage = await sendForm(port, '/resources', 'GET', {}, [sessionCookie]);
      assert.equal(resourcesPage.statusCode, 200, 'Resource page should load successfully');
      assert.match(resourcesPage.body, /Resource list/i, 'Resource page should render a list heading');
      assert.match(resourcesPage.body, /Create/i, 'Resource page should include a create action');
      assert.match(resourcesPage.body, /name="warehouse_id"/i, 'Resource form should include a warehouse selector');
      assert.match(resourcesPage.body, /name="resource_category_id"/i, 'Resource form should include a resource category selector');
      assert.match(resourcesPage.body, /name="resource_type_id"/i, 'Resource form should include a resource type selector');

      const warehousesPage = await sendForm(port, '/warehouses', 'GET', {}, [sessionCookie]);
      assert.equal(warehousesPage.statusCode, 200, 'Warehouse page should load successfully');
      assert.match(warehousesPage.body, /Warehouse list/i, 'Warehouse page should render a list heading');
      assert.match(warehousesPage.body, /Create/i, 'Warehouse page should include a create action');
      assert.match(warehousesPage.body, /Address/i, 'Warehouse page should render an address column');
      assert.match(warehousesPage.body, /name="address"/i, 'Warehouse form should include an address field');

      const createResourceTypeRes = await sendForm(port, '/resource-types', 'POST', {
        code: 'LOOKUP',
        name: 'Lookup',
        description: 'Search and retrieval resources.',
        pricing_priority: '50',
        resource_category_id: '1'
      }, [sessionCookie]);
      assert.equal(createResourceTypeRes.statusCode, 302, 'Resource type creation should redirect successfully');

      const resourceTypePage = await sendForm(port, '/resource-types', 'GET', {}, [sessionCookie]);
      assert.match(resourceTypePage.body, /name="resource_category_id"/i, 'Resource type form should include a resource category selector');
      assert.match(resourceTypePage.body, /Resource category/i, 'Resource type table should show the assigned resource category');
      assert.match(resourceTypePage.body, /BIN/i, 'Resource types should be associated with a resource category');

      const resourceTypeSelectPage = await sendForm(port, '/resource-categories', 'GET', {}, [sessionCookie]);
      assert.match(resourceTypeSelectPage.body, /name="resource_type_id"/i, 'Resource category form should include a resource type selector');
      assert.match(resourceTypeSelectPage.body, /Resource type/i, 'Resource category table should show the assigned resource type');
      assert.match(resourceTypeSelectPage.body, /name="warehouse_id"/i, 'Resource category form should include a warehouse selector');
      assert.match(resourceTypeSelectPage.body, /Warehouse/i, 'Resource category table should show the assigned warehouse');

      const resourceTypeWarehousePage = await sendForm(port, '/resource-types', 'GET', {}, [sessionCookie]);
      assert.match(resourceTypeWarehousePage.body, /name="warehouse_id"/i, 'Resource type form should include a warehouse selector');
      assert.match(resourceTypeWarehousePage.body, /Warehouse/i, 'Resource type table should show the assigned warehouse');

      console.log('Resource category test passed');
      server.close();
    });
  } catch (error) {
    console.error('Resource category test failed:', error.message);
    process.exit(1);
  }
})();
