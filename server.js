const express = require('express');
const session = require('express-session');
const bcrypt = require('bcryptjs');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
require('dotenv').config();

const app = express();
const port = Number(process.env.PORT) || 3000;
const dbPath = process.env.DB_PATH || path.join(__dirname, 'data', 'smart_wms.db');
const dbDirectory = path.dirname(dbPath);

if (!fs.existsSync(dbDirectory)) {
  fs.mkdirSync(dbDirectory, { recursive: true });
}

const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('SQLite connection error:', err.message);
  } else {
    console.log(`Connected to SQLite database at ${dbPath}`);
  }
});

const superuser = {
  username: 'superuser',
  fullName: 'Super User',
  password: 'welcome5',
  alternatePassword: 'welcome 5',
  roles: ['superuser', 'admin', 'inventory', 'dispatch', 'reports', 'user']
};

const availableRoles = ['superuser', 'admin', 'inventory', 'dispatch', 'reports', 'user'];
const availableResourceActions = ['inventory', 'consume', 'generate'];
const availablePartnerTypes = ['Customer', 'Vendor', 'Customer & Vendor', 'Carrier'];
const orderStatuses = ['Open', 'In Progress', 'Completed', 'Cancelled'];
// Order types a movement type can be linked to. Blank means the movement is not tied to an order.
const movementOrderTypes = [
  { code: 'GR', label: 'Goods Receipt' },
  { code: 'GI', label: 'Goods Issue' }
];

function readMovementOrderType(body) {
  const orderType = String(body.order_type || '').trim().toUpperCase();
  return { orderType, valid: orderType === '' || movementOrderTypes.some((type) => type.code === orderType) };
}
// Operator-facing options on the Transactions page; each is shown only to the listed roles.
const transactionOptions = [
  {
    slug: 'cycle-count',
    countType: 'CC',
    title: 'Cycle Count',
    description: 'Count the stock in a storage location and compare it with the system quantity.',
    roles: ['superuser', 'admin', 'inventory'],
    blind: false
  },
  {
    slug: 'blind-cycle-count',
    countType: 'BCC',
    title: 'Blind Cycle Count',
    description: 'Count the stock in a storage location without seeing the system quantity.',
    roles: ['superuser', 'admin', 'inventory'],
    blind: true
  }
];
const orderTypes = [
  {
    code: 'GR',
    basePath: '/goods-receipts',
    title: 'Goods Receipts',
    singular: 'Goods receipt',
    documentLabel: 'Purchase Order',
    documentPlaceholder: 'SAP purchase order number, e.g. 4500001234',
    partnerLabel: 'Vendor',
    partnerTypes: ['Vendor', 'Customer & Vendor'],
    referenceLabel: 'Vendor Delivery Note',
    plannedDateLabel: 'Expected Delivery Date',
    processedLabel: 'Received Qty'
  },
  {
    code: 'GI',
    basePath: '/goods-issues',
    title: 'Goods Issues',
    singular: 'Goods issue',
    documentLabel: 'Outbound Delivery',
    documentPlaceholder: 'SAP delivery number, e.g. 80001234',
    partnerLabel: 'Ship-to Party',
    partnerTypes: ['Customer', 'Customer & Vendor'],
    referenceLabel: 'Sales Order',
    plannedDateLabel: 'Planned Goods Issue Date',
    processedLabel: 'Issued Qty'
  }
];
const defaultResourceCategories = [
  {
    code: 'BIN',
    name: 'Bin',
    description: 'Storage location for inventory.',
    allowed_actions: 'inventory'
  },
  {
    code: 'WORK_CENTER',
    name: 'Work Center',
    description: 'Inventory can be maintained; products can be added or removed here.',
    allowed_actions: 'inventory,generate'
  },
  {
    code: 'GATES',
    name: 'Gate',
    description: 'Issue or consumption point for products.',
    allowed_actions: 'consume'
  },
  {
    code: 'CARTS',
    name: 'Cart',
    description: 'Mobile inventory handling resource.',
    allowed_actions: 'inventory,generate'
  }
];

const defaultResourceTypes = [
  {
    code: 'STORAGE',
    name: 'Storage',
    description: 'Inventory storage resources.',
    pricing_priority: 10,
    resource_category_code: 'BIN'
  },
  {
    code: 'HANDLING',
    name: 'Handling',
    description: 'Movement and material handling resources.',
    pricing_priority: 20,
    resource_category_code: 'WORK_CENTER'
  },
  {
    code: 'RECEIVING',
    name: 'Receiving',
    description: 'Inbound receipt and unloading resources.',
    pricing_priority: 30,
    resource_category_code: 'CARTS'
  },
  {
    code: 'DISPATCH',
    name: 'Dispatch',
    description: 'Outbound issue and dispatch resources.',
    pricing_priority: 40,
    resource_category_code: 'GATES'
  }
];

const defaultWarehouses = [
  {
    code: 'WH_MAIN',
    name: 'Main Warehouse',
    description: 'Primary distribution and storage facility.',
    address: '101 Harbor Road, Dock 4, Springfield'
  },
  {
    code: 'WH_RETURN',
    name: 'Returns Warehouse',
    description: 'Returned inventory receiving and inspection center.',
    address: '88 Intake Lane, Returns Yard, Springfield'
  }
];

const defaultResources = [
  {
    code: 'BIN-001',
    name: 'Bin 01',
    description: 'Primary storage bin in Main Warehouse.',
    warehouse_code: 'WH_MAIN',
    resource_category_code: 'BIN',
    resource_type_code: 'STORAGE'
  },
  {
    code: 'BIN-002',
    name: 'Bin 02',
    description: 'Secondary storage bin in Returns Warehouse.',
    warehouse_code: 'WH_RETURN',
    resource_category_code: 'BIN',
    resource_type_code: 'STORAGE'
  }
];

function parseRoles(rawRoles) {
  const rawList = Array.isArray(rawRoles) ? rawRoles : typeof rawRoles === 'string' ? rawRoles.split(',') : [];
  const roles = rawList
    .map((role) => String(role).trim().toLowerCase())
    .filter((role) => role && availableRoles.includes(role));

  return [...new Set(roles)];
}

function userMayManageUsers(userRoles = []) {
  const normalizedRoles = (userRoles || []).map((role) => String(role).trim().toLowerCase());
  return normalizedRoles.includes('superuser') || normalizedRoles.includes('admin');
}

// The 'reports' role (already part of availableRoles) gates the Reports
// section; superuser/admin can always see it too.
function userMayViewReports(userRoles = []) {
  if (userMayManageUsers(userRoles)) return true;
  const normalizedRoles = (userRoles || []).map((role) => String(role).trim().toLowerCase());
  return normalizedRoles.includes('reports');
}

// Reads the warehouse fields of the user form. Returns an error message instead when the
// selection is empty or names a warehouse that does not exist.
async function readWarehouseSelection(body) {
  const allWarehouses = body.all_warehouses === '1' || body.all_warehouses === 'on';
  if (allWarehouses) {
    return { allWarehouses: true, warehouseIds: [] };
  }

  const submitted = Array.isArray(body.warehouse_ids) ? body.warehouse_ids : [body.warehouse_ids];
  const warehouseIds = [...new Set(submitted.map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!warehouseIds.length) {
    return { error: 'Assign at least one warehouse, or give access to all warehouses.' };
  }

  const found = await dbAll(`SELECT id FROM warehouses WHERE id IN (${warehouseIds.map(() => '?').join(', ')})`, warehouseIds);
  if (found.length !== warehouseIds.length) {
    return { error: 'One of the selected warehouses no longer exists.' };
  }

  return { allWarehouses: false, warehouseIds };
}

async function saveWarehouseAccess(userId, { allWarehouses, warehouseIds }) {
  await dbRun('UPDATE users SET all_warehouses = ? WHERE id = ?', [allWarehouses ? 1 : 0, userId]);
  await dbRun('DELETE FROM user_warehouses WHERE user_id = ?', [userId]);
  for (const warehouseId of warehouseIds) {
    await dbRun('INSERT INTO user_warehouses (user_id, warehouse_id) VALUES (?, ?)', [userId, warehouseId]);
  }
}

// Loaded per request (not cached in the session) so access changes apply immediately.
async function getWarehouseAccess(userId) {
  const row = await dbGet('SELECT all_warehouses FROM users WHERE id = ?', [userId]);
  if (!row) {
    return { allWarehouses: false, warehouseIds: [] };
  }
  if (row.all_warehouses) {
    return { allWarehouses: true, warehouseIds: [] };
  }
  const rows = await dbAll('SELECT warehouse_id FROM user_warehouses WHERE user_id = ?', [userId]);
  return { allWarehouses: false, warehouseIds: rows.map((assignment) => assignment.warehouse_id) };
}

function canAccessWarehouse(access, warehouseId) {
  return access.allWarehouses || access.warehouseIds.includes(Number(warehouseId));
}

function userHasAnyRole(userRoles = [], allowedRoles = []) {
  const normalizedRoles = (userRoles || []).map((role) => String(role).trim().toLowerCase());
  return allowedRoles.some((role) => normalizedRoles.includes(role));
}

// Superusers and admins start on the dashboard; everyone else starts on Transactions.
function landingPathFor(user) {
  return user && userMayManageUsers(user.roles) ? '/dashboard' : '/transactions';
}

function parseAllowedActions(rawActions) {
  const rawList = Array.isArray(rawActions)
    ? rawActions
    : typeof rawActions === 'string'
      ? rawActions.split(',')
      : [];

  return [...new Set(
    rawList
      .map((action) => String(action).trim().toLowerCase())
      .filter((action) => availableResourceActions.includes(action))
  )];
}

function serializeAllowedActions(rawActions) {
  return parseAllowedActions(rawActions).join(',');
}

async function ensureColumnExists(tableName, columnName, definition) {
  const columns = await dbAll(`PRAGMA table_info(${tableName})`);
  const hasColumn = columns.some((column) => column.name === columnName);

  if (!hasColumn) {
    await dbRun(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  }
}

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) return reject(err);
      resolve(row);
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) return reject(err);
      resolve(rows);
    });
  });
}

