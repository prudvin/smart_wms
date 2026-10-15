const assert = require('node:assert/strict');
const { app, initializeDatabase } = require('../server.js');

(async () => {
  try {
    await initializeDatabase();

    const server = app.listen(0, async () => {
      const port = server.address().port;

      const http = require('node:http');

      async function request(path, method = 'GET', body = null, headers = {}) {
        const payload = body ? `username=${encodeURIComponent(body.username)}&full_name=${encodeURIComponent(body.full_name)}&password=${encodeURIComponent(body.password)}&roles=${encodeURIComponent(body.roles.join(','))}` : null;

        const options = {
          hostname: 'localhost',
          port,
          path,
          method,
          headers: {
            ...headers,
            ...(payload ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(payload) } : {})
          }
        };

        return new Promise((resolve, reject) => {
          const req = http.request(options, (res) => {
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
          if (payload) req.write(payload);
          req.end();
        });
      }

      const loginResponse = await request('/login', 'GET');
      assert.equal(loginResponse.statusCode, 200, 'Login page should be available');

      const createSession = await request('/login', 'POST', {
        username: 'superuser',
        full_name: 'Super User',
        password: 'welcome5',
        roles: ['superuser']
      });

      assert.equal(createSession.statusCode, 302, 'Login redirect should succeed');

      const createResponse = await request('/users', 'POST', {
        username: 'janedoe',
        full_name: 'Jane Doe',
        password: 'Welcome@123',
        roles: ['admin', 'inventory']
      }, {
        Cookie: createSession.headers['set-cookie'][0].split(';')[0]
      });

      assert.equal(createResponse.statusCode, 302, 'User creation should redirect successfully');
      console.log('User management test passed');
      server.close();
    });
  } catch (error) {
    console.error('User management test failed:', error.message);
    process.exit(1);
  }
})();
