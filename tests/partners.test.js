const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

process.env.DB_PATH = path.join(__dirname, '..', 'data', 'partners_test.db');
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

function getPartner(code) {
  return new Promise((resolve, reject) => {
    db.get('SELECT * FROM partners WHERE code = ?', [code], (err, row) => (err ? reject(err) : resolve(row)));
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

    const dashboard = await sendForm(port, '/dashboard', 'GET', {}, [sessionCookie]);
    assert.match(dashboard.body, /href="\/partners"/i, 'Master Data menu should include Partners');

    const partnerPage = await sendForm(port, '/partners', 'GET', {}, [sessionCookie]);
    assert.equal(partnerPage.statusCode, 200, 'Partner page should load successfully');
    assert.match(partnerPage.body, /Partner Type/i, 'Partner page should include the partner type field');

    const createRes = await sendForm(port, '/partners', 'POST', {
      code: 'bp1000045',
      name: 'Acme Logistics',
      partner_type: 'Customer',
      city: 'Hyderabad',
      country: 'in',
      email: 'orders@acme.example'
    }, [sessionCookie]);
    assert.match(redirectMessage(createRes), /created successfully/i, 'Partner creation should succeed');

    const created = await getPartner('BP1000045');
    assert.ok(created, 'Partner code should be stored in upper case');
    assert.equal(created.country, 'IN', 'Country should be stored in upper case');

    const duplicateRes = await sendForm(port, '/partners', 'POST', {
      code: 'BP1000045',
      name: 'Duplicate',
      partner_type: 'Vendor'
    }, [sessionCookie]);
    assert.match(redirectMessage(duplicateRes), /already exists/i, 'Duplicate partner codes should be rejected');

    const badTypeRes = await sendForm(port, '/partners', 'POST', {
      code: 'BP2',
      name: 'Bad type',
      partner_type: 'Unknown'
    }, [sessionCookie]);
    assert.match(redirectMessage(badTypeRes), /valid partner type/i, 'Unknown partner types should be rejected');

    const updateRes = await sendForm(port, `/partners/${created.id}`, 'POST', {
      name: 'Acme Logistics Pvt Ltd',
      partner_type: 'Customer & Vendor',
      city: 'Bengaluru'
    }, [sessionCookie]);
    assert.match(redirectMessage(updateRes), /updated successfully/i, 'Partner update should succeed');

    const renameRes = await sendForm(port, `/partners/${created.id}`, 'POST', {
      code: 'BP999',
      name: 'Acme',
      partner_type: 'Customer'
    }, [sessionCookie]);
    assert.match(redirectMessage(renameRes), /cannot be changed/i, 'Partner code should not be editable');

    await sendForm(port, `/partners/${created.id}/toggle`, 'POST', {}, [sessionCookie]);
    const toggled = await getPartner('BP1000045');
    assert.equal(toggled.is_active, 0, 'Toggle should deactivate the partner');
    assert.equal(toggled.partner_type, 'Customer & Vendor', 'Updated partner type should be stored');

    const refreshedPage = await sendForm(port, '/partners', 'GET', {}, [sessionCookie]);
    assert.match(refreshedPage.body, /Acme Logistics Pvt Ltd/, 'Updated partner should appear in the list');

    await sendForm(port, `/partners/${created.id}/delete`, 'POST', {}, [sessionCookie]);
    assert.equal(await getPartner('BP1000045'), undefined, 'Partner should be deleted');

    console.log('Partner test passed');
    server.close();
    process.exit(0);
  } catch (error) {
    console.error('Partner test failed:', error.message);
    if (server) server.close();
    process.exit(1);
  }
})();