async function initializeDatabase() {
  await dbRun(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      full_name TEXT NOT NULL DEFAULT 'Super User',
      roles TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS resource_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      allowed_actions TEXT NOT NULL,
      warehouse_id INTEGER NOT NULL DEFAULT 1,
      resource_type_id INTEGER,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS resource_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      warehouse_id INTEGER NOT NULL DEFAULT 1,
      resource_category_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      pricing_priority INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(resource_category_id, code)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS resources (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      warehouse_id INTEGER NOT NULL,
      resource_category_id INTEGER NOT NULL,
      resource_type_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(warehouse_id, resource_category_id, resource_type_id, code)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS movement_types (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      source_resource_type_id INTEGER NOT NULL,
      destination_resource_type_id INTEGER NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS warehouses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT,
      address TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      material_type TEXT,
      base_uom TEXT,
      material_group TEXT,
      description TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS partners (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      partner_type TEXT NOT NULL,
      address TEXT,
      city TEXT,
      postal_code TEXT,
      country TEXT,
      phone TEXT,
      email TEXT,
      tax_number TEXT,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Goods receipts (SAP purchase orders) and goods issues (SAP outbound deliveries)
  // share one header/item structure, distinguished by order_type.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_type TEXT NOT NULL,
      document_number TEXT NOT NULL,
      warehouse_id INTEGER NOT NULL,
      partner_id INTEGER NOT NULL,
      document_date TEXT,
      planned_date TEXT,
      reference TEXT,
      status TEXT NOT NULL DEFAULT 'Open',
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (order_type, document_number)
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      item_number INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      quantity REAL NOT NULL,
      uom TEXT,
      processed_quantity REAL NOT NULL DEFAULT 0,
      batch TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (order_id, item_number)
    )
  `);

  // System stock per storage resource. Batch is '' (not NULL) for unbatched stock so the
  // unique key works.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS inventory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      warehouse_id INTEGER NOT NULL,
      resource_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      batch TEXT NOT NULL DEFAULT '',
      quantity REAL NOT NULL DEFAULT 0,
      uom TEXT,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (resource_id, product_id, batch)
    )
  `);

  // Count results. Each row is one bin+product+quantity scan; system_quantity
  // is a snapshot of what inventory held just before the count. Submitting a
  // count immediately overwrites inventory with the counted quantity (status
  // 'Posted') — there is no separate review/approval step before stock changes.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS cycle_counts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      count_type TEXT NOT NULL,
      warehouse_id INTEGER NOT NULL,
      resource_id INTEGER NOT NULL,
      counted_by INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Posted',
      notes TEXT,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await dbRun(`
    CREATE TABLE IF NOT EXISTS cycle_count_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_count_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      batch TEXT NOT NULL DEFAULT '',
      uom TEXT,
      system_quantity REAL NOT NULL DEFAULT 0,
      counted_quantity REAL NOT NULL
    )
  `);

  // Warehouse access: all_warehouses = 1 grants every warehouse, including ones created later;
  // otherwise access is limited to the rows in user_warehouses.
  const userColumns = await dbAll('PRAGMA table_info(users)');
  if (!userColumns.some((column) => column.name === 'all_warehouses')) {
    await dbRun('ALTER TABLE users ADD COLUMN all_warehouses INTEGER NOT NULL DEFAULT 0');
    // Accounts that existed before warehouse access was introduced keep full access.
    await dbRun('UPDATE users SET all_warehouses = 1');
  }

  await dbRun(`
    CREATE TABLE IF NOT EXISTS user_warehouses (
      user_id INTEGER NOT NULL,
      warehouse_id INTEGER NOT NULL,
      PRIMARY KEY (user_id, warehouse_id)
    )
  `);

  await ensureColumnExists('warehouses', 'address', 'TEXT');
  await ensureColumnExists('resource_categories', 'warehouse_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resource_categories', 'resource_type_id', 'INTEGER');
  await ensureColumnExists('resource_types', 'warehouse_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resources', 'warehouse_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resources', 'resource_category_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resources', 'resource_type_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('movement_types', 'source_resource_type_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('movement_types', 'destination_resource_type_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('movement_types', 'order_type', "TEXT NOT NULL DEFAULT ''");

  const resourceTypeColumns = await dbAll("PRAGMA table_info(resource_types)");
  const hasResourceCategoryColumn = resourceTypeColumns.some((column) => column.name === 'resource_category_id');
  const legacyIndexes = await dbAll("PRAGMA index_list('resource_types')");
  const hasLegacyUniqueCodeIndex = legacyIndexes.some((index) => index.origin === 'u' && index.name !== 'idx_resource_types_category_code');

  if (await dbGet("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'resource_types_legacy'")) {
    await dbRun('DROP TABLE resource_types_legacy');
  }

  if (!hasResourceCategoryColumn || hasLegacyUniqueCodeIndex) {
    const legacyRows = await dbAll('SELECT * FROM resource_types ORDER BY id ASC');
    const categoryMap = {
      STORAGE: 'BIN',
      HANDLING: 'WORK_CENTER',
      DISPATCH: 'GATES',
      RECEIVING: 'CARTS'
    };
    const defaultWarehouse = await dbGet('SELECT * FROM warehouses ORDER BY id ASC LIMIT 1');
    const warehouseId = defaultWarehouse ? defaultWarehouse.id : 1;

    await dbRun('ALTER TABLE resource_types RENAME TO resource_types_legacy');
    await dbRun(`
      CREATE TABLE resource_types (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        warehouse_id INTEGER NOT NULL DEFAULT 1,
        resource_category_id INTEGER NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        pricing_priority INTEGER NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(resource_category_id, code)
      )
    `);

    for (const row of legacyRows) {
      const mappedCategoryCode = categoryMap[String(row.code || '').toUpperCase()] || 'BIN';
      const categoryRow = await dbGet('SELECT * FROM resource_categories WHERE code = ?', [mappedCategoryCode]);
      const resourceCategoryId = categoryRow ? categoryRow.id : 1;

      await dbRun(
        'INSERT INTO resource_types (id, warehouse_id, resource_category_id, code, name, description, pricing_priority, is_active, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [row.id, warehouseId, resourceCategoryId, row.code, row.name, row.description, row.pricing_priority, row.is_active, row.created_at]
      );
    }

    await dbRun('DROP TABLE resource_types_legacy');
  }

  await ensureColumnExists('resource_types', 'resource_category_id', 'INTEGER NOT NULL DEFAULT 1');
  await dbRun('CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_types_category_code ON resource_types (resource_category_id, code)');

  await ensureDefaultUser();
  await ensureDefaultWarehouses();
  await ensureDefaultResourceCategories();
  await ensureDefaultResourceTypes();
  await ensureDefaultResources();
}

async function ensureDefaultUser() {
  const row = await dbGet('SELECT id FROM users WHERE username = ?', [superuser.username]);
  const passwordHash = await bcrypt.hash(superuser.password, 10);

  if (!row) {
    await dbRun(
      'INSERT INTO users (username, password_hash, full_name, roles, is_active, all_warehouses) VALUES (?, ?, ?, ?, ?, 1)',
      [superuser.username, passwordHash, superuser.fullName, JSON.stringify(superuser.roles), 1]
    );
  } else {
    await dbRun(
      'UPDATE users SET password_hash = ?, full_name = ?, roles = ?, is_active = ?, all_warehouses = 1 WHERE username = ?',
      [passwordHash, superuser.fullName, JSON.stringify(superuser.roles), 1, superuser.username]
    );
  }
}

async function ensureDefaultWarehouses() {
  for (const warehouse of defaultWarehouses) {
    const existingByCode = await dbGet('SELECT * FROM warehouses WHERE code = ?', [warehouse.code]);
    const existingByName = await dbGet('SELECT * FROM warehouses WHERE name = ?', [warehouse.name]);

    if (!existingByCode && !existingByName) {
      await dbRun(
        'INSERT INTO warehouses (code, name, description, address, is_active) VALUES (?, ?, ?, ?, ?)',
        [warehouse.code, warehouse.name, warehouse.description, warehouse.address || '', 1]
      );
      continue;
    }

    const targetRow = existingByCode || existingByName;
    await dbRun(
      'UPDATE warehouses SET code = ?, name = ?, description = ?, address = ?, is_active = ? WHERE id = ?',
      [warehouse.code, warehouse.name, warehouse.description, warehouse.address || '', 1, targetRow.id]
    );
  }
}

async function ensureDefaultResourceCategories() {
  const defaultTypeMap = {
    BIN: 'STORAGE',
    WORK_CENTER: 'HANDLING',
    GATES: 'DISPATCH',
    CARTS: 'HANDLING'
  };
  const defaultWarehouse = await dbGet('SELECT * FROM warehouses ORDER BY id ASC LIMIT 1');
  const warehouseId = defaultWarehouse ? defaultWarehouse.id : 1;

  for (const category of defaultResourceCategories) {
    const existingByCode = await dbGet('SELECT * FROM resource_categories WHERE code = ?', [category.code]);
    const existingByName = await dbGet('SELECT * FROM resource_categories WHERE name = ?', [category.name]);
    const defaultTypeCode = defaultTypeMap[category.code] || 'STORAGE';
    const defaultTypeRow = await dbGet('SELECT * FROM resource_types WHERE code = ?', [defaultTypeCode]);

    if (!existingByCode && !existingByName) {
      await dbRun(
        'INSERT INTO resource_categories (code, name, description, allowed_actions, warehouse_id, resource_type_id, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [category.code, category.name, category.description, category.allowed_actions, warehouseId, defaultTypeRow ? defaultTypeRow.id : null, 1]
      );
      continue;
    }

    const targetRow = existingByCode || existingByName;
    await dbRun(
      'UPDATE resource_categories SET code = ?, name = ?, description = ?, allowed_actions = ?, warehouse_id = ?, resource_type_id = ?, is_active = ? WHERE id = ?',
      [category.code, category.name, category.description, category.allowed_actions, warehouseId, defaultTypeRow ? defaultTypeRow.id : null, 1, targetRow.id]
    );
  }
}

async function ensureDefaultResourceTypes() {
  const defaultWarehouse = await dbGet('SELECT * FROM warehouses ORDER BY id ASC LIMIT 1');
  const warehouseId = defaultWarehouse ? defaultWarehouse.id : 1;

  for (const resourceType of defaultResourceTypes) {
    const categoryRow = await dbGet('SELECT * FROM resource_categories WHERE code = ?', [resourceType.resource_category_code]);
    const categoryId = categoryRow ? categoryRow.id : 1;
    const existingByCode = await dbGet(
      'SELECT * FROM resource_types WHERE resource_category_id = ? AND code = ?',
      [categoryId, resourceType.code]
    );
    const existingByName = await dbGet(
      'SELECT * FROM resource_types WHERE resource_category_id = ? AND name = ?',
      [categoryId, resourceType.name]
    );

    if (!existingByCode && !existingByName) {
      await dbRun(
        'INSERT INTO resource_types (warehouse_id, resource_category_id, code, name, description, pricing_priority, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [warehouseId, categoryId, resourceType.code, resourceType.name, resourceType.description, resourceType.pricing_priority, 1]
      );
      continue;
    }

    const targetRow = existingByCode || existingByName;
    await dbRun(
      'UPDATE resource_types SET warehouse_id = ?, resource_category_id = ?, code = ?, name = ?, description = ?, pricing_priority = ?, is_active = ? WHERE id = ?',
      [warehouseId, categoryId, resourceType.code, resourceType.name, resourceType.description, resourceType.pricing_priority, 1, targetRow.id]
    );
  }
}

async function ensureDefaultResources() {
  for (const resource of defaultResources) {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE code = ?', [resource.warehouse_code]);
    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE code = ?', [resource.resource_category_code]);
    const resourceType = await dbGet('SELECT * FROM resource_types WHERE code = ? AND resource_category_id = ?', [resource.resource_type_code, resourceCategory ? resourceCategory.id : 1]);

    if (!warehouse || !resourceCategory || !resourceType) {
      continue;
    }

    const existing = await dbGet(
      'SELECT * FROM resources WHERE warehouse_id = ? AND resource_category_id = ? AND resource_type_id = ? AND code = ?',
      [warehouse.id, resourceCategory.id, resourceType.id, resource.code]
    );

    if (!existing) {
      await dbRun(
        'INSERT INTO resources (warehouse_id, resource_category_id, resource_type_id, code, name, description, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [warehouse.id, resourceCategory.id, resourceType.id, resource.code, resource.name, resource.description, 1]
      );
    } else {
      await dbRun(
        'UPDATE resources SET warehouse_id = ?, resource_category_id = ?, resource_type_id = ?, code = ?, name = ?, description = ?, is_active = ? WHERE id = ?',
        [warehouse.id, resourceCategory.id, resourceType.id, resource.code, resource.name, resource.description, 1, existing.id]
      );
    }
  }
}

function ensureAuthenticated(req, res, next) {
  if (!req.session || !req.session.user) {
    return res.redirect('/login');
  }
  next();
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
app.use(
  session({
    secret: process.env.SESSION_SECRET || 'smartwms-session-secret',
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      sameSite: true,
      secure: false,
      maxAge: 1000 * 60 * 60 * 8
    }
  })
);

// Lets the shared navigation (views/partials/nav.ejs) highlight the current section.
app.use((req, res, next) => {
  res.locals.currentPath = req.path;
  next();
});

app.get('/', (req, res) => {
  if (req.session && req.session.user) {
    return res.redirect(landingPathFor(req.session.user));
  }
  res.redirect('/login');
});

app.get('/login', (req, res) => {
  res.render('login', {
    error: null,
    pageTitle: 'SmartWMS Login'
  });
});

app.post('/login', async (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  if (!username || !password) {
    return res.render('login', {
      error: 'Please enter both username and password.',
      pageTitle: 'SmartWMS Login'
    });
  }

  try {
    const user = await dbGet('SELECT * FROM users WHERE username = ? AND is_active = 1', [username]);

    if (!user) {
      return res.render('login', {
        error: 'Invalid username or password.',
        pageTitle: 'SmartWMS Login'
      });
    }
    const normalizedInput = password.trim();
    const canonicalPassword =
      normalizedInput === superuser.alternatePassword ? superuser.password : normalizedInput;
    const isValidPassword = await bcrypt.compare(canonicalPassword, user.password_hash);

    if (!isValidPassword) {
      return res.render('login', {
        error: 'Invalid username or password.',
        pageTitle: 'SmartWMS Login'
      });
    }

    req.session.user = {
      id: user.id,
      username: user.username,
      full_name: user.full_name,
      roles: JSON.parse(user.roles || '[]')
    };

    res.redirect(landingPathFor(req.session.user));
  } catch (error) {
    console.error('Login error:', error.message);
    res.render('login', {
      error: 'Unable to log in right now. Please try again.',
      pageTitle: 'SmartWMS Login'
    });
  }
});

app.post('/logout', (req, res) => {
  req.session.destroy(() => {
    res.redirect('/login');
  });
});

app.get('/dashboard', ensureAuthenticated, async (req, res) => {
  try {
    const users = await dbAll('SELECT id, username, full_name, roles, is_active FROM users ORDER BY created_at DESC');
    const resourceCategories = await dbAll('SELECT * FROM resource_categories ORDER BY code ASC');

    const stats = {
      users: users.length,
      roles: new Set(users.flatMap((user) => JSON.parse(user.roles || '[]'))).size,
      active: users.filter((user) => user.is_active).length,
      alerts: 3
    };

    res.render('dashboard', {
      pageTitle: 'SmartWMS Dashboard',
      user: req.session.user,
      stats,
      users,
      resourceCategories,
      availableRoles,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || '',
      selectedUser: null,
      formMode: 'create'
    });
  } catch (error) {
    console.error('Dashboard error:', error.message);
    res.status(500).send('Unable to load dashboard.');
  }
});

// Roles that may perform stock movements from the Transactions page.
const movementRoles = ['superuser', 'admin', 'inventory', 'dispatch'];

// Active movement types available in a warehouse: those whose source or destination
// resource type belongs to it.
function loadWarehouseMovementTypes(warehouseId) {
  return dbAll(
    `SELECT mt.*, src.code AS source_resource_type_code, src.name AS source_resource_type_name,
            dst.code AS destination_resource_type_code, dst.name AS destination_resource_type_name
     FROM movement_types mt
     LEFT JOIN resource_types src ON src.id = mt.source_resource_type_id
     LEFT JOIN resource_types dst ON dst.id = mt.destination_resource_type_id
     WHERE mt.is_active = 1 AND (src.warehouse_id = ? OR dst.warehouse_id = ?)
     ORDER BY mt.code ASC`,
    [warehouseId, warehouseId]
  );
}

function withOrderTypeLabel(movementType) {
  const orderType = movementOrderTypes.find((type) => type.code === movementType.order_type);
  return { ...movementType, order_type_label: orderType ? orderType.label : '' };
}

function transactionOptionsFor(user) {
  return transactionOptions.filter((option) => userHasAnyRole(user.roles, option.roles));
}

function countNumber(count) {
  return `${count.count_type}-${String(count.id).padStart(6, '0')}`;
}

// Storage resources that can hold stock (their category allows the 'inventory' action),
// limited to the warehouses the user has access to.
async function loadCountableResources(userId) {
  const access = await getWarehouseAccess(userId);
  const resources = await dbAll(
    `SELECT r.id, r.code, r.name, r.description, r.warehouse_id, w.code AS warehouse_code, w.name AS warehouse_name
     FROM resources r
     JOIN resource_categories c ON c.id = r.resource_category_id
     JOIN warehouses w ON w.id = r.warehouse_id
     WHERE r.is_active = 1 AND w.is_active = 1
       AND (',' || REPLACE(c.allowed_actions, ' ', '') || ',') LIKE '%,inventory,%'
     ORDER BY w.code ASC, r.code ASC`
  );
  return resources.filter((resource) => canAccessWarehouse(access, resource.warehouse_id));
}

async function loadAccessibleWarehouses(userId) {
  const access = await getWarehouseAccess(userId);
  const warehouses = await dbAll('SELECT id, code, name FROM warehouses WHERE is_active = 1 ORDER BY code ASC');
  return warehouses.filter((warehouse) => canAccessWarehouse(access, warehouse.id));
}

// The warehouse the user is working in on the Transactions pages, kept in the session.
// A user with access to exactly one warehouse gets it selected automatically; a stale
// selection (access removed or warehouse deactivated) is cleared.
async function resolveTransactionWarehouse(req) {
  const warehouses = await loadAccessibleWarehouses(req.session.user.id);
  let warehouse = warehouses.find((candidate) => candidate.id === req.session.transactionWarehouseId) || null;

  if (!warehouse && warehouses.length === 1) {
    [warehouse] = warehouses;
  }
  req.session.transactionWarehouseId = warehouse ? warehouse.id : null;

  return { warehouses, warehouse };
}

function loadResourceStock(resourceId) {
  return dbAll(
    `SELECT i.product_id, i.batch, i.quantity, COALESCE(NULLIF(i.uom, ''), p.base_uom, '') AS uom,
            p.code AS product_code, p.name AS product_name
     FROM inventory i
     JOIN products p ON p.id = i.product_id
     WHERE i.resource_id = ?
     ORDER BY p.code ASC, i.batch ASC`,
    [resourceId]
  );
}

function renderWarehousePicker(req, res, warehouses) {
  return res.render('transaction_warehouse', {
    pageTitle: 'Select Warehouse',
    user: req.session.user,
    warehouses,
    selectedId: req.session.transactionWarehouseId,
    successMessage: req.query.success || '',
    errorMessage: req.query.error || ''
  });
}

app.get('/transactions/warehouse', ensureAuthenticated, async (req, res) => {
  try {
    const { warehouses } = await resolveTransactionWarehouse(req);
    if (warehouses.length === 1) {
      return res.redirect('/transactions');
    }
    return renderWarehousePicker(req, res, warehouses);
  } catch (error) {
    console.error('Load warehouse picker error:', error.message);
    return res.status(500).send('Unable to load warehouses.');
  }
});

app.post('/transactions/warehouse', ensureAuthenticated, async (req, res) => {
  try {
    const warehouses = await loadAccessibleWarehouses(req.session.user.id);
    const warehouse = warehouses.find((candidate) => candidate.id === Number(req.body.warehouse_id));
    if (!warehouse) {
      return res.redirect('/transactions/warehouse?error=' + encodeURIComponent('Please select one of your warehouses.'));
    }
    req.session.transactionWarehouseId = warehouse.id;
    // A remembered location belongs to the warehouse it was picked in — drop it
    // so switching warehouses doesn't carry over a location from the old one.
    req.session.transactionResourceId = null;
    return res.redirect('/transactions');
  } catch (error) {
    console.error('Select warehouse error:', error.message);
    return res.redirect('/transactions/warehouse?error=' + encodeURIComponent('Unable to select the warehouse.'));
  }
});

app.get('/transactions', ensureAuthenticated, async (req, res) => {
  try {
    const { warehouses, warehouse } = await resolveTransactionWarehouse(req);
    if (!warehouse) {
      return renderWarehousePicker(req, res, warehouses);
    }

    const options = transactionOptionsFor(req.session.user);
    const movementTypes = userHasAnyRole(req.session.user.roles, movementRoles)
      ? (await loadWarehouseMovementTypes(warehouse.id)).map(withOrderTypeLabel)
      : [];
    res.render('transactions', {
      pageTitle: 'Transactions',
      user: req.session.user,
      warehouse,
      canChangeWarehouse: warehouses.length > 1,
      options,
      movementTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load transactions error:', error.message);
    res.status(500).send('Unable to load transactions.');
  }
});

// Statuses of orders that can still be worked on in a movement.
const workableOrderStatuses = ['Open', 'In Progress'];

// Movement screen. A movement type linked to an order type first asks for the order
// (purchase order for goods receipts, outbound delivery for goods issues) via
// ?document=; posting the movement itself is not set up yet.
app.get('/transactions/movements/:id', ensureAuthenticated, async (req, res) => {
  const backWithError = (message) => res.redirect('/transactions?error=' + encodeURIComponent(message));
  if (!userHasAnyRole(req.session.user.roles, movementRoles)) {
    return backWithError('You do not have permission to perform stock movements.');
  }

  try {
    const { warehouse } = await resolveTransactionWarehouse(req);
    if (!warehouse) {
      return backWithError('Select a warehouse first.');
    }

    const movementType = (await loadWarehouseMovementTypes(warehouse.id)).find((candidate) => candidate.id === Number(req.params.id));
    if (!movementType) {
      return backWithError('That movement type is not available in this warehouse.');
    }

    const orderConfig = orderTypes.find((type) => type.code === movementType.order_type) || null;
    let openOrders = [];
    let order = null;
    let items = [];
    let orderError = '';
    const documentNumber = String(req.query.document || '').trim().toUpperCase();

    if (orderConfig) {
      openOrders = await dbAll(
        `SELECT o.id, o.document_number, o.planned_date, o.status, p.name AS partner_name
         FROM orders o
         LEFT JOIN partners p ON p.id = o.partner_id
         WHERE o.order_type = ? AND o.warehouse_id = ? AND o.status IN (${workableOrderStatuses.map(() => '?').join(', ')})
         ORDER BY o.planned_date ASC, o.document_number ASC`,
        [orderConfig.code, warehouse.id, ...workableOrderStatuses]
      );

      if (documentNumber) {
        const found = await dbGet(
          `SELECT o.*, p.code AS partner_code, p.name AS partner_name, w.code AS warehouse_code
           FROM orders o
           LEFT JOIN partners p ON p.id = o.partner_id
           LEFT JOIN warehouses w ON w.id = o.warehouse_id
           WHERE o.order_type = ? AND o.document_number = ?`,
          [orderConfig.code, documentNumber]
        );

        if (!found) {
          orderError = `${orderConfig.documentLabel} ${documentNumber} was not found.`;
        } else if (found.warehouse_id !== warehouse.id) {
          orderError = `${orderConfig.documentLabel} ${documentNumber} belongs to warehouse ${found.warehouse_code}, not ${warehouse.code}.`;
        } else if (!workableOrderStatuses.includes(found.status)) {
          orderError = `${orderConfig.documentLabel} ${documentNumber} is ${found.status.toLowerCase()} and cannot be used.`;
        } else {
          order = found;
          items = await dbAll(
            `SELECT i.*, pr.code AS product_code, pr.name AS product_name
             FROM order_items i
             LEFT JOIN products pr ON pr.id = i.product_id
             WHERE i.order_id = ?
             ORDER BY i.item_number ASC`,
            [order.id]
          );
        }
      }
    }

    return res.render('transaction_movement', {
      pageTitle: `${movementType.code} ${movementType.name}`,
      user: req.session.user,
      warehouse,
      movementType: withOrderTypeLabel(movementType),
      orderConfig,
      openOrders,
      documentNumber,
      order,
      items,
      orderError
    });
  } catch (error) {
    console.error('Load movement error:', error.message);
    return res.status(500).send('Unable to load the movement.');
  }
});

app.get('/transactions/counts/:id', ensureAuthenticated, async (req, res) => {
  try {
    const count = await dbGet(
      `SELECT cc.*, r.code AS resource_code, r.name AS resource_name, w.code AS warehouse_code, w.name AS warehouse_name,
              u.full_name AS counted_by_name
       FROM cycle_counts cc
       LEFT JOIN resources r ON r.id = cc.resource_id
       LEFT JOIN warehouses w ON w.id = cc.warehouse_id
       LEFT JOIN users u ON u.id = cc.counted_by
       WHERE cc.id = ?`,
      [Number(req.params.id)]
    );
    const isManager = userMayManageUsers(req.session.user.roles);

    if (!count || (!isManager && count.counted_by !== req.session.user.id)) {
      return res.redirect('/transactions?error=' + encodeURIComponent('Count not found.'));
    }

    const option = transactionOptions.find((candidate) => candidate.countType === count.count_type) || transactionOptions[0];
    const items = await dbAll(
      `SELECT i.*, p.code AS product_code, p.name AS product_name
       FROM cycle_count_items i
       LEFT JOIN products p ON p.id = i.product_id
       WHERE i.cycle_count_id = ?
       ORDER BY p.code ASC, i.batch ASC`,
      [count.id]
    );

    return res.render('count_detail', {
      pageTitle: `${option.title} ${countNumber(count)}`,
      user: req.session.user,
      option,
      count: { ...count, number: countNumber(count) },
      items,
      // Blind counters never see system quantities, even after submitting.
      showSystemQuantities: !option.blind || isManager,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load count error:', error.message);
    return res.status(500).send('Unable to load count.');
  }
});

transactionOptions.forEach((option) => {
  const basePath = `/transactions/${option.slug}`;
  const redirectWith = (res, target, kind, message) => {
    const separator = target.includes('?') ? '&' : '?';
    return res.redirect(`${target}${separator}${kind}=${encodeURIComponent(message)}`);
  };
  const denyUnlessAllowed = (req, res) => {
    if (userHasAnyRole(req.session.user.roles, option.roles)) return false;
    res.status(403);
    redirectWith(res, '/transactions', 'error', `You do not have permission to perform a ${option.title.toLowerCase()}.`);
    return true;
  };
  // Counts happen inside the warehouse selected on the Transactions page. Returns null after
  // redirecting when no warehouse is selected yet.
  const loadWarehouseResources = async (req, res) => {
    const { warehouse } = await resolveTransactionWarehouse(req);
    if (!warehouse) {
      redirectWith(res, '/transactions', 'error', 'Select a warehouse first.');
      return null;
    }
    const resources = await loadCountableResources(req.session.user.id);
    return { warehouse, resources: resources.filter((resource) => resource.warehouse_id === warehouse.id) };
  };

  // One always-visible form: Bin, Product, Quantity. Submitting posts that
  // single scan immediately (via fetch, see the view's script) and the page
  // resets for the next bin/product — there's no separate "pick a location
  // first" step or multi-line batch anymore.
  app.get(basePath, ensureAuthenticated, async (req, res) => {
    if (denyUnlessAllowed(req, res)) return;

    try {
      const scope = await loadWarehouseResources(req, res);
      if (!scope) return;
      const { warehouse, resources } = scope;
      const products = await dbAll(
        'SELECT id, code, name, description, base_uom FROM products WHERE is_active = 1 ORDER BY code ASC'
      );
      // The bin used last time (this count type, the other one, or an
      // earlier visit this session) is pre-selected as a convenience default
      // — scanning/picking a different bin simply overrides it for this and
      // future submissions.
      const defaultResourceId = resources.some((candidate) => candidate.id === req.session.transactionResourceId)
        ? req.session.transactionResourceId
        : null;

      // Existing quantity per bin+product, summed across any batches —
      // shown for a regular count so the operator can see what the system
      // expects, but never fetched (let alone embedded in the page) for a
      // blind count, which must not leak system quantities at all.
      const inventoryMap = {};
      if (!option.blind) {
        const inventoryRows = await dbAll(
          'SELECT resource_id, product_id, quantity, uom FROM inventory WHERE warehouse_id = ?',
          [warehouse.id]
        );
        for (const row of inventoryRows) {
          const key = `${row.resource_id}_${row.product_id}`;
          const existing = inventoryMap[key];
          if (existing) existing.quantity += Number(row.quantity) || 0;
          else inventoryMap[key] = { quantity: Number(row.quantity) || 0, uom: row.uom || '' };
        }
      }

      return res.render('cycle_count', {
        pageTitle: option.title,
        user: req.session.user,
        option,
        basePath,
        warehouse,
        resources,
        products,
        defaultResourceId,
        inventoryMap,
        successMessage: req.query.success || '',
        errorMessage: req.query.error || ''
      });
    } catch (error) {
      console.error(`Load ${option.title} error:`, error.message);
      return res.status(500).send(`Unable to load ${option.title.toLowerCase()}.`);
    }
  });

  // Posts one bin+product+quantity scan: immediately overwrites that bin's
  // inventory for the product with the counted quantity (no review/approval
  // step), and logs a one-item cycle_counts record for history. Returns JSON
  // so the page can reset in place for the next scan without a full reload.
  app.post(basePath, ensureAuthenticated, async (req, res) => {
    if (!userHasAnyRole(req.session.user.roles, option.roles)) {
      return res.status(403).json({ ok: false, error: `You do not have permission to perform a ${option.title.toLowerCase()}.` });
    }

    try {
      const { warehouse } = await resolveTransactionWarehouse(req);
      if (!warehouse) {
        return res.status(400).json({ ok: false, error: 'Select a warehouse first.' });
      }
      const allResources = await loadCountableResources(req.session.user.id);
      const resources = allResources.filter((candidate) => candidate.warehouse_id === warehouse.id);

      const resourceId = Number(req.body.resource_id);
      const productId = Number(req.body.product_id);
      const rawQuantity = String(req.body.counted_quantity ?? '').trim();

      const resource = resources.find((candidate) => candidate.id === resourceId);
      if (!resource) {
        return res.status(400).json({ ok: false, error: 'Please select a valid bin in this warehouse.' });
      }
      const quantity = Number(rawQuantity);
      if (rawQuantity === '' || !Number.isFinite(quantity) || quantity < 0) {
        return res.status(400).json({ ok: false, error: 'Enter a counted quantity of zero or more.' });
      }
      const product = await dbGet('SELECT id, code, name, base_uom FROM products WHERE id = ? AND is_active = 1', [productId]);
      if (!product) {
        return res.status(400).json({ ok: false, error: 'Please select a valid product.' });
      }

      req.session.transactionResourceId = resource.id;

      const existingInventory = await dbGet(
        "SELECT quantity, uom FROM inventory WHERE resource_id = ? AND product_id = ? AND batch = ''",
        [resource.id, product.id]
      );
      const systemQuantity = existingInventory ? Number(existingInventory.quantity) || 0 : 0;
      const uom = product.base_uom || (existingInventory ? existingInventory.uom : '') || '';

      await dbRun(
        `INSERT INTO inventory (warehouse_id, resource_id, product_id, batch, quantity, uom, updated_at)
         VALUES (?, ?, ?, '', ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT (resource_id, product_id, batch)
         DO UPDATE SET quantity = excluded.quantity, uom = excluded.uom, updated_at = CURRENT_TIMESTAMP`,
        [resource.warehouse_id, resource.id, product.id, quantity, uom]
      );

      const created = await dbRun(
        'INSERT INTO cycle_counts (count_type, warehouse_id, resource_id, counted_by, status, notes) VALUES (?, ?, ?, ?, ?, ?)',
        [option.countType, resource.warehouse_id, resource.id, req.session.user.id, 'Posted', '']
      );
      await dbRun(
        `INSERT INTO cycle_count_items (cycle_count_id, product_id, batch, uom, system_quantity, counted_quantity)
         VALUES (?, ?, '', ?, ?, ?)`,
        [created.id, product.id, uom, systemQuantity, quantity]
      );

      const number = countNumber({ id: created.id, count_type: option.countType });
      return res.json({
        ok: true,
        message: `${option.title} ${number}: ${product.code} at ${resource.code} updated to ${quantity}${uom ? ' ' + uom : ''}.`
      });
    } catch (error) {
      console.error(`Submit ${option.title} error:`, error.message);
      return res.status(500).json({ ok: false, error: `Unable to submit the ${option.title.toLowerCase()}.` });
    }
  });
});

app.get('/users', ensureAuthenticated, async (req, res) => {
  try {
    const users = await dbAll('SELECT id, username, full_name, roles, is_active, all_warehouses FROM users ORDER BY created_at DESC');
    const warehouses = await dbAll('SELECT id, code, name, is_active FROM warehouses ORDER BY code ASC');
    const assignments = await dbAll('SELECT user_id, warehouse_id FROM user_warehouses');
    const warehouseById = new Map(warehouses.map((warehouse) => [warehouse.id, warehouse]));

    const normalizedUsers = users.map((user) => {
      const warehouseIds = assignments
        .filter((assignment) => assignment.user_id === user.id && warehouseById.has(assignment.warehouse_id))
        .map((assignment) => assignment.warehouse_id);
      return {
        ...user,
        roleList: JSON.parse(user.roles || '[]'),
        warehouseIds,
        warehouseCodes: warehouseIds.map((id) => warehouseById.get(id).code).sort()
      };
    });

    res.render('users', {
      pageTitle: 'Users',
      user: req.session.user,
      users: normalizedUsers,
      warehouses,
      availableRoles,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load users error:', error.message);
    res.status(500).send('Unable to load users.');
  }
});

app.post('/users', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/users?error=You do not have permission to manage users.');
  }

  const username = String(req.body.username || '').trim();
  const fullName = String(req.body.full_name || '').trim();
  const password = String(req.body.password || '');
  const roles = parseRoles(req.body.roles);

  if (!username || !fullName || !password) {
    return res.redirect('/users?error=Username, full name, and password are required.');
  }

  if (roles.length === 0) {
    return res.redirect('/users?error=At least one role is required.');
  }

  try {
    const warehouseSelection = await readWarehouseSelection(req.body);
    if (warehouseSelection.error) {
      return res.redirect(`/users?error=${encodeURIComponent(warehouseSelection.error)}`);
    }

    const existing = await dbGet('SELECT id FROM users WHERE username = ?', [username]);
    if (existing) {
      return res.redirect('/users?error=That username already exists.');
    }

    const passwordHash = await bcrypt.hash(password, 10);
    const created = await dbRun(
      'INSERT INTO users (username, password_hash, full_name, roles, is_active) VALUES (?, ?, ?, ?, ?)',
      [username, passwordHash, fullName, JSON.stringify(roles), 1]
    );
    await saveWarehouseAccess(created.id, warehouseSelection);

    return res.redirect('/users?success=User created successfully.');
  } catch (error) {
    console.error('Create user error:', error.message);
    return res.redirect('/users?error=Unable to create user.');
  }
});

app.post('/users/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/users?error=You do not have permission to manage users.');
  }

  try {
    const targetId = Number(req.params.id);
    const targetUser = await dbGet('SELECT * FROM users WHERE id = ?', [targetId]);

    if (!targetUser) {
      return res.redirect('/users?error=User not found.');
    }

    const username = String(req.body.username || '').trim();
    const fullName = String(req.body.full_name || '').trim();
    const roles = parseRoles(req.body.roles);
    const password = String(req.body.password || '').trim();

    if (!username || !fullName) {
      return res.redirect('/users?error=Username and full name are required.');
    }

    if (roles.length === 0) {
      return res.redirect('/users?error=At least one role is required.');
    }

    if (targetUser.username === superuser.username && req.session.user.username !== superuser.username) {
      return res.redirect('/users?error=Only the superuser can edit the primary administrator account.');
    }

    // The primary administrator always keeps access to every warehouse.
    const warehouseSelection = targetUser.username === superuser.username
      ? { allWarehouses: true, warehouseIds: [] }
      : await readWarehouseSelection(req.body);
    if (warehouseSelection.error) {
      return res.redirect(`/users?error=${encodeURIComponent(warehouseSelection.error)}`);
    }

    let finalPasswordHash = targetUser.password_hash;
    if (password) {
      finalPasswordHash = await bcrypt.hash(password, 10);
    }

    await dbRun(
      'UPDATE users SET username = ?, full_name = ?, roles = ?, password_hash = ? WHERE id = ?',
      [username, fullName, JSON.stringify(roles), finalPasswordHash, targetId]
    );
    await saveWarehouseAccess(targetId, warehouseSelection);

    return res.redirect('/users?success=User updated successfully.');
  } catch (error) {
    console.error('Update user error:', error.message);
    return res.redirect('/users?error=Unable to update user.');
  }
});

app.post('/users/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/users?error=You do not have permission to manage users.');
  }

  try {
    const targetId = Number(req.params.id);
    const targetUser = await dbGet('SELECT * FROM users WHERE id = ?', [targetId]);

    if (!targetUser) {
      return res.redirect('/users?error=User not found.');
    }

    if (targetUser.username === superuser.username) {
      return res.redirect('/users?error=The primary administrator account cannot be deleted.');
    }

    if (String(req.session.user.username) === String(targetUser.username)) {
      return res.redirect('/users?error=You cannot delete your own account while signed in.');
    }

    await dbRun('DELETE FROM user_warehouses WHERE user_id = ?', [targetId]);
    await dbRun('DELETE FROM users WHERE id = ?', [targetId]);
    return res.redirect('/users?success=User deleted successfully.');
  } catch (error) {
    console.error('Delete user error:', error.message);
    return res.redirect('/users?error=Unable to delete user.');
  }
});

app.post('/users/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/users?error=You do not have permission to manage users.');
  }

  try {
    const targetId = Number(req.params.id);
    const targetUser = await dbGet('SELECT * FROM users WHERE id = ?', [targetId]);

    if (!targetUser) {
      return res.redirect('/users?error=User not found.');
    }

    if (targetUser.username === superuser.username && req.session.user.username !== superuser.username) {
      return res.redirect('/users?error=Only the superuser can change the primary administrator account.');
    }

    const nextState = targetUser.is_active ? 0 : 1;
    await dbRun('UPDATE users SET is_active = ? WHERE id = ?', [nextState, targetId]);

    return res.redirect('/users?success=User status updated.');
  } catch (error) {
    console.error('Toggle user status error:', error.message);
    return res.redirect('/users?error=Unable to update user status.');
  }
});

app.get('/resource-types', ensureAuthenticated, async (req, res) => {
  try {
    const warehouses = await dbAll('SELECT * FROM warehouses ORDER BY code ASC');
    const resourceCategories = await dbAll(`
      SELECT rc.*, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_categories rc
      LEFT JOIN warehouses w ON w.id = rc.warehouse_id
      ORDER BY w.code ASC, rc.code ASC
    `);
    const resourceTypes = await dbAll(`
      SELECT rt.*, rc.name AS resource_category_name, rc.code AS resource_category_code, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_types rt
      LEFT JOIN resource_categories rc ON rc.id = rt.resource_category_id
      LEFT JOIN warehouses w ON w.id = rt.warehouse_id
      ORDER BY w.code ASC, rc.code ASC, rt.pricing_priority ASC, rt.code ASC
    `);

    res.render('resource_types', {
      pageTitle: 'Resource Types',
      user: req.session.user,
      warehouses,
      resourceCategories,
      resourceTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load resource types error:', error.message);
    res.status(500).send('Unable to load resource types.');
  }
});

app.get('/resources', ensureAuthenticated, async (req, res) => {
  try {
    const warehouses = await dbAll('SELECT * FROM warehouses ORDER BY code ASC');
    const resourceCategories = await dbAll(`
      SELECT rc.*, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_categories rc
      LEFT JOIN warehouses w ON w.id = rc.warehouse_id
      ORDER BY w.code ASC, rc.code ASC
    `);
    const resourceTypes = await dbAll(`
      SELECT rt.*, rc.name AS resource_category_name, rc.code AS resource_category_code, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_types rt
      LEFT JOIN resource_categories rc ON rc.id = rt.resource_category_id
      LEFT JOIN warehouses w ON w.id = rt.warehouse_id
      ORDER BY w.code ASC, rc.code ASC, rt.pricing_priority ASC, rt.code ASC
    `);
    const resources = await dbAll(`
      SELECT r.*, w.name AS warehouse_name, w.code AS warehouse_code, rc.name AS resource_category_name, rc.code AS resource_category_code, rt.name AS resource_type_name, rt.code AS resource_type_code
      FROM resources r
      LEFT JOIN warehouses w ON w.id = r.warehouse_id
      LEFT JOIN resource_categories rc ON rc.id = r.resource_category_id
      LEFT JOIN resource_types rt ON rt.id = r.resource_type_id
      ORDER BY w.code ASC, rc.code ASC, rt.code ASC, r.name ASC
    `);

    res.render('resources', {
      pageTitle: 'Resources',
      user: req.session.user,
      warehouses,
      resourceCategories,
      resourceTypes,
      resources,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load resources error:', error.message);
    res.status(500).send('Unable to load resources.');
  }
});

app.get('/movement-types', ensureAuthenticated, async (req, res) => {
  try {
    const resourceTypes = await dbAll(`
      SELECT rt.*, rc.name AS resource_category_name, rc.code AS resource_category_code, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_types rt
      LEFT JOIN resource_categories rc ON rc.id = rt.resource_category_id
      LEFT JOIN warehouses w ON w.id = rt.warehouse_id
      ORDER BY w.code ASC, rc.code ASC, rt.pricing_priority ASC, rt.code ASC
    `);
    const movementTypes = await dbAll(`
      SELECT mt.*, src.name AS source_resource_type_name, src.code AS source_resource_type_code, dst.name AS destination_resource_type_name, dst.code AS destination_resource_type_code
      FROM movement_types mt
      LEFT JOIN resource_types src ON src.id = mt.source_resource_type_id
      LEFT JOIN resource_types dst ON dst.id = mt.destination_resource_type_id
      ORDER BY mt.code ASC
    `);

    res.render('movement_types', {
      pageTitle: 'Movement Types',
      user: req.session.user,
      resourceTypes,
      movementTypes,
      movementOrderTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load movement types error:', error.message);
    res.status(500).send('Unable to load movement types.');
  }
});

app.post('/movement-types', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/movement-types?error=You do not have permission to manage movement types.');
  }

  const code = String(req.body.code || '').trim();
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  const sourceResourceTypeId = Number(req.body.source_resource_type_id);
  const destinationResourceTypeId = Number(req.body.destination_resource_type_id);

  if (!/^\d{3}$/.test(code) || !name || !sourceResourceTypeId || !destinationResourceTypeId) {
    return res.redirect('/movement-types?error=Movement type code must be a three-digit number along with a name and source/destination resource types.');
  }

  const { orderType, valid: orderTypeValid } = readMovementOrderType(req.body);
  if (!orderTypeValid) {
    return res.redirect('/movement-types?error=Order type must be Goods Receipt or Goods Issue.');
  }

  try {
    const sourceResourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [sourceResourceTypeId]);
    const destinationResourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [destinationResourceTypeId]);

    if (!sourceResourceType || !destinationResourceType) {
      return res.redirect('/movement-types?error=Selected source or destination resource type was not found.');
    }

    const existing = await dbGet('SELECT id FROM movement_types WHERE code = ?', [code]);
    if (existing) {
      return res.redirect('/movement-types?error=That movement type code already exists.');
    }

    await dbRun(
      'INSERT INTO movement_types (code, name, description, source_resource_type_id, destination_resource_type_id, order_type, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [code, name, description, sourceResourceTypeId, destinationResourceTypeId, orderType, 1]
    );

    return res.redirect('/movement-types?success=Movement type created successfully.');
  } catch (error) {
    console.error('Create movement type error:', error.message);
    return res.redirect('/movement-types?error=Unable to create movement type.');
  }
});

app.post('/movement-types/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/movement-types?error=You do not have permission to manage movement types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM movement_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/movement-types?error=Movement type not found.');
    }

    const submittedCode = String(req.body.code || '').trim();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/movement-types?error=Movement type code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const sourceResourceTypeId = Number(req.body.source_resource_type_id);
    const destinationResourceTypeId = Number(req.body.destination_resource_type_id);

    if (!code || !name || !sourceResourceTypeId || !destinationResourceTypeId) {
      return res.redirect('/movement-types?error=Movement type code, name, and source/destination resource types are required.');
    }

    const { orderType, valid: orderTypeValid } = readMovementOrderType(req.body);
    if (!orderTypeValid) {
      return res.redirect('/movement-types?error=Order type must be Goods Receipt or Goods Issue.');
    }

    const sourceResourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [sourceResourceTypeId]);
    const destinationResourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [destinationResourceTypeId]);

    if (!sourceResourceType || !destinationResourceType) {
      return res.redirect('/movement-types?error=Selected source or destination resource type was not found.');
    }

    await dbRun(
      'UPDATE movement_types SET name = ?, description = ?, source_resource_type_id = ?, destination_resource_type_id = ?, order_type = ? WHERE id = ?',
      [name, description, sourceResourceTypeId, destinationResourceTypeId, orderType, targetId]
    );

    return res.redirect('/movement-types?success=Movement type updated successfully.');
  } catch (error) {
    console.error('Update movement type error:', error.message);
    return res.redirect('/movement-types?error=Unable to update movement type.');
  }
});

app.post('/movement-types/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/movement-types?error=You do not have permission to manage movement types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM movement_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/movement-types?error=Movement type not found.');
    }

    await dbRun('DELETE FROM movement_types WHERE id = ?', [targetId]);
    return res.redirect('/movement-types?success=Movement type deleted successfully.');
  } catch (error) {
    console.error('Delete movement type error:', error.message);
    return res.redirect('/movement-types?error=Unable to delete movement type.');
  }
});

app.post('/movement-types/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/movement-types?error=You do not have permission to manage movement types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM movement_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/movement-types?error=Movement type not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE movement_types SET is_active = ? WHERE id = ?', [nextState, targetId]);
    return res.redirect('/movement-types?success=Movement type status updated.');
  } catch (error) {
    console.error('Toggle movement type error:', error.message);
    return res.redirect('/movement-types?error=Unable to update movement type status.');
  }
});

app.post('/resource-types', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage resource types.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  const pricingPriority = Number(req.body.pricing_priority || 0);
  const warehouseId = Number(req.body.warehouse_id);
  const resourceCategoryId = Number(req.body.resource_category_id);

  if (!code || !name || Number.isNaN(pricingPriority) || !warehouseId || !resourceCategoryId) {
    return res.redirect('/resource-types?error=Resource type code, warehouse, resource category, name, and pricing priority are required.');
  }

  try {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-types?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resource-types?error=Selected resource category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resource-types?error=Selected resource category does not belong to the selected warehouse.');
    }

    const existing = await dbGet('SELECT id FROM resource_types WHERE resource_category_id = ? AND code = ?', [resourceCategoryId, code]);
    if (existing) {
      return res.redirect('/resource-types?error=That resource type code already exists for the selected category.');
    }

    await dbRun(
      'INSERT INTO resource_types (warehouse_id, resource_category_id, code, name, description, pricing_priority, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [warehouseId, resourceCategoryId, code, name, description, pricingPriority, 1]
    );

    return res.redirect('/resource-types?success=Resource type created successfully.');
  } catch (error) {
    console.error('Create resource type error:', error.message);
    return res.redirect('/resource-types?error=Unable to create resource type.');
  }
});

app.post('/resources', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resources?error=You do not have permission to manage resources.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  const warehouseId = Number(req.body.warehouse_id);
  const resourceCategoryId = Number(req.body.resource_category_id);
  const resourceTypeId = Number(req.body.resource_type_id);

  if (!code || !name || !warehouseId || !resourceCategoryId || !resourceTypeId) {
    return res.redirect('/resources?error=Resource code, warehouse, resource category, and resource type are required.');
  }

  try {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resources?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resources?error=Selected resource category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resources?error=Selected resource category does not belong to the selected warehouse.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resources?error=Selected resource type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId || resourceType.resource_category_id !== resourceCategoryId) {
      return res.redirect('/resources?error=Selected resource type does not belong to the selected warehouse and category.');
    }

    const existing = await dbGet(
      'SELECT id FROM resources WHERE warehouse_id = ? AND resource_category_id = ? AND resource_type_id = ? AND code = ?',
      [warehouseId, resourceCategoryId, resourceTypeId, code]
    );
    if (existing) {
      return res.redirect('/resources?error=That resource code already exists for the selected warehouse, category, and type.');
    }

    await dbRun(
      'INSERT INTO resources (warehouse_id, resource_category_id, resource_type_id, code, name, description, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [warehouseId, resourceCategoryId, resourceTypeId, code, name, description, 1]
    );

    return res.redirect('/resources?success=Resource created successfully.');
  } catch (error) {
    console.error('Create resource error:', error.message);
    return res.redirect('/resources?error=Unable to create resource.');
  }
});

app.post('/resources/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resources?error=You do not have permission to manage resources.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resources WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resources?error=Resource not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/resources?error=Resource code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const warehouseId = Number(req.body.warehouse_id);
    const resourceCategoryId = Number(req.body.resource_category_id);
    const resourceTypeId = Number(req.body.resource_type_id);

    if (!code || !name || !warehouseId || !resourceCategoryId || !resourceTypeId) {
      return res.redirect('/resources?error=Resource code, warehouse, resource category, and resource type are required.');
    }

    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resources?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resources?error=Selected resource category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resources?error=Selected resource category does not belong to the selected warehouse.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resources?error=Selected resource type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId || resourceType.resource_category_id !== resourceCategoryId) {
      return res.redirect('/resources?error=Selected resource type does not belong to the selected warehouse and category.');
    }

    await dbRun(
      'UPDATE resources SET warehouse_id = ?, resource_category_id = ?, resource_type_id = ?, name = ?, description = ? WHERE id = ?',
      [warehouseId, resourceCategoryId, resourceTypeId, name, description, targetId]
    );

    return res.redirect('/resources?success=Resource updated successfully.');
  } catch (error) {
    console.error('Update resource error:', error.message);
    return res.redirect('/resources?error=Unable to update resource.');
  }
});

app.post('/resources/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resources?error=You do not have permission to manage resources.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resources WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resources?error=Resource not found.');
    }

    const holdsStock = await dbGet(
      'SELECT 1 FROM inventory WHERE resource_id = ? UNION ALL SELECT 1 FROM cycle_counts WHERE resource_id = ? LIMIT 1',
      [targetId, targetId]
    );
    if (holdsStock) {
      return res.redirect('/resources?error=This resource holds stock or has cycle counts. Deactivate it instead.');
    }

    await dbRun('DELETE FROM resources WHERE id = ?', [targetId]);
    return res.redirect('/resources?success=Resource deleted successfully.');
  } catch (error) {
    console.error('Delete resource error:', error.message);
    return res.redirect('/resources?error=Unable to delete resource.');
  }
});

app.post('/resources/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resources?error=You do not have permission to manage resources.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resources WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resources?error=Resource not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE resources SET is_active = ? WHERE id = ?', [nextState, targetId]);
    return res.redirect('/resources?success=Resource status updated.');
  } catch (error) {
    console.error('Toggle resource status error:', error.message);
    return res.redirect('/resources?error=Unable to update resource status.');
  }
});

app.post('/resource-types/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage resource types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-types?error=Resource type not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/resource-types?error=Resource type code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const pricingPriority = Number(req.body.pricing_priority || 0);
    const warehouseId = Number(req.body.warehouse_id);
    const resourceCategoryId = Number(req.body.resource_category_id);

    if (!code || !name || Number.isNaN(pricingPriority) || !warehouseId || !resourceCategoryId) {
      return res.redirect('/resource-types?error=Resource type code, warehouse, resource category, name, and pricing priority are required.');
    }

    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-types?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resource-types?error=Selected resource category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resource-types?error=Selected resource category does not belong to the selected warehouse.');
    }

    await dbRun(
      'UPDATE resource_types SET warehouse_id = ?, resource_category_id = ?, name = ?, description = ?, pricing_priority = ? WHERE id = ?',
      [warehouseId, resourceCategoryId, name, description, pricingPriority, targetId]
    );

    return res.redirect('/resource-types?success=Resource type updated successfully.');
  } catch (error) {
    console.error('Update resource type error:', error.message);
    return res.redirect('/resource-types?error=Unable to update resource type.');
  }
});

app.post('/resource-types/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage resource types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-types?error=Resource type not found.');
    }

    await dbRun('DELETE FROM resource_types WHERE id = ?', [targetId]);
    return res.redirect('/resource-types?success=Resource type deleted successfully.');
  } catch (error) {
    console.error('Delete resource type error:', error.message);
    return res.redirect('/resource-types?error=Unable to delete resource type.');
  }
});

app.post('/resource-types/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage resource types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-types?error=Resource type not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE resource_types SET is_active = ? WHERE id = ?', [nextState, targetId]);

    return res.redirect('/resource-types?success=Resource type status updated.');
  } catch (error) {
    console.error('Toggle resource type status error:', error.message);
    return res.redirect('/resource-types?error=Unable to update resource type status.');
  }
});

app.get('/warehouses', ensureAuthenticated, async (req, res) => {
  try {
    const warehouses = await dbAll('SELECT * FROM warehouses ORDER BY code ASC');

    res.render('warehouses', {
      pageTitle: 'Warehouses',
      user: req.session.user,
      warehouses,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load warehouses error:', error.message);
    res.status(500).send('Unable to load warehouses.');
  }
});

app.post('/warehouses', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/warehouses?error=You do not have permission to manage warehouses.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  const address = String(req.body.address || '').trim();

  if (!code || !name || !address) {
    return res.redirect('/warehouses?error=Warehouse code, name, and address are required.');
  }

  try {
    const existing = await dbGet('SELECT id FROM warehouses WHERE code = ?', [code]);
    if (existing) {
      return res.redirect('/warehouses?error=That warehouse code already exists.');
    }

    await dbRun(
      'INSERT INTO warehouses (code, name, description, address, is_active) VALUES (?, ?, ?, ?, ?)',
      [code, name, description, address, 1]
    );

    return res.redirect('/warehouses?success=Warehouse created successfully.');
  } catch (error) {
    console.error('Create warehouse error:', error.message);
    return res.redirect('/warehouses?error=Unable to create warehouse.');
  }
});

app.post('/warehouses/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/warehouses?error=You do not have permission to manage warehouses.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM warehouses WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/warehouses?error=Warehouse not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/warehouses?error=Warehouse code is a key field and cannot be changed.');
    }

    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const address = String(req.body.address || '').trim();

    if (!target.code || !name || !address) {
      return res.redirect('/warehouses?error=Warehouse code, name, and address are required.');
    }

    await dbRun(
      'UPDATE warehouses SET name = ?, description = ?, address = ? WHERE id = ?',
      [name, description, address, targetId]
    );

    return res.redirect('/warehouses?success=Warehouse updated successfully.');
  } catch (error) {
    console.error('Update warehouse error:', error.message);
    return res.redirect('/warehouses?error=Unable to update warehouse.');
  }
});

app.post('/warehouses/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/warehouses?error=You do not have permission to manage warehouses.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM warehouses WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/warehouses?error=Warehouse not found.');
    }

    const usedByOrder = await dbGet('SELECT id FROM orders WHERE warehouse_id = ? LIMIT 1', [targetId]);
    if (usedByOrder) {
      return res.redirect('/warehouses?error=This warehouse is used by orders. Deactivate it instead.');
    }

    await dbRun('DELETE FROM user_warehouses WHERE warehouse_id = ?', [targetId]);
    await dbRun('DELETE FROM warehouses WHERE id = ?', [targetId]);
    return res.redirect('/warehouses?success=Warehouse deleted successfully.');
  } catch (error) {
    console.error('Delete warehouse error:', error.message);
    return res.redirect('/warehouses?error=Unable to delete warehouse.');
  }
});

app.post('/warehouses/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/warehouses?error=You do not have permission to manage warehouses.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM warehouses WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/warehouses?error=Warehouse not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE warehouses SET is_active = ? WHERE id = ?', [nextState, targetId]);
    return res.redirect('/warehouses?success=Warehouse status updated.');
  } catch (error) {
    console.error('Toggle warehouse status error:', error.message);
    return res.redirect('/warehouses?error=Unable to update warehouse status.');
  }
});

app.get('/resource-categories', ensureAuthenticated, async (req, res) => {
  try {
    const warehouses = await dbAll('SELECT * FROM warehouses ORDER BY code ASC');
    const resourceTypes = await dbAll(`
      SELECT rt.*, rc.name AS resource_category_name, rc.code AS resource_category_code, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_types rt
      LEFT JOIN resource_categories rc ON rc.id = rt.resource_category_id
      LEFT JOIN warehouses w ON w.id = rt.warehouse_id
      WHERE rt.is_active = 1
      ORDER BY w.code ASC, rt.pricing_priority ASC, rt.code ASC
    `);
    const resourceCategories = await dbAll(`
      SELECT rc.*, rt.name AS resource_type_name, rt.code AS resource_type_code, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_categories rc
      LEFT JOIN resource_types rt ON rt.id = rc.resource_type_id
      LEFT JOIN warehouses w ON w.id = rc.warehouse_id
      ORDER BY w.code ASC, rc.code ASC
    `);
    const normalizedCategories = resourceCategories.map((category) => ({
      ...category,
      allowedActionList: parseAllowedActions(category.allowed_actions),
      resourceTypeName: category.resource_type_name || '—',
      resourceTypeCode: category.resource_type_code || '—',
      warehouseName: category.warehouse_name || '—',
      warehouseCode: category.warehouse_code || '—'
    }));

    res.render('resource_categories', {
      pageTitle: 'Resource Categories',
      user: req.session.user,
      warehouses,
      resourceCategories: normalizedCategories,
      resourceTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load resource categories error:', error.message);
    res.status(500).send('Unable to load resource categories.');
  }
});

app.post('/resource-categories', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-categories?error=You do not have permission to manage categories.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  const allowedActions = serializeAllowedActions(req.body.allowed_actions);
  const warehouseId = Number(req.body.warehouse_id);
  const resourceTypeId = Number(req.body.resource_type_id);
  const isActive = req.body.is_active === undefined ? 1 : Number(req.body.is_active);

  if (!code || !name || !allowedActions || !warehouseId || !resourceTypeId) {
    return res.redirect('/resource-categories?error=Category code, warehouse, resource type, and at least one action are required.');
  }

  try {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-categories?error=Selected warehouse was not found.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resource-categories?error=Selected resource type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId) {
      return res.redirect('/resource-categories?error=Selected resource type does not belong to the selected warehouse.');
    }

    const existing = await dbGet('SELECT id FROM resource_categories WHERE code = ?', [code]);
    if (existing) {
      return res.redirect('/resource-categories?error=That category code already exists.');
    }

    await dbRun(
      'INSERT INTO resource_categories (code, name, description, allowed_actions, warehouse_id, resource_type_id, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [code, name, description, allowedActions, warehouseId, resourceTypeId, isActive]
    );

    return res.redirect('/resource-categories?success=Resource category created successfully.');
  } catch (error) {
    console.error('Create resource category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to create resource category.');
  }
});

app.post('/resource-categories/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-categories?error=You do not have permission to manage categories.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-categories?error=Resource category not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/resource-categories?error=Resource code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const allowedActions = serializeAllowedActions(req.body.allowed_actions);
    const warehouseId = Number(req.body.warehouse_id);
    const resourceTypeId = Number(req.body.resource_type_id);

    if (!code || !name || !allowedActions || !warehouseId || !resourceTypeId) {
      return res.redirect('/resource-categories?error=Category code, warehouse, resource type, and at least one action are required.');
    }

    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-categories?error=Selected warehouse was not found.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resource-categories?error=Selected resource type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId) {
      return res.redirect('/resource-categories?error=Selected resource type does not belong to the selected warehouse.');
    }

    await dbRun(
      'UPDATE resource_categories SET name = ?, description = ?, allowed_actions = ?, warehouse_id = ?, resource_type_id = ? WHERE id = ?',
      [name, description, allowedActions, warehouseId, resourceTypeId, targetId]
    );

    return res.redirect('/resource-categories?success=Resource category updated successfully.');
  } catch (error) {
    console.error('Update resource category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to update resource category.');
  }
});

app.post('/resource-categories/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-categories?error=You do not have permission to manage categories.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-categories?error=Resource category not found.');
    }

    await dbRun('DELETE FROM resource_categories WHERE id = ?', [targetId]);
    return res.redirect('/resource-categories?success=Resource category deleted successfully.');
  } catch (error) {
    console.error('Delete resource category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to delete resource category.');
  }
});

app.post('/resource-categories/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-categories?error=You do not have permission to manage categories.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-categories?error=Resource category not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE resource_categories SET is_active = ? WHERE id = ?', [nextState, targetId]);

    return res.redirect('/resource-categories?success=Resource category status updated.');
  } catch (error) {
    console.error('Toggle resource category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to toggle resource category.');
  }
});

app.get('/products', ensureAuthenticated, async (req, res) => {
  try {
    const products = await dbAll('SELECT * FROM products ORDER BY code ASC');

    res.render('products', {
      pageTitle: 'Products',
      user: req.session.user,
      products,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load products error:', error.message);
    res.status(500).send('Unable to load products.');
  }
});

app.post('/products', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/products?error=You do not have permission to manage products.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const materialType = String(req.body.material_type || '').trim();
  const baseUom = String(req.body.base_uom || '').trim();
  const materialGroup = String(req.body.material_group || '').trim();
  const description = String(req.body.description || '').trim();

  if (!code || !name) {
    return res.redirect('/products?error=Product code and name are required.');
  }

  try {
    const existing = await dbGet('SELECT id FROM products WHERE code = ?', [code]);
    if (existing) {
      return res.redirect('/products?error=That product code already exists.');
    }

    await dbRun(
      'INSERT INTO products (code, name, material_type, base_uom, material_group, description, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [code, name, materialType, baseUom, materialGroup, description, 1]
    );

    return res.redirect('/products?success=Product created successfully.');
  } catch (error) {
    console.error('Create product error:', error.message);
    return res.redirect('/products?error=Unable to create product.');
  }
});

app.post('/products/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/products?error=You do not have permission to manage products.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM products WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/products?error=Product not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/products?error=Product code is a key field and cannot be changed.');
    }

    const name = String(req.body.name || '').trim();
    const materialType = String(req.body.material_type || '').trim();
    const baseUom = String(req.body.base_uom || '').trim();
    const materialGroup = String(req.body.material_group || '').trim();
    const description = String(req.body.description || '').trim();

    if (!target.code || !name) {
      return res.redirect('/products?error=Product code and name are required.');
    }

    await dbRun(
      'UPDATE products SET name = ?, material_type = ?, base_uom = ?, material_group = ?, description = ? WHERE id = ?',
      [name, materialType, baseUom, materialGroup, description, targetId]
    );

    return res.redirect('/products?success=Product updated successfully.');
  } catch (error) {
    console.error('Update product error:', error.message);
    return res.redirect('/products?error=Unable to update product.');
  }
});

app.post('/products/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/products?error=You do not have permission to manage products.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM products WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/products?error=Product not found.');
    }

    const usedByOrder = await dbGet('SELECT id FROM order_items WHERE product_id = ? LIMIT 1', [targetId]);
    if (usedByOrder) {
      return res.redirect('/products?error=This product is used on order items. Deactivate it instead.');
    }

    const usedByStock = await dbGet(
      'SELECT 1 FROM inventory WHERE product_id = ? UNION ALL SELECT 1 FROM cycle_count_items WHERE product_id = ? LIMIT 1',
      [targetId, targetId]
    );
    if (usedByStock) {
      return res.redirect('/products?error=This product has stock or cycle counts. Deactivate it instead.');
    }

    await dbRun('DELETE FROM products WHERE id = ?', [targetId]);
    return res.redirect('/products?success=Product deleted successfully.');
  } catch (error) {
    console.error('Delete product error:', error.message);
    return res.redirect('/products?error=Unable to delete product.');
  }
});

app.post('/products/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/products?error=You do not have permission to manage products.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM products WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/products?error=Product not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE products SET is_active = ? WHERE id = ?', [nextState, targetId]);
    return res.redirect('/products?success=Product status updated.');
  } catch (error) {
    console.error('Toggle product status error:', error.message);
    return res.redirect('/products?error=Unable to update product status.');
  }
});

function readPartnerFields(body) {
  return {
    name: String(body.name || '').trim(),
    partnerType: String(body.partner_type || '').trim(),
    address: String(body.address || '').trim(),
    city: String(body.city || '').trim(),
    postalCode: String(body.postal_code || '').trim(),
    country: String(body.country || '').trim().toUpperCase(),
    phone: String(body.phone || '').trim(),
    email: String(body.email || '').trim(),
    taxNumber: String(body.tax_number || '').trim().toUpperCase()
  };
}

function validatePartnerFields(fields) {
  if (!fields.name) {
    return 'Partner name is required.';
  }
  if (!availablePartnerTypes.includes(fields.partnerType)) {
    return 'Please select a valid partner type.';
  }
  if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) {
    return 'Please enter a valid email address.';
  }
  return '';
}

app.get('/partners', ensureAuthenticated, async (req, res) => {
  try {
    const partners = await dbAll('SELECT * FROM partners ORDER BY code ASC');

    res.render('partners', {
      pageTitle: 'Partners',
      user: req.session.user,
      partners,
      partnerTypes: availablePartnerTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load partners error:', error.message);
    res.status(500).send('Unable to load partners.');
  }
});

app.post('/partners', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/partners?error=You do not have permission to manage partners.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const fields = readPartnerFields(req.body);

  if (!code) {
    return res.redirect('/partners?error=Partner code is required.');
  }

  const validationError = validatePartnerFields(fields);
  if (validationError) {
    return res.redirect(`/partners?error=${encodeURIComponent(validationError)}`);
  }

  try {
    const existing = await dbGet('SELECT id FROM partners WHERE code = ?', [code]);
    if (existing) {
      return res.redirect('/partners?error=That partner code already exists.');
    }

    await dbRun(
      `INSERT INTO partners (code, name, partner_type, address, city, postal_code, country, phone, email, tax_number, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [code, fields.name, fields.partnerType, fields.address, fields.city, fields.postalCode, fields.country, fields.phone, fields.email, fields.taxNumber, 1]
    );

    return res.redirect('/partners?success=Partner created successfully.');
  } catch (error) {
    console.error('Create partner error:', error.message);
    return res.redirect('/partners?error=Unable to create partner.');
  }
});

app.post('/partners/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/partners?error=You do not have permission to manage partners.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM partners WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/partners?error=Partner not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/partners?error=Partner code is a key field and cannot be changed.');
    }

    const fields = readPartnerFields(req.body);
    const validationError = validatePartnerFields(fields);
    if (validationError) {
      return res.redirect(`/partners?error=${encodeURIComponent(validationError)}`);
    }

    await dbRun(
      `UPDATE partners
       SET name = ?, partner_type = ?, address = ?, city = ?, postal_code = ?, country = ?, phone = ?, email = ?, tax_number = ?
       WHERE id = ?`,
      [fields.name, fields.partnerType, fields.address, fields.city, fields.postalCode, fields.country, fields.phone, fields.email, fields.taxNumber, targetId]
    );

    return res.redirect('/partners?success=Partner updated successfully.');
  } catch (error) {
    console.error('Update partner error:', error.message);
    return res.redirect('/partners?error=Unable to update partner.');
  }
});

app.post('/partners/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/partners?error=You do not have permission to manage partners.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT id FROM partners WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/partners?error=Partner not found.');
    }

    const usedByOrder = await dbGet('SELECT id FROM orders WHERE partner_id = ? LIMIT 1', [targetId]);
    if (usedByOrder) {
      return res.redirect('/partners?error=This partner is used by orders. Deactivate it instead.');
    }

    await dbRun('DELETE FROM partners WHERE id = ?', [targetId]);
    return res.redirect('/partners?success=Partner deleted successfully.');
  } catch (error) {
    console.error('Delete partner error:', error.message);
    return res.redirect('/partners?error=Unable to delete partner.');
  }
});

app.post('/partners/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/partners?error=You do not have permission to manage partners.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM partners WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/partners?error=Partner not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE partners SET is_active = ? WHERE id = ?', [nextState, targetId]);
    return res.redirect('/partners?success=Partner status updated.');
  } catch (error) {
    console.error('Toggle partner status error:', error.message);
    return res.redirect('/partners?error=Unable to update partner status.');
  }
});

function isValidDateInput(value) {
  return !value || /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function readOrderHeader(body) {
  return {
    warehouseId: Number(body.warehouse_id),
    partnerId: Number(body.partner_id),
    documentDate: String(body.document_date || '').trim(),
    plannedDate: String(body.planned_date || '').trim(),
    reference: String(body.reference || '').trim(),
    status: String(body.status || 'Open').trim(),
    notes: String(body.notes || '').trim()
  };
}

async function validateOrderHeader(config, header) {
  const warehouse = await dbGet('SELECT id FROM warehouses WHERE id = ?', [header.warehouseId]);
  if (!warehouse) {
    return 'Please select a valid warehouse.';
  }

  const partner = await dbGet('SELECT partner_type FROM partners WHERE id = ?', [header.partnerId]);
  if (!partner || !config.partnerTypes.includes(partner.partner_type)) {
    return `Please select a valid ${config.partnerLabel.toLowerCase()}.`;
  }

  if (!isValidDateInput(header.documentDate) || !isValidDateInput(header.plannedDate)) {
    return 'Dates must be in YYYY-MM-DD format.';
  }

  if (!orderStatuses.includes(header.status)) {
    return 'Please select a valid status.';
  }

  return '';
}

function readOrderItem(body) {
  return {
    itemNumber: Number(body.item_number),
    productId: Number(body.product_id),
    quantity: Number(body.quantity),
    uom: String(body.uom || '').trim().toUpperCase(),
    processedQuantity: body.processed_quantity === undefined || body.processed_quantity === '' ? 0 : Number(body.processed_quantity),
    batch: String(body.batch || '').trim().toUpperCase()
  };
}

function validateOrderItem(item) {
  if (!Number.isInteger(item.itemNumber) || item.itemNumber <= 0) {
    return 'Item number must be a positive whole number.';
  }
  if (!Number.isFinite(item.quantity) || item.quantity <= 0) {
    return 'Quantity must be greater than zero.';
  }
  if (!Number.isFinite(item.processedQuantity) || item.processedQuantity < 0 || item.processedQuantity > item.quantity) {
    return 'Processed quantity must be between zero and the ordered quantity.';
  }
  return '';
}

function registerOrderRoutes(config) {
  const { basePath } = config;
  const redirectWith = (res, target, kind, message) => res.redirect(`${target}?${kind}=${encodeURIComponent(message)}`);
  const denyUnlessManager = (req, res, target) => {
    if (userMayManageUsers(req.session.user.roles)) return false;
    res.status(403);
    redirectWith(res, target, 'error', `You do not have permission to manage ${config.title.toLowerCase()}.`);
    return true;
  };
  const loadOrder = (id) => dbGet('SELECT * FROM orders WHERE id = ? AND order_type = ?', [Number(id), config.code]);
  const loadHeaderOptions = async () => ({
    warehouses: await dbAll('SELECT id, code, name FROM warehouses WHERE is_active = 1 ORDER BY code ASC'),
    partners: await dbAll(
      `SELECT id, code, name FROM partners
       WHERE is_active = 1 AND partner_type IN (${config.partnerTypes.map(() => '?').join(', ')})
       ORDER BY name ASC`,
      config.partnerTypes
    )
  });

  app.get(basePath, ensureAuthenticated, async (req, res) => {
    try {
      // Invalid filter values are ignored rather than rejected, so a stale bookmark still loads.
      const filters = {
        status: orderStatuses.includes(req.query.status) ? req.query.status : '',
        plannedFrom: isValidDateInput(req.query.planned_from) ? String(req.query.planned_from || '') : '',
        plannedTo: isValidDateInput(req.query.planned_to) ? String(req.query.planned_to || '') : ''
      };
      const conditions = ['o.order_type = ?'];
      const params = [config.code];
      if (filters.status) {
        conditions.push('o.status = ?');
        params.push(filters.status);
      }
      if (filters.plannedFrom) {
        conditions.push("o.planned_date != '' AND o.planned_date >= ?");
        params.push(filters.plannedFrom);
      }
      if (filters.plannedTo) {
        conditions.push("o.planned_date != '' AND o.planned_date <= ?");
        params.push(filters.plannedTo);
      }

      const orders = await dbAll(
        `SELECT o.*, w.code AS warehouse_code, p.code AS partner_code, p.name AS partner_name,
                (SELECT COUNT(*) FROM order_items i WHERE i.order_id = o.id) AS item_count
         FROM orders o
         LEFT JOIN warehouses w ON w.id = o.warehouse_id
         LEFT JOIN partners p ON p.id = o.partner_id
         WHERE ${conditions.join(' AND ')}
         ORDER BY o.document_number ASC`,
        params
      );

      res.render('orders', {
        pageTitle: config.title,
        user: req.session.user,
        config,
        orders,
        filters,
        statuses: orderStatuses,
        ...(await loadHeaderOptions()),
        successMessage: req.query.success || '',
        errorMessage: req.query.error || ''
      });
    } catch (error) {
      console.error(`Load ${config.title} error:`, error.message);
      res.status(500).send(`Unable to load ${config.title.toLowerCase()}.`);
    }
  });

  app.post(basePath, ensureAuthenticated, async (req, res) => {
    if (denyUnlessManager(req, res, basePath)) return;

    const documentNumber = String(req.body.document_number || '').trim().toUpperCase();
    const header = readOrderHeader(req.body);

    if (!documentNumber) {
      return redirectWith(res, basePath, 'error', `${config.documentLabel} number is required.`);
    }

    try {
      const validationError = await validateOrderHeader(config, header);
      if (validationError) {
        return redirectWith(res, basePath, 'error', validationError);
      }

      const existing = await dbGet('SELECT id FROM orders WHERE order_type = ? AND document_number = ?', [config.code, documentNumber]);
      if (existing) {
        return redirectWith(res, basePath, 'error', `${config.documentLabel} ${documentNumber} already exists.`);
      }

      const created = await dbRun(
        `INSERT INTO orders (order_type, document_number, warehouse_id, partner_id, document_date, planned_date, reference, status, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [config.code, documentNumber, header.warehouseId, header.partnerId, header.documentDate, header.plannedDate, header.reference, header.status, header.notes]
      );

      return redirectWith(res, `${basePath}/${created.id}`, 'success', `${config.singular} created. Add its items below.`);
    } catch (error) {
      console.error(`Create ${config.singular} error:`, error.message);
      return redirectWith(res, basePath, 'error', `Unable to create ${config.singular.toLowerCase()}.`);
    }
  });

  app.get(`${basePath}/:id`, ensureAuthenticated, async (req, res) => {
    try {
      const order = await dbGet(
        `SELECT o.*, w.code AS warehouse_code, w.name AS warehouse_name, p.code AS partner_code, p.name AS partner_name
         FROM orders o
         LEFT JOIN warehouses w ON w.id = o.warehouse_id
         LEFT JOIN partners p ON p.id = o.partner_id
         WHERE o.id = ? AND o.order_type = ?`,
        [Number(req.params.id), config.code]
      );

      if (!order) {
        return redirectWith(res, basePath, 'error', `${config.singular} not found.`);
      }

      const items = await dbAll(
        `SELECT i.*, pr.code AS product_code, pr.name AS product_name
         FROM order_items i
         LEFT JOIN products pr ON pr.id = i.product_id
         WHERE i.order_id = ?
         ORDER BY i.item_number ASC`,
        [order.id]
      );
      const products = await dbAll('SELECT id, code, name, base_uom FROM products WHERE is_active = 1 ORDER BY code ASC');
      const nextItemNumber = items.length ? Math.ceil((items[items.length - 1].item_number + 1) / 10) * 10 : 10;

      return res.render('order_detail', {
        pageTitle: `${config.singular} ${order.document_number}`,
        user: req.session.user,
        config,
        order,
        items,
        products,
        nextItemNumber,
        statuses: orderStatuses,
        ...(await loadHeaderOptions()),
        successMessage: req.query.success || '',
        errorMessage: req.query.error || ''
      });
    } catch (error) {
      console.error(`Load ${config.singular} error:`, error.message);
      return res.status(500).send(`Unable to load ${config.singular.toLowerCase()}.`);
    }
  });

  app.post(`${basePath}/:id`, ensureAuthenticated, async (req, res) => {
    const detailPath = `${basePath}/${Number(req.params.id)}`;
    if (denyUnlessManager(req, res, detailPath)) return;

    try {
      const order = await loadOrder(req.params.id);
      if (!order) {
        return redirectWith(res, basePath, 'error', `${config.singular} not found.`);
      }

      const submittedNumber = String(req.body.document_number || '').trim().toUpperCase();
      if (submittedNumber && submittedNumber !== order.document_number) {
        return redirectWith(res, detailPath, 'error', `${config.documentLabel} number is a key field and cannot be changed.`);
      }

      const header = readOrderHeader(req.body);
      const validationError = await validateOrderHeader(config, header);
      if (validationError) {
        return redirectWith(res, detailPath, 'error', validationError);
      }

      await dbRun(
        `UPDATE orders
         SET warehouse_id = ?, partner_id = ?, document_date = ?, planned_date = ?, reference = ?, status = ?, notes = ?
         WHERE id = ?`,
        [header.warehouseId, header.partnerId, header.documentDate, header.plannedDate, header.reference, header.status, header.notes, order.id]
      );

      return redirectWith(res, detailPath, 'success', `${config.singular} header updated.`);
    } catch (error) {
      console.error(`Update ${config.singular} error:`, error.message);
      return redirectWith(res, detailPath, 'error', `Unable to update ${config.singular.toLowerCase()}.`);
    }
  });

  app.post(`${basePath}/:id/delete`, ensureAuthenticated, async (req, res) => {
    if (denyUnlessManager(req, res, basePath)) return;

    try {
      const order = await loadOrder(req.params.id);
      if (!order) {
        return redirectWith(res, basePath, 'error', `${config.singular} not found.`);
      }

      await dbRun('DELETE FROM order_items WHERE order_id = ?', [order.id]);
      await dbRun('DELETE FROM orders WHERE id = ?', [order.id]);
      return redirectWith(res, basePath, 'success', `${config.singular} ${order.document_number} deleted.`);
    } catch (error) {
      console.error(`Delete ${config.singular} error:`, error.message);
      return redirectWith(res, basePath, 'error', `Unable to delete ${config.singular.toLowerCase()}.`);
    }
  });

  async function saveItem(req, res, itemId) {
    const detailPath = `${basePath}/${Number(req.params.id)}`;
    if (denyUnlessManager(req, res, detailPath)) return;

    try {
      const order = await loadOrder(req.params.id);
      if (!order) {
        return redirectWith(res, basePath, 'error', `${config.singular} not found.`);
      }

      const item = readOrderItem(req.body);
      const validationError = validateOrderItem(item);
      if (validationError) {
        return redirectWith(res, detailPath, 'error', validationError);
      }

      const product = await dbGet('SELECT id, base_uom FROM products WHERE id = ?', [item.productId]);
      if (!product) {
        return redirectWith(res, detailPath, 'error', 'Please select a valid product.');
      }
      const uom = item.uom || product.base_uom || '';

      const clash = await dbGet(
        'SELECT id FROM order_items WHERE order_id = ? AND item_number = ? AND id != ?',
        [order.id, item.itemNumber, itemId || 0]
      );
      if (clash) {
        return redirectWith(res, detailPath, 'error', `Item ${item.itemNumber} already exists on this document.`);
      }

      if (itemId) {
        const result = await dbRun(
          `UPDATE order_items
           SET item_number = ?, product_id = ?, quantity = ?, uom = ?, processed_quantity = ?, batch = ?
           WHERE id = ? AND order_id = ?`,
          [item.itemNumber, item.productId, item.quantity, uom, item.processedQuantity, item.batch, itemId, order.id]
        );
        if (!result.changes) {
          return redirectWith(res, detailPath, 'error', 'Item not found.');
        }
        return redirectWith(res, detailPath, 'success', `Item ${item.itemNumber} updated.`);
      }

      await dbRun(
        `INSERT INTO order_items (order_id, item_number, product_id, quantity, uom, processed_quantity, batch)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [order.id, item.itemNumber, item.productId, item.quantity, uom, item.processedQuantity, item.batch]
      );
      return redirectWith(res, detailPath, 'success', `Item ${item.itemNumber} added.`);
    } catch (error) {
      console.error(`Save ${config.singular} item error:`, error.message);
      return redirectWith(res, detailPath, 'error', 'Unable to save item.');
    }
  }

  app.post(`${basePath}/:id/items`, ensureAuthenticated, (req, res) => saveItem(req, res, null));
  app.post(`${basePath}/:id/items/:itemId`, ensureAuthenticated, (req, res) => saveItem(req, res, Number(req.params.itemId)));

  app.post(`${basePath}/:id/items/:itemId/delete`, ensureAuthenticated, async (req, res) => {
    const detailPath = `${basePath}/${Number(req.params.id)}`;
    if (denyUnlessManager(req, res, detailPath)) return;

    try {
      const order = await loadOrder(req.params.id);
      if (!order) {
        return redirectWith(res, basePath, 'error', `${config.singular} not found.`);
      }

      const result = await dbRun('DELETE FROM order_items WHERE id = ? AND order_id = ?', [Number(req.params.itemId), order.id]);
      if (!result.changes) {
        return redirectWith(res, detailPath, 'error', 'Item not found.');
      }
      return redirectWith(res, detailPath, 'success', 'Item deleted.');
    } catch (error) {
      console.error(`Delete ${config.singular} item error:`, error.message);
      return redirectWith(res, detailPath, 'error', 'Unable to delete item.');
    }
  });
}

orderTypes.forEach(registerOrderRoutes);

app.get('/reports/cycle-counts', ensureAuthenticated, async (req, res) => {
  if (!userMayViewReports(req.session.user.roles)) {
    return res.status(403).redirect('/transactions?error=' + encodeURIComponent('You do not have permission to view reports.'));
  }

  try {
    const warehouses = await loadAccessibleWarehouses(req.session.user.id);
    const isManager = userMayManageUsers(req.session.user.roles);

    let rows = [];
    if (warehouses.length) {
      const placeholders = warehouses.map(() => '?').join(', ');
      const params = warehouses.map((warehouse) => warehouse.id);
      if (!isManager) params.push(req.session.user.id);

      rows = await dbAll(
        `SELECT cc.id AS count_id, cc.count_type, cc.status, cc.created_at,
                w.code AS warehouse_code, w.name AS warehouse_name,
                r.code AS resource_code, r.name AS resource_name,
                u.full_name AS counted_by_name,
                p.code AS product_code, p.name AS product_name,
                i.batch, i.uom, i.system_quantity, i.counted_quantity
         FROM cycle_counts cc
         JOIN cycle_count_items i ON i.cycle_count_id = cc.id
         LEFT JOIN warehouses w ON w.id = cc.warehouse_id
         LEFT JOIN resources r ON r.id = cc.resource_id
         LEFT JOIN users u ON u.id = cc.counted_by
         LEFT JOIN products p ON p.id = i.product_id
         WHERE cc.warehouse_id IN (${placeholders}) ${isManager ? '' : 'AND cc.counted_by = ?'}
         ORDER BY cc.id DESC, i.id ASC`,
        params
      );
    }

    const counts = rows.map((row) => {
      const option = transactionOptions.find((candidate) => candidate.countType === row.count_type);
      // A blind count hides system quantity/variance from its own counter —
      // same rule as the count detail page — but a manager can still see it
      // here for oversight.
      const showSystemQuantity = !option || !option.blind || isManager;
      const variance = row.counted_quantity - row.system_quantity;
      return {
        ...row,
        number: countNumber({ id: row.count_id, count_type: row.count_type }),
        title: option ? option.title : row.count_type,
        showSystemQuantity,
        variance
      };
    });

    res.render('reports_cycle_count', {
      pageTitle: 'Cycle Count Report',
      user: req.session.user,
      counts,
      showAllCounters: isManager,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load cycle count report error:', error.message);
    res.status(500).send('Unable to load the cycle count report.');
  }
});

app.get('/reports/inventory', ensureAuthenticated, async (req, res) => {
  if (!userMayViewReports(req.session.user.roles)) {
    return res.status(403).redirect('/transactions?error=' + encodeURIComponent('You do not have permission to view reports.'));
  }

  try {
    const warehouses = await loadAccessibleWarehouses(req.session.user.id);

    let inventory = [];
    if (warehouses.length) {
      const placeholders = warehouses.map(() => '?').join(', ');
      inventory = await dbAll(
        `SELECT inv.resource_id, inv.product_id, inv.batch, inv.quantity, inv.uom, inv.updated_at,
                w.code AS warehouse_code, w.name AS warehouse_name,
                r.code AS resource_code, r.name AS resource_name,
                p.code AS product_code, p.name AS product_name
         FROM inventory inv
         LEFT JOIN warehouses w ON w.id = inv.warehouse_id
         LEFT JOIN resources r ON r.id = inv.resource_id
         LEFT JOIN products p ON p.id = inv.product_id
         WHERE inv.warehouse_id IN (${placeholders})
         ORDER BY w.code ASC, r.code ASC, p.code ASC`,
        warehouses.map((warehouse) => warehouse.id)
      );
    }

    res.render('reports_inventory', {
      pageTitle: 'Inventory Report',
      user: req.session.user,
      inventory,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load inventory report error:', error.message);
    res.status(500).send('Unable to load the inventory report.');
  }
});

app.get('/api/health', async (req, res) => {
  try {
    await dbGet('SELECT 1 AS ok');
    res.json({ status: 'ok', database: 'sqlite' });
  } catch (error) {
    res.status(500).json({ status: 'error', details: error.message });
  }
});

const startupPromise = initializeDatabase();

module.exports = { app, initializeDatabase: () => startupPromise, db, availableRoles };

if (require.main === module) {
  startupPromise
    .then(() => {
      app.listen(port, () => {
        console.log(`SmartWMS is running on http://localhost:${port}`);
        console.log(`Default user: superuser / welcome5`);
        console.log(`SQLite database: ${dbPath}`);
      });
    })
    .catch((error) => {
      console.error('Application initialization failed.');
      console.error(error.message);
      process.exit(1);
    });
}
