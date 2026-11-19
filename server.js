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
const orderStatuses = ['Open', 'In Progress', 'Completed', 'Delivered', 'Cancelled'];
// Order types a movement type can be linked to. Blank means the movement is not tied to an order.
const movementOrderTypes = [
  { code: 'GR', label: 'Goods Receipt' },
  { code: 'GI', label: 'Goods Issue' }
];

// Screen design: the fields a movement type's screen can show. Selection fields are asked for
// first to pick what the movement works on; input fields are entered for every posting. A
// selection field with an order_type looks up an order of that type and sets the movement
// type's order type. To offer a new field, add it here — it is seeded into screen_fields on
// start-up and can then be assigned on any movement type. A new field is shown and collected
// as plain text/number until the movement screen is taught what to do with it.
const screenFieldAreas = [
  { code: 'selection', label: 'Selection fields', singular: 'selection field' },
  { code: 'input', label: 'Input fields', singular: 'input field' }
];
const defaultScreenFields = [
  { area: 'selection', code: 'GR', label: 'Goods Receipt', input_type: 'text', order_type: 'GR', sort_order: 10 },
  { area: 'selection', code: 'GI', label: 'Goods Issue', input_type: 'text', order_type: 'GI', sort_order: 20 },
  { area: 'selection', code: 'BATCH', label: 'Batch', input_type: 'text', order_type: '', sort_order: 30 },
  { area: 'input', code: 'PRODUCT', label: 'Product', input_type: 'text', order_type: '', sort_order: 10 },
  { area: 'input', code: 'QUANTITY', label: 'Quantity', input_type: 'number', order_type: '', sort_order: 20 },
  { area: 'input', code: 'BATCH', label: 'Batch', input_type: 'text', order_type: '', sort_order: 30 },
  { area: 'input', code: 'SOURCE_RESOURCE', label: 'Source Space', input_type: 'text', order_type: '', sort_order: 35 },
  { area: 'input', code: 'DEST_RESOURCE', label: 'Destination Space', input_type: 'text', order_type: '', sort_order: 40 }
];

// Functions a movement type can run after its selection and input fields are posted, in
// sequence order. To offer a new function, add it here (seeded into movement_functions on
// start-up) and handle its code in runMovementFunctions.
const defaultMovementFunctions = [
  {
    code: 'CREATE_BATCH',
    label: 'Create Batch',
    description: 'Creates a batch from the input fields entered. Uses the Batch entered, or numbers one automatically.',
    sort_order: 10
  }
];

// Space type ids on the source or destination side of a movement type's items.
const movementSpaceTypeIds = (movementType, side) => [...new Set((movementType.items || []).map((item) => item[`${side}_resource_type_id`]))];

// Active spaces in a warehouse on one side ('source' or 'destination') of a movement type:
// those whose space type is a source/destination on one of its items.
function loadMovementSpaces(movementType, warehouseId, side) {
  const typeIds = movementSpaceTypeIds(movementType, side);
  if (!typeIds.length) return Promise.resolve([]);
  return dbAll(
    `SELECT r.id, r.code, r.name, rt.name AS resource_type_name
     FROM resources r
     LEFT JOIN resource_types rt ON rt.id = r.resource_type_id
     WHERE r.is_active = 1 AND r.warehouse_id = ? AND r.resource_type_id IN (${typeIds.map(() => '?').join(', ')})
     ORDER BY r.code ASC`,
    [warehouseId, ...typeIds]
  );
}

const loadDestinationResources = (movementType, warehouseId) => loadMovementSpaces(movementType, warehouseId, 'destination');

// Stock held in a movement type's source spaces (one row per space + product + batch),
// optionally only for one batch.
function loadSourceStock(movementType, warehouseId, batch = '') {
  const typeIds = movementSpaceTypeIds(movementType, 'source');
  if (!typeIds.length) return Promise.resolve([]);
  return dbAll(
    `SELECT i.id AS inventory_id, i.resource_id, i.product_id, r.code AS space, r.name AS space_name, p.code AS product, p.name AS product_name, i.batch,
            i.quantity, COALESCE(NULLIF(i.uom, ''), p.base_uom, '') AS uom
     FROM inventory i
     JOIN resources r ON r.id = i.resource_id
     JOIN products p ON p.id = i.product_id
     WHERE r.is_active = 1 AND r.warehouse_id = ? AND i.quantity > 0
       AND r.resource_type_id IN (${typeIds.map(() => '?').join(', ')})
       ${batch ? 'AND UPPER(i.batch) = ?' : ''}
     ORDER BY r.code ASC, p.code ASC, i.batch ASC`,
    [warehouseId, ...typeIds, ...(batch ? [batch] : [])]
  );
}

// Where a movement's products come from. A goods receipt brings stock in from outside, so its
// products and batches come from the purchase order. Every other movement (goods issue, or no
// order) takes stock out of its source spaces, so what it offers is limited to the stock held
// there — and, for a goods issue, to what is still open on the delivery.
const takesFromSourceStock = (orderConfig) => !orderConfig || orderConfig.code !== 'GR';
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
      order_type TEXT NOT NULL DEFAULT '',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Movement type items: each row allows moving stock from one source space type to one
  // destination space type, so a movement type can have several sources per destination and
  // several destinations per source. Lower priority numbers are preferred.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS movement_type_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_type_id INTEGER NOT NULL,
      source_resource_type_id INTEGER NOT NULL,
      destination_resource_type_id INTEGER NOT NULL,
      priority INTEGER NOT NULL DEFAULT 1,
      UNIQUE(movement_type_id, source_resource_type_id, destination_resource_type_id)
    )
  `);

  // Catalog of fields a movement screen can use (seeded from defaultScreenFields).
  await dbRun(`
    CREATE TABLE IF NOT EXISTS screen_fields (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      area TEXT NOT NULL,
      code TEXT NOT NULL,
      label TEXT NOT NULL,
      input_type TEXT NOT NULL DEFAULT 'text',
      order_type TEXT NOT NULL DEFAULT '',
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      UNIQUE(area, code)
    )
  `);

  // Catalog of functions a movement type can run after posting (seeded from defaultMovementFunctions).
  await dbRun(`
    CREATE TABLE IF NOT EXISTS movement_functions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      description TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1
    )
  `);

  // Functions assigned to a movement type, run in sequence order after each posting.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS movement_type_functions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_type_id INTEGER NOT NULL,
      function_id INTEGER NOT NULL,
      sequence INTEGER NOT NULL DEFAULT 1,
      UNIQUE(movement_type_id, function_id)
    )
  `);

  // Batches created by the Create Batch movement function. details holds every input field
  // value entered on the posting (as JSON), so fields added later are kept too.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_number TEXT NOT NULL,
      product_id INTEGER NOT NULL,
      quantity REAL NOT NULL DEFAULT 0,
      uom TEXT,
      warehouse_id INTEGER NOT NULL,
      movement_type_id INTEGER,
      order_id INTEGER,
      document_number TEXT,
      source_resource_id INTEGER,
      destination_resource_id INTEGER,
      details TEXT,
      created_by INTEGER,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(product_id, batch_number)
    )
  `);

  // Every posting that changes stock: movements (one row per stock line moved, all sharing the
  // posting's number) and cycle counts (the difference the count made). Shown in Reports → Posting Log.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS posting_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      posting_number INTEGER NOT NULL,
      posting_type TEXT NOT NULL,
      warehouse_id INTEGER NOT NULL,
      movement_type_id INTEGER,
      order_type TEXT,
      order_id INTEGER,
      document_number TEXT,
      product_id INTEGER,
      batch TEXT,
      quantity REAL NOT NULL DEFAULT 0,
      uom TEXT,
      source_resource_id INTEGER,
      destination_resource_id INTEGER,
      reference TEXT,
      posted_by INTEGER,
      posted_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Screen design of a movement type: which catalog fields it shows, in which order.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS movement_type_screen_fields (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      movement_type_id INTEGER NOT NULL,
      screen_field_id INTEGER NOT NULL,
      sequence INTEGER NOT NULL DEFAULT 1,
      is_required INTEGER NOT NULL DEFAULT 1,
      UNIQUE(movement_type_id, screen_field_id)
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

  // Quantity each movement (step) of an order's flow has processed per item, e.g. Picking,
  // Staging, Dispatch for an outbound delivery. order_items.processed_quantity holds what the
  // last step has processed; the order completes when that covers every item.
  await dbRun(`
    CREATE TABLE IF NOT EXISTS order_item_steps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_item_id INTEGER NOT NULL,
      movement_type_id INTEGER NOT NULL,
      quantity REAL NOT NULL DEFAULT 0,
      UNIQUE (order_item_id, movement_type_id)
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
  // Hand-over of a completed outbound delivery to the carrier (see the Orders transactions).
  await ensureColumnExists('orders', 'truck_number', 'TEXT');
  await ensureColumnExists('orders', 'delivered_at', 'TEXT');
  await ensureColumnExists('orders', 'delivered_by', 'INTEGER');
  await ensureColumnExists('resource_categories', 'warehouse_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resource_categories', 'resource_type_id', 'INTEGER');
  await ensureColumnExists('resource_types', 'warehouse_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resources', 'warehouse_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resources', 'resource_category_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('resources', 'resource_type_id', 'INTEGER NOT NULL DEFAULT 1');
  await ensureColumnExists('movement_types', 'order_type', "TEXT NOT NULL DEFAULT ''");

  // Movement types used to hold a single source/destination pair on the header; move it to an item.
  const movementTypeColumns = await dbAll('PRAGMA table_info(movement_types)');
  if (movementTypeColumns.some((column) => column.name === 'source_resource_type_id')) {
    await dbRun(
      `INSERT OR IGNORE INTO movement_type_items (movement_type_id, source_resource_type_id, destination_resource_type_id, priority)
       SELECT id, source_resource_type_id, destination_resource_type_id, 1 FROM movement_types`
    );
    await dbRun('ALTER TABLE movement_types DROP COLUMN source_resource_type_id');
    await dbRun('ALTER TABLE movement_types DROP COLUMN destination_resource_type_id');
  }

  for (const field of defaultScreenFields) {
    await dbRun(
      `INSERT OR IGNORE INTO screen_fields (area, code, label, input_type, order_type, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [field.area, field.code, field.label, field.input_type, field.order_type, field.sort_order]
    );
  }
  for (const movementFunction of defaultMovementFunctions) {
    await dbRun(
      'INSERT OR IGNORE INTO movement_functions (code, label, description, sort_order) VALUES (?, ?, ?, ?)',
      [movementFunction.code, movementFunction.label, movementFunction.description, movementFunction.sort_order]
    );
  }

  // "Resource" was renamed to "Space"; update labels seeded before the rename.
  await dbRun("UPDATE screen_fields SET label = 'Destination Space' WHERE code = 'DEST_RESOURCE' AND label = 'Destination Resource'");

  // Movement types linked to an order before screen design existed get the equivalent design:
  // the order's selection field plus Product and Quantity inputs.
  const undesignedOrderMovementTypes = await dbAll(
    `SELECT id, order_type FROM movement_types mt
     WHERE mt.order_type != ''
       AND NOT EXISTS (SELECT 1 FROM movement_type_screen_fields s WHERE s.movement_type_id = mt.id)`
  );
  for (const movementType of undesignedOrderMovementTypes) {
    await dbRun(
      `INSERT OR IGNORE INTO movement_type_screen_fields (movement_type_id, screen_field_id, sequence, is_required)
       SELECT ?, id, 1, 1 FROM screen_fields WHERE area = 'selection' AND order_type = ?`,
      [movementType.id, movementType.order_type]
    );
    await dbRun(
      `INSERT OR IGNORE INTO movement_type_screen_fields (movement_type_id, screen_field_id, sequence, is_required)
       SELECT ?, id, CASE code WHEN 'PRODUCT' THEN 1 ELSE 2 END, 1
       FROM screen_fields WHERE area = 'input' AND code IN ('PRODUCT', 'QUANTITY')`,
      [movementType.id]
    );
  }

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

// Items of the given movement types with their space type names, best priority first.
function loadMovementTypeItems(movementTypeIds) {
  if (!movementTypeIds.length) return Promise.resolve([]);
  return dbAll(
    `SELECT i.*, src.code AS source_resource_type_code, src.name AS source_resource_type_name,
            dst.code AS destination_resource_type_code, dst.name AS destination_resource_type_name
     FROM movement_type_items i
     LEFT JOIN resource_types src ON src.id = i.source_resource_type_id
     LEFT JOIN resource_types dst ON dst.id = i.destination_resource_type_id
     WHERE i.movement_type_id IN (${movementTypeIds.map(() => '?').join(', ')})
     ORDER BY i.priority ASC, src.code ASC, dst.code ASC`,
    movementTypeIds
  );
}

// Distinct source and destination names across a movement type's items, for one-line summaries.
function summarizeMovementItems(items) {
  const distinct = (key) => [...new Set(items.map((item) => item[`${key}_resource_type_name`] || item[`${key}_resource_type_code`] || '—'))].join(', ');
  return { source_summary: distinct('source') || '—', destination_summary: distinct('destination') || '—' };
}

// Active movement types available in a warehouse: those with an item whose source or
// destination space type belongs to it.
async function loadWarehouseMovementTypes(warehouseId) {
  const movementTypes = await dbAll(
    `SELECT mt.*
     FROM movement_types mt
     WHERE mt.is_active = 1 AND EXISTS (
       SELECT 1 FROM movement_type_items i
       JOIN resource_types rt ON rt.id IN (i.source_resource_type_id, i.destination_resource_type_id)
       WHERE i.movement_type_id = mt.id AND rt.warehouse_id = ?
     )
     ORDER BY mt.code ASC`,
    [warehouseId]
  );
  const items = await loadMovementTypeItems(movementTypes.map((movementType) => movementType.id));
  return movementTypes.map((movementType) => {
    const ownItems = items.filter((item) => item.movement_type_id === movementType.id);
    return { ...movementType, items: ownItems, ...summarizeMovementItems(ownItems) };
  });
}

// Screen fields assigned to one movement type, split into { selection, input } in sequence
// order. `param` is the form/query name the movement screen uses for the field.
async function loadMovementScreenDesign(movementTypeId) {
  const fields = await dbAll(
    `SELECT m.id, m.movement_type_id, m.screen_field_id, m.sequence, m.is_required,
            f.area, f.code, f.label, f.input_type, f.order_type
     FROM movement_type_screen_fields m
     JOIN screen_fields f ON f.id = m.screen_field_id
     WHERE m.movement_type_id = ?
     ORDER BY m.sequence ASC, f.sort_order ASC, f.label ASC`,
    [movementTypeId]
  );
  const withParam = fields.map((field) => ({
    ...field,
    param: field.area === 'selection' && field.order_type ? 'document' : field.code.toLowerCase()
  }));
  return {
    selection: withParam.filter((field) => field.area === 'selection'),
    input: withParam.filter((field) => field.area === 'input')
  };
}

// Functions assigned to a movement type, in the order they run.
function loadMovementTypeFunctions(movementTypeId) {
  return dbAll(
    `SELECT m.id, m.function_id, m.sequence, f.code, f.label, f.description
     FROM movement_type_functions m
     JOIN movement_functions f ON f.id = m.function_id
     WHERE m.movement_type_id = ? AND f.is_active = 1
     ORDER BY m.sequence ASC, f.sort_order ASC`,
    [movementTypeId]
  );
}

// Checks a movement's functions can run, before anything is posted. Returns an error message or ''.
async function checkMovementFunctions(functions, posting) {
  for (const movementFunction of functions) {
    if (movementFunction.code === 'CREATE_BATCH' && posting.batch) {
      const existing = await dbGet(
        'SELECT id FROM batches WHERE product_id = ? AND UPPER(batch_number) = ?',
        [posting.productId, posting.batch]
      );
      if (existing) return `Batch ${posting.batch} already exists for product ${posting.productCode}.`;
    }
  }
  return '';
}

const postingNumberLabel = (number) => `P${String(number).padStart(8, '0')}`;

// Writes the lines of one posting to the posting log under a new posting number; returns its label.
async function logPostings(lines) {
  if (!lines.length) return '';
  const { next } = await dbGet('SELECT COALESCE(MAX(posting_number), 0) + 1 AS next FROM posting_log');
  for (const line of lines) {
    await dbRun(
      `INSERT INTO posting_log (posting_number, posting_type, warehouse_id, movement_type_id, order_type, order_id, document_number,
                                product_id, batch, quantity, uom, source_resource_id, destination_resource_id, reference, posted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [next, line.postingType, line.warehouseId, line.movementTypeId || null, line.orderType || '', line.orderId || null,
        line.documentNumber || '', line.productId || null, line.batch || '', line.quantity, line.uom || '',
        line.sourceId || null, line.destinationId || null, line.reference || '', line.userId || null]
    );
  }
  return postingNumberLabel(next);
}

// Runs a movement's functions after its posting succeeded. Returns short result messages.
async function runMovementFunctions(functions, posting) {
  const results = [];
  for (const movementFunction of functions) {
    if (movementFunction.code === 'CREATE_BATCH') {
      const created = await dbRun(
        `INSERT INTO batches (batch_number, product_id, quantity, uom, warehouse_id, movement_type_id, order_id,
                              document_number, source_resource_id, destination_resource_id, details, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [posting.batch || '', posting.productId, posting.quantity, posting.uom, posting.warehouseId, posting.movementTypeId,
          posting.orderId, posting.documentNumber, posting.sourceId, posting.destinationId,
          JSON.stringify(posting.inputs), posting.userId]
      );
      // Without a Batch entered, the batch is numbered from its id: B00000001, B00000002, …
      let batchNumber = posting.batch;
      if (!batchNumber) {
        batchNumber = `B${String(created.id).padStart(8, '0')}`;
        await dbRun('UPDATE batches SET batch_number = ? WHERE id = ?', [batchNumber, created.id]);
      }
      // Stock posted by this movement is kept under the batch just created.
      posting.batch = batchNumber;
      results.push(`Batch ${batchNumber} created.`);
    }
  }
  return results;
}

// The order type of a movement type follows its order-linked selection field (Goods Receipt / Goods Issue).
function syncMovementOrderType(movementTypeId) {
  return dbRun(
    `UPDATE movement_types SET order_type = COALESCE((
       SELECT f.order_type FROM movement_type_screen_fields m
       JOIN screen_fields f ON f.id = m.screen_field_id
       WHERE m.movement_type_id = ? AND f.area = 'selection' AND f.order_type != ''
       ORDER BY m.sequence ASC LIMIT 1
     ), '') WHERE id = ?`,
    [movementTypeId, movementTypeId]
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

// Storage spaces that can hold stock (their category allows the 'inventory' action),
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

// Stock inquiries in the current transaction warehouse: where a product is (by space),
// and what a space holds (by product). Read-only, open to everyone with warehouse access.
const stockSearches = {
  product: { title: 'Search by Product', field: 'Product', param: 'product' },
  space: { title: 'Search by Space', field: 'Space', param: 'space' }
};

app.get('/transactions/stock/:by', ensureAuthenticated, async (req, res) => {
  const search = stockSearches[req.params.by];
  if (!search) {
    return res.redirect('/transactions');
  }

  try {
    const { warehouses, warehouse } = await resolveTransactionWarehouse(req);
    if (!warehouse) {
      return renderWarehousePicker(req, res, warehouses);
    }

    const code = String(req.query[search.param] || '').trim().toUpperCase();
    const isProductSearch = req.params.by === 'product';

    const options = isProductSearch
      ? await dbAll(`SELECT code AS value, name AS detail FROM products WHERE is_active = 1 ORDER BY code ASC`)
      : (await dbAll(
          `SELECT r.code, r.name, rt.name AS resource_type_name
           FROM resources r
           LEFT JOIN resource_types rt ON rt.id = r.resource_type_id
           WHERE r.is_active = 1 AND r.warehouse_id = ?
           ORDER BY r.code ASC`,
          [warehouse.id]
        )).map((space) => ({ value: space.code, detail: (space.name !== space.code ? space.name + ' · ' : '') + (space.resource_type_name || '') }));

    let found = null;
    let rows = [];
    let errorMessage = '';
    if (code) {
      if (isProductSearch) {
        found = await dbGet(`SELECT id, code, name, base_uom FROM products WHERE UPPER(code) = ?`, [code]);
        if (found) {
          rows = await dbAll(
            `SELECT r.code AS space_code, r.name AS space_name, rt.name AS space_type_name,
                    i.batch, i.quantity, COALESCE(NULLIF(i.uom, ''), p.base_uom, '') AS uom
             FROM inventory i
             JOIN resources r ON r.id = i.resource_id
             JOIN products p ON p.id = i.product_id
             LEFT JOIN resource_types rt ON rt.id = r.resource_type_id
             WHERE i.product_id = ? AND r.warehouse_id = ? AND i.quantity > 0
             ORDER BY r.code ASC, i.batch ASC`,
            [found.id, warehouse.id]
          );
        } else {
          errorMessage = `Product ${code} was not found.`;
        }
      } else {
        const spaces = await dbAll(
          `SELECT r.id, r.code, r.name, rt.name AS resource_type_name
           FROM resources r
           LEFT JOIN resource_types rt ON rt.id = r.resource_type_id
           WHERE r.warehouse_id = ? AND UPPER(r.code) = ?`,
          [warehouse.id, code]
        );
        if (spaces.length) {
          found = { code: spaces[0].code, name: spaces[0].name, types: [...new Set(spaces.map((space) => space.resource_type_name).filter(Boolean))].join(', ') };
          rows = await dbAll(
            `SELECT p.code AS product_code, p.name AS product_name,
                    i.batch, i.quantity, COALESCE(NULLIF(i.uom, ''), p.base_uom, '') AS uom
             FROM inventory i
             JOIN products p ON p.id = i.product_id
             WHERE i.resource_id IN (${spaces.map(() => '?').join(', ')}) AND i.quantity > 0
             ORDER BY p.code ASC, i.batch ASC`,
            spaces.map((space) => space.id)
          );
        } else {
          errorMessage = `Space ${code} was not found in warehouse ${warehouse.code}.`;
        }
      }
    }

    // Totals per unit of measure (a space can hold products in different units).
    const totals = Object.entries(rows.reduce((sum, row) => {
      sum[row.uom] = (sum[row.uom] || 0) + row.quantity;
      return sum;
    }, {})).map(([uom, quantity]) => ({ uom, quantity: roundQuantity(quantity) }));

    return res.render('transaction_stock_search', {
      pageTitle: search.title,
      user: req.session.user,
      warehouse,
      by: req.params.by,
      search,
      code,
      options,
      found,
      rows,
      totals,
      successMessage: '',
      errorMessage
    });
  } catch (error) {
    console.error('Stock search error:', error.message);
    return res.redirect('/transactions?error=' + encodeURIComponent('Unable to search stock.'));
  }
});

// Orders group on Transactions: look up an outbound delivery in the current warehouse; once it is
// Completed (fully dispatched) it can be handed to a truck and marked Delivered, and its Bill of
// Lading printed.
// Goods receipts are shown the same way (purchase order details) without the delivery steps.
const goodsIssueOrderPath = '/transactions/orders/goods-issue';
const transactionOrderKinds = {
  'goods-issue': { code: 'GI', title: 'Goods Issue' },
  'goods-receipt': { code: 'GR', title: 'Goods Receipt' }
};

const loadGoodsIssueOrder = (where, params) => loadTransactionOrder('GI', where, params);

async function loadTransactionOrder(orderType, where, params) {
  const order = await dbGet(
    `SELECT o.*, p.code AS partner_code, p.name AS partner_name, p.address AS partner_address, p.city AS partner_city,
            p.postal_code AS partner_postal_code, p.country AS partner_country, p.phone AS partner_phone,
            p.tax_number AS partner_tax_number, w.code AS warehouse_code, w.name AS warehouse_name,
            w.address AS warehouse_address, u.full_name AS delivered_by_name
     FROM orders o
     LEFT JOIN partners p ON p.id = o.partner_id
     LEFT JOIN warehouses w ON w.id = o.warehouse_id
     LEFT JOIN users u ON u.id = o.delivered_by
     WHERE o.order_type = ? AND ${where}`,
    [orderType, ...params]
  );
  if (!order) return null;
  order.items = await dbAll(
    `SELECT i.*, pr.code AS product_code, pr.name AS product_name
     FROM order_items i LEFT JOIN products pr ON pr.id = i.product_id
     WHERE i.order_id = ? ORDER BY i.item_number ASC`,
    [order.id]
  );
  return order;
}

app.get('/transactions/orders/:kind', ensureAuthenticated, async (req, res) => {
  const kind = transactionOrderKinds[req.params.kind];
  if (!kind) {
    return res.redirect('/transactions');
  }
  const orderConfig = orderTypes.find((type) => type.code === kind.code);
  try {
    const { warehouses, warehouse } = await resolveTransactionWarehouse(req);
    if (!warehouse) {
      return renderWarehousePicker(req, res, warehouses);
    }

    const documentNumber = String(req.query.document || '').trim().toUpperCase();
    // Goods issues waiting for a truck (Completed) come first; goods receipts still to receive first.
    const firstStatuses = kind.code === 'GI' ? ['Completed'] : ['Open', 'In Progress'];
    const options = (await dbAll(
      `SELECT o.document_number, o.status, o.planned_date, p.name AS partner_name
       FROM orders o LEFT JOIN partners p ON p.id = o.partner_id
       WHERE o.order_type = ? AND o.warehouse_id = ? AND o.status != 'Cancelled'
       ORDER BY CASE WHEN o.status IN (${firstStatuses.map(() => '?').join(', ')}) THEN 0 ELSE 1 END, o.planned_date ASC, o.document_number ASC`,
      [kind.code, warehouse.id, ...firstStatuses]
    )).map((order) => ({ value: order.document_number, detail: [order.partner_name, order.planned_date, order.status].filter(Boolean).join(' · ') }));

    let order = null;
    let errorMessage = req.query.error || '';
    if (documentNumber) {
      order = await loadTransactionOrder(kind.code, 'o.document_number = ? AND o.warehouse_id = ?', [documentNumber, warehouse.id]);
      if (!order) errorMessage = `${orderConfig.documentLabel} ${documentNumber} was not found in warehouse ${warehouse.code}.`;
    }

    return res.render('transaction_order', {
      pageTitle: kind.title,
      user: req.session.user,
      warehouse,
      documentNumber,
      options,
      order,
      kind,
      orderConfig,
      basePath: `/transactions/orders/${req.params.kind}`,
      successMessage: req.query.success || '',
      errorMessage
    });
  } catch (error) {
    console.error('Transaction order error:', error.message);
    return res.redirect('/transactions?error=' + encodeURIComponent('Unable to load the order.'));
  }
});

app.post(`${goodsIssueOrderPath}/:id/deliver`, ensureAuthenticated, async (req, res) => {
  const back = (kind, message, document = '') => res.redirect(`${goodsIssueOrderPath}?${document ? `document=${encodeURIComponent(document)}&` : ''}${kind}=${encodeURIComponent(message)}`);
  if (!userHasAnyRole(req.session.user.roles, movementRoles)) {
    return back('error', 'You do not have permission to deliver outbound deliveries.');
  }
  try {
    const { warehouse } = await resolveTransactionWarehouse(req);
    const order = warehouse ? await loadGoodsIssueOrder('o.id = ? AND o.warehouse_id = ?', [Number(req.params.id), warehouse.id]) : null;
    if (!order) {
      return back('error', 'That outbound delivery was not found in this warehouse.');
    }
    const truckNumber = String(req.body.truck_number || '').trim().toUpperCase();
    if (order.status !== 'Completed') {
      return back('error', `Outbound delivery ${order.document_number} is ${order.status.toLowerCase()}; only completed deliveries can be delivered.`, order.document_number);
    }
    if (!truckNumber) {
      return back('error', 'Enter the truck number.', order.document_number);
    }
    await dbRun(
      `UPDATE orders SET status = 'Delivered', truck_number = ?, delivered_at = datetime('now', 'localtime'), delivered_by = ? WHERE id = ?`,
      [truckNumber, req.session.user.id, order.id]
    );
    return back('success', `Outbound delivery ${order.document_number} delivered on truck ${truckNumber}.`, order.document_number);
  } catch (error) {
    console.error('Deliver goods issue error:', error.message);
    return back('error', 'Unable to deliver the outbound delivery.');
  }
});

app.get(`${goodsIssueOrderPath}/:id/bill-of-lading`, ensureAuthenticated, async (req, res) => {
  try {
    const { warehouse } = await resolveTransactionWarehouse(req);
    const order = warehouse ? await loadGoodsIssueOrder('o.id = ? AND o.warehouse_id = ?', [Number(req.params.id), warehouse.id]) : null;
    if (!order) {
      return res.redirect(`${goodsIssueOrderPath}?error=${encodeURIComponent('That outbound delivery was not found in this warehouse.')}`);
    }
    if (!['Completed', 'Delivered'].includes(order.status)) {
      return res.redirect(`${goodsIssueOrderPath}?document=${encodeURIComponent(order.document_number)}&error=${encodeURIComponent('The Bill of Lading can be printed once the delivery is completed.')}`);
    }
    const totals = Object.entries(order.items.reduce((sum, item) => {
      const uom = item.uom || '';
      sum[uom] = (sum[uom] || 0) + item.processed_quantity;
      return sum;
    }, {})).map(([uom, quantity]) => ({ uom, quantity: roundQuantity(quantity) }));
    return res.render('bill_of_lading', {
      pageTitle: `Bill of Lading ${order.document_number}`,
      order,
      totals,
      printedAt: new Date().toLocaleString('en-GB'),
      printedBy: req.session.user.full_name
    });
  } catch (error) {
    console.error('Bill of lading error:', error.message);
    return res.status(500).send('Unable to print the Bill of Lading.');
  }
});

// Statuses of orders that can still be worked on in a movement.
const workableOrderStatuses = ['Open', 'In Progress'];

// Looks up an order the movement can be worked against in this warehouse, with its items.
// Returns { order, items } or { error } when the order is unknown, elsewhere, or closed.
async function findWorkableOrder(orderConfig, warehouse, documentNumber, movementType = null) {
  const found = await dbGet(
    `SELECT o.*, p.code AS partner_code, p.name AS partner_name, w.code AS warehouse_code
     FROM orders o
     LEFT JOIN partners p ON p.id = o.partner_id
     LEFT JOIN warehouses w ON w.id = o.warehouse_id
     WHERE o.order_type = ? AND o.document_number = ?`,
    [orderConfig.code, documentNumber]
  );

  if (!found) {
    return { error: `${orderConfig.documentLabel} ${documentNumber} was not found.` };
  }
  if (found.warehouse_id !== warehouse.id) {
    return { error: `${orderConfig.documentLabel} ${documentNumber} belongs to warehouse ${found.warehouse_code}, not ${warehouse.code}.` };
  }
  if (!workableOrderStatuses.includes(found.status)) {
    return { error: `${orderConfig.documentLabel} ${documentNumber} is ${found.status.toLowerCase()} and cannot be used.` };
  }

  const items = await dbAll(
    `SELECT i.*, pr.code AS product_code, pr.name AS product_name
     FROM order_items i
     LEFT JOIN products pr ON pr.id = i.product_id
     WHERE i.order_id = ?
     ORDER BY i.item_number ASC`,
    [found.id]
  );
  if (!movementType) return { order: found, items };
  const flow = await applyOrderFlowStep(orderConfig, warehouse, movementType, items);
  return { order: found, items, flow };
}

// The movements of an order type in a warehouse form its flow, in movement type code order
// (e.g. 005 Picking → 006 Staging → 007 Dispatch). Each step can process only what the step
// before it has processed, and only the last step completes the order.
async function loadOrderFlow(orderConfig, warehouseId) {
  return (await loadWarehouseMovementTypes(warehouseId)).filter((movementType) => movementType.order_type === orderConfig.code);
}

// Sets each item's processed_quantity to what this movement (step) has processed and
// step_limit to what it may process, keeping the order's own figure as order_processed.
async function applyOrderFlowStep(orderConfig, warehouse, movementType, items) {
  const flow = await loadOrderFlow(orderConfig, warehouse.id);
  const index = flow.findIndex((step) => step.id === movementType.id);
  const previous = index > 0 ? flow[index - 1] : null;
  const isLast = index === -1 || index === flow.length - 1;
  const rows = items.length
    ? await dbAll(
      `SELECT order_item_id, movement_type_id, quantity FROM order_item_steps
       WHERE order_item_id IN (${items.map(() => '?').join(', ')})`,
      items.map((item) => item.id)
    )
    : [];
  // A step has processed at least what the order shows as done (the last step's quantity).
  const doneBy = (item, step) => {
    const row = rows.find((candidate) => candidate.order_item_id === item.id && candidate.movement_type_id === step.id);
    return roundQuantity(Math.max(row ? row.quantity : 0, item.processed_quantity));
  };
  items.forEach((item) => {
    item.order_processed = item.processed_quantity;
    item.step_limit = previous ? Math.min(doneBy(item, previous), item.quantity) : item.quantity;
    item.processed_quantity = isLast ? item.processed_quantity : doneBy(item, movementType);
  });
  return { isLast, previous, next: index >= 0 && !isLast ? flow[index + 1] : null };
}

// An order item fits a batch when no batch is given, the item has no batch, or they are equal.
const batchMatches = (item, batch) => !batch || !item.batch || String(item.batch).toUpperCase() === batch;

const roundQuantity = (value) => Number(value.toFixed(3));
// Open for the current step: what it may process (see applyOrderFlowStep) less what it has.
const openQuantityOf = (item) => roundQuantity(Math.max((item.step_limit ?? item.quantity) - item.processed_quantity, 0));

// Movement screen. A movement type linked to an order type first asks for the order
// (purchase order for goods receipts, outbound delivery for goods issues) via
// ?document=, then lets the user post product quantities against its open items.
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

    const screen = await loadMovementScreenDesign(movementType.id);
    const orderField = screen.selection.find((field) => field.order_type);
    const orderConfig = orderField ? orderTypes.find((type) => type.code === orderField.order_type) || null : null;
    let openOrders = [];
    let order = null;
    let items = [];
    let flow = null;
    let orderError = '';
    const documentNumber = String(req.query.document || '').trim().toUpperCase();

    // Values entered for the other selection fields (e.g. Batch), keyed by field code.
    const selectionValues = {};
    screen.selection.filter((field) => !field.order_type).forEach((field) => {
      selectionValues[field.code] = String(req.query[field.param] || '').trim().toUpperCase();
    });
    const missingSelections = screen.selection.filter((field) => !field.order_type && field.is_required && !selectionValues[field.code]);

    if (orderConfig) {
      openOrders = await dbAll(
        `SELECT o.id, o.document_number, o.planned_date, o.status, p.name AS partner_name
         FROM orders o
         LEFT JOIN partners p ON p.id = o.partner_id
         WHERE o.order_type = ? AND o.warehouse_id = ? AND o.status IN (${workableOrderStatuses.map(() => '?').join(', ')})
         ORDER BY o.planned_date ASC, o.document_number ASC`,
        [orderConfig.code, warehouse.id, ...workableOrderStatuses]
      );

      if (documentNumber && missingSelections.length) {
        orderError = `Enter ${missingSelections.map((field) => field.label).join(', ')} as well.`;
      } else if (documentNumber) {
        const lookup = await findWorkableOrder(orderConfig, warehouse, documentNumber, movementType);
        orderError = lookup.error || '';
        order = lookup.order || null;
        items = lookup.items || [];
        flow = lookup.flow || null;
      }
    }

    // Products that still have an open quantity on the order (for a selected batch: items of
    // that batch or without a batch), for the posting form.
    const selectedBatch = selectionValues.BATCH || '';
    const openProducts = [];
    items.forEach((item) => {
      const open = openQuantityOf(item);
      if (!open || !item.product_code || !batchMatches(item, selectedBatch)) return;
      const existing = openProducts.find((product) => product.code === item.product_code);
      if (existing) {
        existing.open = roundQuantity(existing.open + open);
      } else {
        openProducts.push({ code: item.product_code, name: item.product_name || '', uom: item.uom || '', open });
      }
    });

    // The screen has two steps, both from the movement type's screen design: the selection
    // fields first, then the input fields. With an order selection field the selection is done
    // once a workable order is found; otherwise once the selection form is submitted
    // (?selected=1) with every required selection field filled. No selection fields → straight to inputs.
    let selectionStep;
    if (orderConfig) {
      selectionStep = !order;
    } else if (!screen.selection.length) {
      selectionStep = false;
    } else if (req.query.selected === '1' && missingSelections.length) {
      selectionStep = true;
      orderError = `Enter ${missingSelections.map((field) => field.label).join(', ')}.`;
    } else {
      selectionStep = req.query.selected !== '1';
    }

    // Values the input fields offer, from the movement type's source space type and the selection
    // (see takesFromSourceStock). The page narrows them further as the operator fills fields in.
    const fromStock = takesFromSourceStock(orderConfig);
    const allSourceSpaces = await loadMovementSpaces(movementType, warehouse.id, 'source');
    let sourceStock = fromStock ? await loadSourceStock(movementType, warehouse.id, selectedBatch) : [];
    let productOptions;
    if (!fromStock) {
      productOptions = openProducts;
    } else if (orderConfig) {
      const openCodes = new Set(openProducts.map((product) => product.code));
      sourceStock = sourceStock.filter((row) => openCodes.has(row.product));
      productOptions = openProducts.filter((product) => sourceStock.some((row) => row.product === product.code));
    } else {
      productOptions = [];
      sourceStock.forEach((row) => {
        if (!productOptions.some((product) => product.code === row.product)) {
          productOptions.push({ code: row.product, name: row.product_name || '', uom: row.uom || '', open: null });
        }
      });
    }
    const sourceSpaces = fromStock
      ? allSourceSpaces.filter((space) => sourceStock.some((row) => row.space === space.code))
      : allSourceSpaces;
    const batchOptions = [...new Set((fromStock
      ? sourceStock.map((row) => row.batch)
      : items.filter((item) => openQuantityOf(item) > 0).map((item) => item.batch)
    ).filter(Boolean).map((batch) => String(batch).toUpperCase()))].sort();
    // Outbound delivery: for each item, the source space of this movement holding the most of its
    // product (of the item's batch, when it has one), so the operator knows where to take it from.
    const itemSpaces = {};
    if (order && orderConfig.code === 'GI') {
      const stock = await loadSourceStock(movementType, warehouse.id);
      items.forEach((item) => {
        const best = stock
          .filter((row) => row.product === item.product_code && (!item.batch || String(row.batch).toUpperCase() === String(item.batch).toUpperCase()))
          .reduce((top, row) => (!top || row.quantity > top.quantity ? row : top), null);
        if (best) itemSpaces[item.id] = { code: best.space, quantity: best.quantity, uom: best.uom };
      });
    }

    // Order lines (product, batch, open) so a goods receipt can narrow Batch by Product.
    const orderLines = items
      .filter((item) => item.product_code && openQuantityOf(item) > 0)
      .map((item) => ({ product: item.product_code, batch: String(item.batch || '').toUpperCase(), open: openQuantityOf(item), uom: item.uom || '' }));

    return res.render('transaction_movement', {
      selectionStep,
      productOptions,
      sourceSpaces,
      batchOptions,
      movementOptions: { fromStock, hasOrder: Boolean(order), stock: sourceStock, orderLines },
      movementFunctions: await loadMovementTypeFunctions(movementType.id),
      hasScreenDesign: Boolean(screen.selection.length || screen.input.length),
      pageTitle: `${movementType.code} ${movementType.name}`,
      user: req.session.user,
      warehouse,
      movementType: withOrderTypeLabel(movementType),
      orderConfig,
      screen,
      selectionValues,
      destinationResources: screen.input.some((field) => field.code === 'DEST_RESOURCE')
        ? await loadDestinationResources(movementType, warehouse.id)
        : [],
      // Posting against an order needs both a Product and a Quantity input field.
      postable: ['PRODUCT', 'QUANTITY'].every((code) => screen.input.some((field) => field.code === code)),
      openOrders,
      documentNumber,
      order,
      items,
      flow,
      openQuantityOf,
      openProducts,
      itemSpaces,
      orderError,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load movement error:', error.message);
    return res.status(500).send('Unable to load the movement.');
  }
});

// Posts a movement. With an order (goods receipt / goods issue) the quantity is spread over the
// product's open items in item order and may not exceed what is still open; without one the
// product is simply moved. Stock is taken from the source and put into the destination space,
// and the posting is written to the posting log.
app.post('/transactions/movements/:id/post', ensureAuthenticated, async (req, res) => {
  const movementPath = `/transactions/movements/${Number(req.params.id)}`;
  const documentNumber = String(req.body.document || '').trim().toUpperCase();
  // Values of the non-order selection fields, carried back so the selection stays in place.
  let selectionQuery = '';
  // Order movements go back to their order; others back to their input step with the selection kept.
  let withOrder = true;
  const backTo = (kind, message, keepDocument = true) => {
    let query = '';
    if (withOrder && keepDocument && documentNumber) query = `document=${encodeURIComponent(documentNumber)}&${selectionQuery}`;
    if (!withOrder && keepDocument) query = `selected=1&${selectionQuery}`;
    return res.redirect(`${movementPath}?${query}${kind}=${encodeURIComponent(message)}`);
  };

  if (!userHasAnyRole(req.session.user.roles, movementRoles)) {
    return res.redirect('/transactions?error=' + encodeURIComponent('You do not have permission to perform stock movements.'));
  }

  try {
    const { warehouse } = await resolveTransactionWarehouse(req);
    if (!warehouse) {
      return res.redirect('/transactions?error=' + encodeURIComponent('Select a warehouse first.'));
    }

    const movementType = (await loadWarehouseMovementTypes(warehouse.id)).find((candidate) => candidate.id === Number(req.params.id));
    if (!movementType) {
      return res.redirect('/transactions?error=' + encodeURIComponent('That movement type is not available in this warehouse.'));
    }

    const screen = await loadMovementScreenDesign(movementType.id);
    const orderField = screen.selection.find((field) => field.order_type);
    const orderConfig = orderField ? orderTypes.find((type) => type.code === orderField.order_type) : null;
    // Movements without a Goods Receipt / Goods Issue selection field post without an order.
    withOrder = Boolean(orderConfig);
    if (orderConfig && !documentNumber) {
      return backTo('error', `Enter the ${orderConfig.documentLabel.toLowerCase()} number first.`, false);
    }
    if (!screen.input.some((field) => field.code === 'PRODUCT') || !screen.input.some((field) => field.code === 'QUANTITY')) {
      return backTo('error', 'Add Product and Quantity input fields to this movement type\'s screen design to post it.', false);
    }

    const valueOf = (field) => String(req.body[field.param] || '').trim().toUpperCase();
    const otherSelections = screen.selection.filter((field) => !field.order_type);
    selectionQuery = otherSelections
      .filter((field) => valueOf(field))
      .map((field) => `${field.param}=${encodeURIComponent(valueOf(field))}&`)
      .join('');
    const missing = [...otherSelections, ...screen.input].find((field) => field.is_required && !valueOf(field));
    if (missing && !['PRODUCT', 'QUANTITY'].includes(missing.code)) {
      return backTo('error', `Enter ${missing.label}.`);
    }

    let order = null;
    let items = [];
    let flow = null;
    if (orderConfig) {
      const lookup = await findWorkableOrder(orderConfig, warehouse, documentNumber, movementType);
      if (lookup.error) {
        return backTo('error', lookup.error, false);
      }
      ({ order, items, flow } = lookup);
    }

    const productInput = String(req.body.product || '').trim().toUpperCase();
    const quantity = Number(req.body.quantity);
    if (!productInput) {
      return backTo('error', 'Scan or select a product.');
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      return backTo('error', 'Quantity must be greater than zero.');
    }

    // Batch comes from the Batch input field, else from the Batch selection field.
    const batchFields = [...screen.input, ...otherSelections].filter((field) => field.code === 'BATCH');
    const batch = batchFields.map(valueOf).find(Boolean) || '';

    // Destination space, when the screen design asks for one: must be a destination of this movement type here.
    const destinationField = screen.input.find((field) => field.code === 'DEST_RESOURCE');
    const destinationInput = destinationField ? valueOf(destinationField) : '';
    let destination = null;
    if (destinationInput) {
      const allowed = await loadDestinationResources(movementType, warehouse.id);
      destination = allowed.find((resource) => String(resource.code).toUpperCase() === destinationInput);
      if (!destination) {
        return backTo('error', `${destinationInput} is not a destination space for this movement in warehouse ${warehouse.code}.`);
      }
    } else {
      // Without a Destination Space entered, stock goes to the movement's only destination space here (if it has just one).
      const candidates = await loadDestinationResources(movementType, warehouse.id);
      if (candidates.length === 1) {
        [destination] = candidates;
      }
    }

    // Source space, when the screen design asks for one: must be a space of this movement type's source space types here.
    const sourceField = screen.input.find((field) => field.code === 'SOURCE_RESOURCE');
    const sourceInput = sourceField ? valueOf(sourceField) : '';
    let source = null;
    if (sourceInput) {
      const allowed = await loadMovementSpaces(movementType, warehouse.id, 'source');
      source = allowed.find((space) => String(space.code).toUpperCase() === sourceInput);
      if (!source) {
        return backTo('error', `${sourceInput} is not a source space for this movement in warehouse ${warehouse.code}.`);
      }
    }

    if (source && destination && source.id === destination.id) {
      return backTo('error', 'The source and destination space cannot be the same.');
    }

    // With an order the product must be open on it; without one it just has to exist.
    let productItems = [];
    let productId;
    let uom;
    if (order) {
      productItems = items.filter((item) => String(item.product_code || '').toUpperCase() === productInput && batchMatches(item, batch));
      if (!productItems.length) {
        const withBatch = batch ? ` with batch ${batch}` : '';
        return backTo('error', `Product ${productInput}${withBatch} is not on ${orderConfig.documentLabel.toLowerCase()} ${order.document_number}.`);
      }

      productId = productItems[0].product_id;
      uom = productItems[0].uom || '';
      const totalOpen = roundQuantity(productItems.reduce((sum, item) => sum + openQuantityOf(item), 0));
      if (!totalOpen) {
        const waiting = flow && flow.previous && productItems.some((item) => item.processed_quantity < item.quantity);
        return backTo('error', waiting
          ? `Product ${productInput} has nothing ready for ${movementType.name} yet. Post ${flow.previous.name} first.`
          : `Product ${productInput} has no open quantity on this ${orderConfig.documentLabel.toLowerCase()}.`);
      }
      if (roundQuantity(quantity) > totalOpen) {
        return backTo('error', `Quantity cannot be more than the open quantity of ${totalOpen} ${uom}`.trim() + '.');
      }
    } else {
      const product = await dbGet('SELECT id, base_uom FROM products WHERE UPPER(code) = ?', [productInput]);
      if (!product) {
        return backTo('error', `Product ${productInput} was not found.`);
      }
      productId = product.id;
      uom = product.base_uom || '';
    }

    // A receipt brings stock in, so it needs a space to put it in.
    const fromStock = takesFromSourceStock(orderConfig);
    if (!fromStock && !destination) {
      return backTo('error', 'Enter the Destination Space to receive the stock into.');
    }
    // A movement with destination spaces here must say which one, so stock is never lost on the way.
    // (A movement whose destination type has no spaces here, e.g. out through the gate, only takes stock out.)
    if (!destination && (await loadDestinationResources(movementType, warehouse.id)).length) {
      return backTo('error', destinationField
        ? 'Enter the Destination Space.'
        : 'This movement has more than one destination space. Add a Destination Space input field to its screen design.');
    }

    // Stock-based movements (see takesFromSourceStock) can only move what the source spaces hold.
    let sourceRows = [];
    if (fromStock) {
      const where = source ? source.code : 'the source spaces';
      const withBatch = batch ? ` batch ${batch}` : '';
      sourceRows = (await loadSourceStock(movementType, warehouse.id, batch))
        .filter((row) => String(row.product).toUpperCase() === productInput && (!source || row.space === source.code));
      const available = roundQuantity(sourceRows.reduce((sum, row) => sum + row.quantity, 0));
      if (!available) {
        return backTo('error', `There is no stock of ${productInput}${withBatch} in ${where}.`);
      }
      if (roundQuantity(quantity) > available) {
        return backTo('error', `Only ${available} ${uom} of ${productInput}${withBatch} is in ${where}.`.replace(/\s+/g, ' '));
      }
    }

    // Functions of the movement type (e.g. Create Batch) run after the posting; check first that
    // they can, so a posting is never made when its functions would fail.
    const functions = await loadMovementTypeFunctions(movementType.id);
    const functionPosting = {
      batch,
      productId,
      productCode: productInput,
      quantity: roundQuantity(quantity),
      uom,
      warehouseId: warehouse.id,
      movementTypeId: movementType.id,
      orderId: order ? order.id : null,
      documentNumber: order ? order.document_number : '',
      sourceId: source ? source.id : null,
      destinationId: destination ? destination.id : null,
      userId: req.session.user.id,
      // Every input field as entered, so the batch keeps fields added to screen designs later.
      inputs: screen.input.map((field) => ({ code: field.code, label: field.label, value: String(req.body[field.param] || '').trim() }))
    };
    const functionError = await checkMovementFunctions(functions, functionPosting);
    if (functionError) {
      return backTo('error', functionError);
    }

    let nextStatus = '';
    if (order) {
      let remaining = roundQuantity(quantity);
      for (const item of productItems) {
        if (!remaining) break;
        const take = Math.min(remaining, openQuantityOf(item));
        if (!take) continue;
        const done = roundQuantity(item.processed_quantity + take);
        await dbRun(
          `INSERT INTO order_item_steps (order_item_id, movement_type_id, quantity) VALUES (?, ?, ?)
           ON CONFLICT (order_item_id, movement_type_id) DO UPDATE SET quantity = excluded.quantity`,
          [item.id, movementType.id, done]
        );
        // Only the last step of the flow (e.g. Dispatch) counts as issued / received on the order.
        if (!flow || flow.isLast) {
          await dbRun('UPDATE order_items SET processed_quantity = ? WHERE id = ?', [done, item.id]);
        }
        remaining = roundQuantity(remaining - take);
      }

      const { open_lines: openLines } = await dbGet(
        'SELECT COUNT(*) AS open_lines FROM order_items WHERE order_id = ? AND processed_quantity < quantity',
        [order.id]
      );
      nextStatus = openLines ? 'In Progress' : 'Completed';
      await dbRun('UPDATE orders SET status = ? WHERE id = ?', [nextStatus, order.id]);
    }

    const functionResults = (await runMovementFunctions(functions, functionPosting)).map((result) => ` ${result}`).join('');

    // Stock: take it out of the source spaces (goods issue / stock-based movements), then put
    // what was moved, or received, into the destination space. A goods issue without a
    // destination space here (e.g. out through the gate) only takes the stock out.
    const moved = [];
    if (fromStock) {
      let toTake = roundQuantity(quantity);
      for (const row of sourceRows) {
        if (!toTake) break;
        const take = roundQuantity(Math.min(toTake, row.quantity));
        const left = roundQuantity(row.quantity - take);
        // A stock line taken out completely is removed, so the space no longer shows the product.
        if (left > 0) {
          await dbRun('UPDATE inventory SET quantity = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [left, row.inventory_id]);
        } else {
          await dbRun('DELETE FROM inventory WHERE id = ?', [row.inventory_id]);
        }
        moved.push({ batch: row.batch || '', quantity: take, uom: row.uom || uom, sourceId: row.resource_id });
        toTake = roundQuantity(toTake - take);
      }
    } else {
      // Received stock is kept under the batch entered or created, else the order item's batch.
      const receivedBatch = functionPosting.batch || productItems.map((item) => item.batch).find(Boolean) || '';
      moved.push({ batch: String(receivedBatch).toUpperCase(), quantity: roundQuantity(quantity), uom, sourceId: source ? source.id : null });
    }
    if (destination) {
      for (const entry of moved) {
        await dbRun(
          `INSERT INTO inventory (warehouse_id, resource_id, product_id, batch, quantity, uom, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT (resource_id, product_id, batch)
           DO UPDATE SET quantity = ROUND(quantity + excluded.quantity, 3), uom = excluded.uom, updated_at = CURRENT_TIMESTAMP`,
          [warehouse.id, destination.id, productId, entry.batch, entry.quantity, entry.uom]
        );
      }
    }

    const verb = orderConfig ? orderConfig.processedLabel.replace(/ Qty$/, '') : 'Moved';
    const posted = `${verb} ${roundQuantity(quantity)} ${uom} of ${productInput}${batch ? ` batch ${batch}` : ''}${source ? ` from ${source.code}` : ''}${destination ? ` to ${destination.code}` : ''}`.replace(/\s+/g, ' ');

    const postingNumber = await logPostings(moved.map((entry) => ({
      postingType: 'Movement',
      warehouseId: warehouse.id,
      movementTypeId: movementType.id,
      orderType: orderConfig ? orderConfig.code : '',
      orderId: order ? order.id : null,
      documentNumber: order ? order.document_number : '',
      productId,
      batch: entry.batch,
      quantity: entry.quantity,
      uom: entry.uom,
      sourceId: entry.sourceId,
      destinationId: destination ? destination.id : null,
      reference: '',
      userId: req.session.user.id
    })));
    const logged = postingNumber ? ` Posting ${postingNumber}.` : '';
    if (nextStatus === 'Completed') {
      return backTo('success', `${posted}. ${orderConfig.documentLabel} ${order.document_number} is now completed.${functionResults}${logged}`, false);
    }
    return backTo('success', `${posted}.${functionResults}${logged}`);
  } catch (error) {
    console.error('Post movement error:', error.message);
    return backTo('error', 'Unable to post the movement.');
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
      // The posting log keeps the change the count made to stock.
      await logPostings([{
        postingType: option.title,
        warehouseId: resource.warehouse_id,
        productId: product.id,
        quantity: roundQuantity(quantity - systemQuantity),
        uom,
        destinationId: resource.id,
        reference: `${number}: counted ${quantity}, system ${systemQuantity}`,
        userId: req.session.user.id
      }]);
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
      pageTitle: 'Space Types',
      user: req.session.user,
      warehouses,
      resourceCategories,
      resourceTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load space types error:', error.message);
    res.status(500).send('Unable to load space types.');
  }
});

// Code 128 (set B) bar/space widths per symbol value; 106 is the stop symbol.
const code128Patterns = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232', '2331112'
];

// SVG Code 128 barcode for printable ASCII text (null for anything else), with quiet zones.
function code128Svg(text, height = 60) {
  const value = String(text || '');
  if (!value || /[^\x20-\x7e]/.test(value)) return null;
  const symbols = [104, ...[...value].map((char) => char.charCodeAt(0) - 32)];
  const checksum = symbols.reduce((sum, symbol, index) => sum + symbol * (index || 1), 0) % 103;
  const widths = [...symbols, checksum, 106].map((symbol) => code128Patterns[symbol]).join('');
  const quiet = 10;
  let x = quiet;
  const bars = [];
  [...widths].forEach((width, index) => {
    if (index % 2 === 0) bars.push(`<rect x="${x}" y="0" width="${width}" height="${height}"/>`);
    x += Number(width);
  });
  return `<svg class="barcode" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${x + quiet} ${height}" preserveAspectRatio="none" role="img" aria-label="Barcode ${value.replace(/[<>&"]/g, '')}"><rect width="100%" height="100%" fill="#fff"/><g fill="#000">${bars.join('')}</g></svg>`;
}

// Printable labels for the spaces given in ?ids=1,2,3: a barcode of the space code (what the
// transaction screens scan) and the space name.
app.get('/resources/labels', ensureAuthenticated, async (req, res) => {
  try {
    const ids = [...new Set(String(req.query.ids || '').split(',').map(Number).filter((id) => Number.isInteger(id) && id > 0))].slice(0, 5000);
    const resources = ids.length
      ? await dbAll(
        `SELECT r.id, r.code, r.name, w.code AS warehouse_code
         FROM resources r LEFT JOIN warehouses w ON w.id = r.warehouse_id
         WHERE r.id IN (${ids.map(() => '?').join(', ')})`,
        ids
      )
      : [];
    // Keep the order the spaces were listed in on the Space page.
    resources.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    res.render('resource_labels', {
      pageTitle: 'Space labels',
      labels: resources.map((resource) => ({ ...resource, barcode: code128Svg(resource.code) }))
    });
  } catch (error) {
    console.error('Space labels error:', error.message);
    res.status(500).send('Unable to print the space labels.');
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
      pageTitle: 'Spaces',
      user: req.session.user,
      warehouses,
      resourceCategories,
      resourceTypes,
      resources,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load spaces error:', error.message);
    res.status(500).send('Unable to load resources.');
  }
});

function readMovementTypeHeader(body) {
  return {
    name: String(body.name || '').trim(),
    description: String(body.description || '').trim(),
    isActive: String(body.is_active ?? '1') === '0' ? 0 : 1
  };
}

function readMovementTypeItem(body) {
  return {
    sourceResourceTypeId: Number(body.source_resource_type_id),
    destinationResourceTypeId: Number(body.destination_resource_type_id),
    priority: Number(body.priority)
  };
}

const movementTypesPath = '/movement-types';
const redirectWithMessage = (res, target, kind, message) => res.redirect(`${target}?${kind}=${encodeURIComponent(message)}`);
const denyUnlessMovementTypeManager = (req, res, target) => {
  if (userMayManageUsers(req.session.user.roles)) return false;
  res.status(403);
  redirectWithMessage(res, target, 'error', 'You do not have permission to manage movement types.');
  return true;
};

app.get(movementTypesPath, ensureAuthenticated, async (req, res) => {
  try {
    const movementTypes = await dbAll(`
      SELECT mt.*, (SELECT COUNT(*) FROM movement_type_items i WHERE i.movement_type_id = mt.id) AS item_count
      FROM movement_types mt
      ORDER BY mt.code ASC
    `);

    res.render('movement_types', {
      pageTitle: 'Movement Types',
      user: req.session.user,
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

app.post(movementTypesPath, ensureAuthenticated, async (req, res) => {
  if (denyUnlessMovementTypeManager(req, res, movementTypesPath)) return;

  const code = String(req.body.code || '').trim();
  const header = readMovementTypeHeader(req.body);

  if (!/^\d{3}$/.test(code) || !header.name) {
    return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type ID must be a three-digit number along with a name.');
  }

  try {
    const existing = await dbGet('SELECT id FROM movement_types WHERE code = ?', [code]);
    if (existing) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'That movement type ID already exists.');
    }

    const created = await dbRun(
      'INSERT INTO movement_types (code, name, description, is_active) VALUES (?, ?, ?, ?)',
      [code, header.name, header.description, header.isActive]
    );

    return redirectWithMessage(res, `${movementTypesPath}/${created.id}`, 'success', 'Movement type created. Add its source and destination items and its screen design below.');
  } catch (error) {
    console.error('Create movement type error:', error.message);
    return redirectWithMessage(res, movementTypesPath, 'error', 'Unable to create movement type.');
  }
});

app.get(`${movementTypesPath}/:id`, ensureAuthenticated, async (req, res) => {
  try {
    const movementType = await dbGet('SELECT * FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!movementType) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    const items = await loadMovementTypeItems([movementType.id]);
    const resourceTypes = await dbAll(`
      SELECT rt.*, rc.name AS resource_category_name, rc.code AS resource_category_code, w.name AS warehouse_name, w.code AS warehouse_code
      FROM resource_types rt
      LEFT JOIN resource_categories rc ON rc.id = rt.resource_category_id
      LEFT JOIN warehouses w ON w.id = rt.warehouse_id
      ORDER BY w.code ASC, rc.code ASC, rt.pricing_priority ASC, rt.code ASC
    `);
    const nextPriority = items.length ? Math.max(...items.map((item) => item.priority)) + 1 : 1;
    const screen = await loadMovementScreenDesign(movementType.id);
    const screenFieldCatalog = await dbAll('SELECT * FROM screen_fields WHERE is_active = 1 ORDER BY area ASC, sort_order ASC, label ASC');
    const movementFunctions = await loadMovementTypeFunctions(movementType.id);
    const functionCatalog = await dbAll('SELECT * FROM movement_functions WHERE is_active = 1 ORDER BY sort_order ASC, label ASC');

    return res.render('movement_type_detail', {
      pageTitle: `Movement Type ${movementType.code}`,
      user: req.session.user,
      movementType: withOrderTypeLabel(movementType),
      items,
      resourceTypes,
      nextPriority,
      screen,
      screenFieldAreas,
      screenFieldCatalog,
      movementFunctions,
      functionCatalog,
      movementOrderTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load movement type error:', error.message);
    return res.status(500).send('Unable to load movement type.');
  }
});

app.post(`${movementTypesPath}/:id`, ensureAuthenticated, async (req, res) => {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const target = await dbGet('SELECT * FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!target) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    const submittedCode = String(req.body.code || '').trim();
    if (submittedCode && submittedCode !== target.code) {
      return redirectWithMessage(res, detailPath, 'error', 'Movement type ID is a key field and cannot be changed.');
    }

    const header = readMovementTypeHeader(req.body);
    if (!header.name) {
      return redirectWithMessage(res, detailPath, 'error', 'Movement type name is required.');
    }

    await dbRun(
      'UPDATE movement_types SET name = ?, description = ?, is_active = ? WHERE id = ?',
      [header.name, header.description, header.isActive, target.id]
    );

    return redirectWithMessage(res, detailPath, 'success', 'Movement type header updated.');
  } catch (error) {
    console.error('Update movement type error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to update movement type.');
  }
});

app.post(`${movementTypesPath}/:id/delete`, ensureAuthenticated, async (req, res) => {
  if (denyUnlessMovementTypeManager(req, res, movementTypesPath)) return;

  try {
    const target = await dbGet('SELECT * FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!target) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    await dbRun('DELETE FROM movement_type_items WHERE movement_type_id = ?', [target.id]);
    await dbRun('DELETE FROM movement_type_screen_fields WHERE movement_type_id = ?', [target.id]);
    await dbRun('DELETE FROM movement_type_functions WHERE movement_type_id = ?', [target.id]);
    await dbRun('DELETE FROM movement_types WHERE id = ?', [target.id]);
    return redirectWithMessage(res, movementTypesPath, 'success', 'Movement type deleted successfully.');
  } catch (error) {
    console.error('Delete movement type error:', error.message);
    return redirectWithMessage(res, movementTypesPath, 'error', 'Unable to delete movement type.');
  }
});

app.post(`${movementTypesPath}/:id/toggle`, ensureAuthenticated, async (req, res) => {
  if (denyUnlessMovementTypeManager(req, res, movementTypesPath)) return;

  try {
    const target = await dbGet('SELECT * FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!target) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE movement_types SET is_active = ? WHERE id = ?', [nextState, target.id]);
    return redirectWithMessage(res, movementTypesPath, 'success', 'Movement type status updated.');
  } catch (error) {
    console.error('Toggle movement type error:', error.message);
    return redirectWithMessage(res, movementTypesPath, 'error', 'Unable to update movement type status.');
  }
});

// Each item is one source → destination pair; the same source or destination may appear on
// several items, but a pair may appear only once per movement type.
async function saveMovementTypeItem(req, res, itemId) {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const movementType = await dbGet('SELECT id FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!movementType) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    const item = readMovementTypeItem(req.body);
    if (!item.sourceResourceTypeId || !item.destinationResourceTypeId) {
      return redirectWithMessage(res, detailPath, 'error', 'Source and destination space types are required.');
    }
    if (!Number.isInteger(item.priority) || item.priority <= 0) {
      return redirectWithMessage(res, detailPath, 'error', 'Priority must be a positive whole number.');
    }

    const sourceResourceType = await dbGet('SELECT id FROM resource_types WHERE id = ?', [item.sourceResourceTypeId]);
    const destinationResourceType = await dbGet('SELECT id FROM resource_types WHERE id = ?', [item.destinationResourceTypeId]);
    if (!sourceResourceType || !destinationResourceType) {
      return redirectWithMessage(res, detailPath, 'error', 'Selected source or destination space type was not found.');
    }

    const clash = await dbGet(
      `SELECT id FROM movement_type_items
       WHERE movement_type_id = ? AND source_resource_type_id = ? AND destination_resource_type_id = ? AND id != ?`,
      [movementType.id, item.sourceResourceTypeId, item.destinationResourceTypeId, itemId || 0]
    );
    if (clash) {
      return redirectWithMessage(res, detailPath, 'error', 'This source and destination combination already exists on the movement type.');
    }

    if (itemId) {
      const result = await dbRun(
        `UPDATE movement_type_items
         SET source_resource_type_id = ?, destination_resource_type_id = ?, priority = ?
         WHERE id = ? AND movement_type_id = ?`,
        [item.sourceResourceTypeId, item.destinationResourceTypeId, item.priority, itemId, movementType.id]
      );
      if (!result.changes) {
        return redirectWithMessage(res, detailPath, 'error', 'Item not found.');
      }
      return redirectWithMessage(res, detailPath, 'success', 'Item updated.');
    }

    await dbRun(
      `INSERT INTO movement_type_items (movement_type_id, source_resource_type_id, destination_resource_type_id, priority)
       VALUES (?, ?, ?, ?)`,
      [movementType.id, item.sourceResourceTypeId, item.destinationResourceTypeId, item.priority]
    );
    return redirectWithMessage(res, detailPath, 'success', 'Item added.');
  } catch (error) {
    console.error('Save movement type item error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to save item.');
  }
}

app.post(`${movementTypesPath}/:id/items`, ensureAuthenticated, (req, res) => saveMovementTypeItem(req, res, null));
app.post(`${movementTypesPath}/:id/items/:itemId`, ensureAuthenticated, (req, res) => saveMovementTypeItem(req, res, Number(req.params.itemId)));

app.post(`${movementTypesPath}/:id/items/:itemId/delete`, ensureAuthenticated, async (req, res) => {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const result = await dbRun(
      'DELETE FROM movement_type_items WHERE id = ? AND movement_type_id = ?',
      [Number(req.params.itemId), Number(req.params.id)]
    );
    if (!result.changes) {
      return redirectWithMessage(res, detailPath, 'error', 'Item not found.');
    }
    return redirectWithMessage(res, detailPath, 'success', 'Item deleted.');
  } catch (error) {
    console.error('Delete movement type item error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to delete item.');
  }
});

// Screen design: assigns catalog fields (selection or input) to a movement type with a
// sequence and a required flag. Only one order-linked selection field (Goods Receipt or Goods
// Issue) is allowed, and it decides the movement type's order type.
// Renumbers one area (selection or input) of a movement type's screen design 1, 2, 3, ….
// With placedId, that field goes to the given sequence and every field at or after it moves
// down one place; without it the existing order is kept (e.g. closing the gap after a removal).
async function resequenceScreenFields(movementTypeId, area, placedId = null, sequence = null) {
  const rows = await dbAll(
    `SELECT m.id FROM movement_type_screen_fields m
     JOIN screen_fields f ON f.id = m.screen_field_id
     WHERE m.movement_type_id = ? AND f.area = ?
     ORDER BY m.sequence ASC, m.id ASC`,
    [movementTypeId, area]
  );
  const ids = rows.map((row) => row.id).filter((id) => id !== placedId);
  if (placedId) {
    ids.splice(Math.min(Math.max(sequence - 1, 0), ids.length), 0, placedId);
  }
  for (const [index, id] of ids.entries()) {
    await dbRun('UPDATE movement_type_screen_fields SET sequence = ? WHERE id = ?', [index + 1, id]);
  }
}

async function saveMovementScreenField(req, res, assignmentId) {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const movementType = await dbGet('SELECT id FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!movementType) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    const sequence = Number(req.body.sequence);
    const isRequired = String(req.body.is_required || '') === '1' ? 1 : 0;
    if (!Number.isInteger(sequence) || sequence <= 0) {
      return redirectWithMessage(res, detailPath, 'error', 'Sequence must be a positive whole number.');
    }

    if (assignmentId) {
      const result = await dbRun(
        `UPDATE movement_type_screen_fields
         SET sequence = ?,
             is_required = CASE WHEN (SELECT order_type FROM screen_fields f WHERE f.id = screen_field_id) != '' THEN 1 ELSE ? END
         WHERE id = ? AND movement_type_id = ?`,
        [sequence, isRequired, assignmentId, movementType.id]
      );
      if (!result.changes) {
        return redirectWithMessage(res, detailPath, 'error', 'Screen field not found.');
      }
      const { area } = await dbGet(
        'SELECT f.area FROM movement_type_screen_fields m JOIN screen_fields f ON f.id = m.screen_field_id WHERE m.id = ?',
        [assignmentId]
      );
      await resequenceScreenFields(movementType.id, area, assignmentId, sequence);
      await syncMovementOrderType(movementType.id);
      return redirectWithMessage(res, detailPath, 'success', 'Screen field updated.');
    }

    const field = await dbGet('SELECT * FROM screen_fields WHERE id = ? AND is_active = 1', [Number(req.body.screen_field_id)]);
    if (!field) {
      return redirectWithMessage(res, detailPath, 'error', 'Select a field to add.');
    }

    const assigned = await dbGet(
      'SELECT id FROM movement_type_screen_fields WHERE movement_type_id = ? AND screen_field_id = ?',
      [movementType.id, field.id]
    );
    if (assigned) {
      return redirectWithMessage(res, detailPath, 'error', `${field.label} is already on the screen design.`);
    }

    if (field.area === 'selection' && field.order_type) {
      const otherOrderField = await dbGet(
        `SELECT f.label FROM movement_type_screen_fields m
         JOIN screen_fields f ON f.id = m.screen_field_id
         WHERE m.movement_type_id = ? AND f.area = 'selection' AND f.order_type != ''`,
        [movementType.id]
      );
      if (otherOrderField) {
        return redirectWithMessage(res, detailPath, 'error', `Only one order selection field is allowed; remove ${otherOrderField.label} first.`);
      }
    }

    // The order selection field is always required: the movement cannot work without the order.
    const added = await dbRun(
      'INSERT INTO movement_type_screen_fields (movement_type_id, screen_field_id, sequence, is_required) VALUES (?, ?, ?, ?)',
      [movementType.id, field.id, sequence, field.order_type ? 1 : isRequired]
    );
    await resequenceScreenFields(movementType.id, field.area, added.id, sequence);
    await syncMovementOrderType(movementType.id);
    return redirectWithMessage(res, detailPath, 'success', `${field.label} added to the ${field.area} fields.`);
  } catch (error) {
    console.error('Save movement screen field error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to save screen field.');
  }
}

app.post(`${movementTypesPath}/:id/screen-fields`, ensureAuthenticated, (req, res) => saveMovementScreenField(req, res, null));
app.post(`${movementTypesPath}/:id/screen-fields/:fieldId`, ensureAuthenticated, (req, res) => saveMovementScreenField(req, res, Number(req.params.fieldId)));

app.post(`${movementTypesPath}/:id/screen-fields/:fieldId/delete`, ensureAuthenticated, async (req, res) => {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const removed = await dbGet(
      'SELECT f.area FROM movement_type_screen_fields m JOIN screen_fields f ON f.id = m.screen_field_id WHERE m.id = ? AND m.movement_type_id = ?',
      [Number(req.params.fieldId), Number(req.params.id)]
    );
    const result = await dbRun(
      'DELETE FROM movement_type_screen_fields WHERE id = ? AND movement_type_id = ?',
      [Number(req.params.fieldId), Number(req.params.id)]
    );
    if (!result.changes) {
      return redirectWithMessage(res, detailPath, 'error', 'Screen field not found.');
    }
    // Close the gap the removed field left.
    if (removed) await resequenceScreenFields(Number(req.params.id), removed.area);
    await syncMovementOrderType(Number(req.params.id));
    return redirectWithMessage(res, detailPath, 'success', 'Screen field removed.');
  } catch (error) {
    console.error('Delete movement screen field error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to remove screen field.');
  }
});

// Functions: catalog functions (e.g. Create Batch) assigned to a movement type with a
// sequence; they run in that order after each posting.
async function saveMovementTypeFunction(req, res, assignmentId) {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const movementType = await dbGet('SELECT id FROM movement_types WHERE id = ?', [Number(req.params.id)]);
    if (!movementType) {
      return redirectWithMessage(res, movementTypesPath, 'error', 'Movement type not found.');
    }

    const sequence = Number(req.body.sequence);
    if (!Number.isInteger(sequence) || sequence <= 0) {
      return redirectWithMessage(res, detailPath, 'error', 'Sequence must be a positive whole number.');
    }

    if (assignmentId) {
      const result = await dbRun(
        'UPDATE movement_type_functions SET sequence = ? WHERE id = ? AND movement_type_id = ?',
        [sequence, assignmentId, movementType.id]
      );
      if (!result.changes) {
        return redirectWithMessage(res, detailPath, 'error', 'Function not found.');
      }
      return redirectWithMessage(res, detailPath, 'success', 'Function updated.');
    }

    const movementFunction = await dbGet('SELECT * FROM movement_functions WHERE id = ? AND is_active = 1', [Number(req.body.function_id)]);
    if (!movementFunction) {
      return redirectWithMessage(res, detailPath, 'error', 'Select a function to add.');
    }
    const assigned = await dbGet(
      'SELECT id FROM movement_type_functions WHERE movement_type_id = ? AND function_id = ?',
      [movementType.id, movementFunction.id]
    );
    if (assigned) {
      return redirectWithMessage(res, detailPath, 'error', `${movementFunction.label} is already a function of this movement type.`);
    }

    await dbRun(
      'INSERT INTO movement_type_functions (movement_type_id, function_id, sequence) VALUES (?, ?, ?)',
      [movementType.id, movementFunction.id, sequence]
    );
    return redirectWithMessage(res, detailPath, 'success', `${movementFunction.label} added to the functions.`);
  } catch (error) {
    console.error('Save movement type function error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to save function.');
  }
}

app.post(`${movementTypesPath}/:id/functions`, ensureAuthenticated, (req, res) => saveMovementTypeFunction(req, res, null));
app.post(`${movementTypesPath}/:id/functions/:functionId`, ensureAuthenticated, (req, res) => saveMovementTypeFunction(req, res, Number(req.params.functionId)));

app.post(`${movementTypesPath}/:id/functions/:functionId/delete`, ensureAuthenticated, async (req, res) => {
  const detailPath = `${movementTypesPath}/${Number(req.params.id)}`;
  if (denyUnlessMovementTypeManager(req, res, detailPath)) return;

  try {
    const result = await dbRun(
      'DELETE FROM movement_type_functions WHERE id = ? AND movement_type_id = ?',
      [Number(req.params.functionId), Number(req.params.id)]
    );
    if (!result.changes) {
      return redirectWithMessage(res, detailPath, 'error', 'Function not found.');
    }
    return redirectWithMessage(res, detailPath, 'success', 'Function removed.');
  } catch (error) {
    console.error('Delete movement type function error:', error.message);
    return redirectWithMessage(res, detailPath, 'error', 'Unable to remove function.');
  }
});

app.post('/resource-types', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage space types.');
  }

  const code = String(req.body.code || '').trim().toUpperCase();
  const name = String(req.body.name || '').trim();
  const description = String(req.body.description || '').trim();
  const pricingPriority = Number(req.body.pricing_priority || 0);
  const warehouseId = Number(req.body.warehouse_id);
  const resourceCategoryId = Number(req.body.resource_category_id);

  if (!code || !name || Number.isNaN(pricingPriority) || !warehouseId || !resourceCategoryId) {
    return res.redirect('/resource-types?error=Space type code, warehouse, space category, name, and pricing priority are required.');
  }

  try {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-types?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resource-types?error=Selected space category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resource-types?error=Selected space category does not belong to the selected warehouse.');
    }

    const existing = await dbGet('SELECT id FROM resource_types WHERE resource_category_id = ? AND code = ?', [resourceCategoryId, code]);
    if (existing) {
      return res.redirect('/resource-types?error=That space type code already exists for the selected category.');
    }

    await dbRun(
      'INSERT INTO resource_types (warehouse_id, resource_category_id, code, name, description, pricing_priority, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [warehouseId, resourceCategoryId, code, name, description, pricingPriority, 1]
    );

    return res.redirect('/resource-types?success=Space type created successfully.');
  } catch (error) {
    console.error('Create space type error:', error.message);
    return res.redirect('/resource-types?error=Unable to create space type.');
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
    return res.redirect('/resources?error=Space code, warehouse, space category, and space type are required.');
  }

  try {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resources?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resources?error=Selected space category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resources?error=Selected space category does not belong to the selected warehouse.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resources?error=Selected space type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId || resourceType.resource_category_id !== resourceCategoryId) {
      return res.redirect('/resources?error=Selected space type does not belong to the selected warehouse and category.');
    }

    const existing = await dbGet(
      'SELECT id FROM resources WHERE warehouse_id = ? AND resource_category_id = ? AND resource_type_id = ? AND code = ?',
      [warehouseId, resourceCategoryId, resourceTypeId, code]
    );
    if (existing) {
      return res.redirect('/resources?error=That space code already exists for the selected warehouse, category, and type.');
    }

    await dbRun(
      'INSERT INTO resources (warehouse_id, resource_category_id, resource_type_id, code, name, description, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [warehouseId, resourceCategoryId, resourceTypeId, code, name, description, 1]
    );

    return res.redirect('/resources?success=Space created successfully.');
  } catch (error) {
    console.error('Create space error:', error.message);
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
      return res.redirect('/resources?error=Space not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/resources?error=Space code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const warehouseId = Number(req.body.warehouse_id);
    const resourceCategoryId = Number(req.body.resource_category_id);
    const resourceTypeId = Number(req.body.resource_type_id);

    if (!code || !name || !warehouseId || !resourceCategoryId || !resourceTypeId) {
      return res.redirect('/resources?error=Space code, warehouse, space category, and space type are required.');
    }

    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resources?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resources?error=Selected space category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resources?error=Selected space category does not belong to the selected warehouse.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resources?error=Selected space type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId || resourceType.resource_category_id !== resourceCategoryId) {
      return res.redirect('/resources?error=Selected space type does not belong to the selected warehouse and category.');
    }

    await dbRun(
      'UPDATE resources SET warehouse_id = ?, resource_category_id = ?, resource_type_id = ?, name = ?, description = ? WHERE id = ?',
      [warehouseId, resourceCategoryId, resourceTypeId, name, description, targetId]
    );

    return res.redirect('/resources?success=Space updated successfully.');
  } catch (error) {
    console.error('Update space error:', error.message);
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
      return res.redirect('/resources?error=Space not found.');
    }

    const usage = await dbGet(
      `SELECT (SELECT COUNT(*) FROM inventory WHERE resource_id = ? AND quantity != 0) AS stock_lines,
              (SELECT COUNT(*) FROM cycle_counts WHERE resource_id = ?) AS counts`,
      [targetId, targetId]
    );
    if (usage.stock_lines) {
      return res.redirect('/resources?error=' + encodeURIComponent(`${target.code} holds stock. Move or count it out, or deactivate the space instead.`));
    }

    // The space's cycle counts go with it, as do zero-quantity stock rows left over from counts.
    await dbRun('BEGIN');
    try {
      await dbRun('DELETE FROM cycle_count_items WHERE cycle_count_id IN (SELECT id FROM cycle_counts WHERE resource_id = ?)', [targetId]);
      await dbRun('DELETE FROM cycle_counts WHERE resource_id = ?', [targetId]);
      await dbRun('DELETE FROM inventory WHERE resource_id = ?', [targetId]);
      await dbRun('DELETE FROM resources WHERE id = ?', [targetId]);
      await dbRun('COMMIT');
    } catch (error) {
      await dbRun('ROLLBACK').catch(() => {});
      throw error;
    }

    const removedCounts = usage.counts ? ` along with ${usage.counts} cycle count${usage.counts === 1 ? '' : 's'}` : '';
    return res.redirect('/resources?success=' + encodeURIComponent(`Space ${target.code} deleted${removedCounts}.`));
  } catch (error) {
    console.error('Delete space error:', error.message);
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
      return res.redirect('/resources?error=Space not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE resources SET is_active = ? WHERE id = ?', [nextState, targetId]);
    return res.redirect('/resources?success=Space status updated.');
  } catch (error) {
    console.error('Toggle space status error:', error.message);
    return res.redirect('/resources?error=Unable to update space status.');
  }
});

app.post('/resource-types/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage space types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-types?error=Space type not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/resource-types?error=Space type code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const pricingPriority = Number(req.body.pricing_priority || 0);
    const warehouseId = Number(req.body.warehouse_id);
    const resourceCategoryId = Number(req.body.resource_category_id);

    if (!code || !name || Number.isNaN(pricingPriority) || !warehouseId || !resourceCategoryId) {
      return res.redirect('/resource-types?error=Space type code, warehouse, space category, name, and pricing priority are required.');
    }

    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-types?error=Selected warehouse was not found.');
    }

    const resourceCategory = await dbGet('SELECT * FROM resource_categories WHERE id = ?', [resourceCategoryId]);
    if (!resourceCategory) {
      return res.redirect('/resource-types?error=Selected space category was not found.');
    }

    if (resourceCategory.warehouse_id !== warehouseId) {
      return res.redirect('/resource-types?error=Selected space category does not belong to the selected warehouse.');
    }

    await dbRun(
      'UPDATE resource_types SET warehouse_id = ?, resource_category_id = ?, name = ?, description = ?, pricing_priority = ? WHERE id = ?',
      [warehouseId, resourceCategoryId, name, description, pricingPriority, targetId]
    );

    return res.redirect('/resource-types?success=Space type updated successfully.');
  } catch (error) {
    console.error('Update space type error:', error.message);
    return res.redirect('/resource-types?error=Unable to update space type.');
  }
});

app.post('/resource-types/:id/delete', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage space types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-types?error=Space type not found.');
    }

    await dbRun('DELETE FROM resource_types WHERE id = ?', [targetId]);
    return res.redirect('/resource-types?success=Space type deleted successfully.');
  } catch (error) {
    console.error('Delete space type error:', error.message);
    return res.redirect('/resource-types?error=Unable to delete space type.');
  }
});

app.post('/resource-types/:id/toggle', ensureAuthenticated, async (req, res) => {
  if (!userMayManageUsers(req.session.user.roles)) {
    return res.status(403).redirect('/resource-types?error=You do not have permission to manage space types.');
  }

  try {
    const targetId = Number(req.params.id);
    const target = await dbGet('SELECT * FROM resource_types WHERE id = ?', [targetId]);

    if (!target) {
      return res.redirect('/resource-types?error=Space type not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE resource_types SET is_active = ? WHERE id = ?', [nextState, targetId]);

    return res.redirect('/resource-types?success=Space type status updated.');
  } catch (error) {
    console.error('Toggle space type status error:', error.message);
    return res.redirect('/resource-types?error=Unable to update space type status.');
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
      pageTitle: 'Space Categories',
      user: req.session.user,
      warehouses,
      resourceCategories: normalizedCategories,
      resourceTypes,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load space categories error:', error.message);
    res.status(500).send('Unable to load space categories.');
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
    return res.redirect('/resource-categories?error=Category code, warehouse, space type, and at least one action are required.');
  }

  try {
    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-categories?error=Selected warehouse was not found.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resource-categories?error=Selected space type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId) {
      return res.redirect('/resource-categories?error=Selected space type does not belong to the selected warehouse.');
    }

    const existing = await dbGet('SELECT id FROM resource_categories WHERE code = ?', [code]);
    if (existing) {
      return res.redirect('/resource-categories?error=That category code already exists.');
    }

    await dbRun(
      'INSERT INTO resource_categories (code, name, description, allowed_actions, warehouse_id, resource_type_id, is_active) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [code, name, description, allowedActions, warehouseId, resourceTypeId, isActive]
    );

    return res.redirect('/resource-categories?success=Space category created successfully.');
  } catch (error) {
    console.error('Create space category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to create space category.');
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
      return res.redirect('/resource-categories?error=Space category not found.');
    }

    const submittedCode = String(req.body.code || '').trim().toUpperCase();
    if (submittedCode && submittedCode !== target.code) {
      return res.redirect('/resource-categories?error=Space code is a key field and cannot be changed.');
    }

    const code = target.code;
    const name = String(req.body.name || '').trim();
    const description = String(req.body.description || '').trim();
    const allowedActions = serializeAllowedActions(req.body.allowed_actions);
    const warehouseId = Number(req.body.warehouse_id);
    const resourceTypeId = Number(req.body.resource_type_id);

    if (!code || !name || !allowedActions || !warehouseId || !resourceTypeId) {
      return res.redirect('/resource-categories?error=Category code, warehouse, space type, and at least one action are required.');
    }

    const warehouse = await dbGet('SELECT * FROM warehouses WHERE id = ?', [warehouseId]);
    if (!warehouse) {
      return res.redirect('/resource-categories?error=Selected warehouse was not found.');
    }

    const resourceType = await dbGet('SELECT * FROM resource_types WHERE id = ?', [resourceTypeId]);
    if (!resourceType) {
      return res.redirect('/resource-categories?error=Selected space type was not found.');
    }

    if (resourceType.warehouse_id !== warehouseId) {
      return res.redirect('/resource-categories?error=Selected space type does not belong to the selected warehouse.');
    }

    await dbRun(
      'UPDATE resource_categories SET name = ?, description = ?, allowed_actions = ?, warehouse_id = ?, resource_type_id = ? WHERE id = ?',
      [name, description, allowedActions, warehouseId, resourceTypeId, targetId]
    );

    return res.redirect('/resource-categories?success=Space category updated successfully.');
  } catch (error) {
    console.error('Update space category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to update space category.');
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
      return res.redirect('/resource-categories?error=Space category not found.');
    }

    await dbRun('DELETE FROM resource_categories WHERE id = ?', [targetId]);
    return res.redirect('/resource-categories?success=Space category deleted successfully.');
  } catch (error) {
    console.error('Delete space category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to delete space category.');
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
      return res.redirect('/resource-categories?error=Space category not found.');
    }

    const nextState = target.is_active ? 0 : 1;
    await dbRun('UPDATE resource_categories SET is_active = ? WHERE id = ?', [nextState, targetId]);

    return res.redirect('/resource-categories?success=Space category status updated.');
  } catch (error) {
    console.error('Toggle space category error:', error.message);
    return res.redirect('/resource-categories?error=Unable to toggle space category.');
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

    const usage = await dbGet(
      `SELECT (SELECT COUNT(*) FROM inventory WHERE product_id = ? AND quantity != 0) AS stock_lines,
              (SELECT COUNT(*) FROM cycle_count_items WHERE product_id = ?) AS counts`,
      [targetId, targetId]
    );
    if (usage.stock_lines) {
      return res.redirect('/products?error=' + encodeURIComponent(`${target.code} is in stock. Deactivate it instead.`));
    }
    if (usage.counts) {
      return res.redirect('/products?error=' + encodeURIComponent(`${target.code} appears in cycle count history. Deactivate it instead.`));
    }

    // Zero-quantity stock rows are leftovers from counts; they don't block deletion.
    await dbRun('DELETE FROM inventory WHERE product_id = ?', [targetId]);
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
        plannedTo: isValidDateInput(req.query.planned_to) ? String(req.query.planned_to || '') : '',
        product: String(req.query.product || '').trim()
      };
      const conditions = ['o.order_type = ?'];
      const params = [config.code];
      if (filters.product) {
        // Matches orders with at least one item whose product code or description contains the text.
        conditions.push(`EXISTS (
          SELECT 1 FROM order_items fi JOIN products fp ON fp.id = fi.product_id
          WHERE fi.order_id = o.id AND (UPPER(fp.code) LIKE ? OR UPPER(fp.name) LIKE ?)
        )`);
        const pattern = `%${filters.product.toUpperCase()}%`;
        params.push(pattern, pattern);
      }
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
         WHERE inv.warehouse_id IN (${placeholders}) AND inv.quantity != 0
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

// Batches created by the Create Batch movement function, in the warehouses the user can access.
const batchReportSelect = `
  SELECT b.*, p.code AS product_code, p.name AS product_name,
         w.code AS warehouse_code, w.name AS warehouse_name,
         mt.code AS movement_type_code, mt.name AS movement_type_name, o.order_type,
         src.code AS source_code, dst.code AS destination_code, u.full_name AS created_by_name
  FROM batches b
  LEFT JOIN products p ON p.id = b.product_id
  LEFT JOIN warehouses w ON w.id = b.warehouse_id
  LEFT JOIN movement_types mt ON mt.id = b.movement_type_id
  LEFT JOIN orders o ON o.id = b.order_id
  LEFT JOIN resources src ON src.id = b.source_resource_id
  LEFT JOIN resources dst ON dst.id = b.destination_resource_id
  LEFT JOIN users u ON u.id = b.created_by`;

const withDocumentLabel = (batch) => {
  const orderConfig = orderTypes.find((type) => type.code === batch.order_type);
  return { ...batch, document_label: orderConfig ? orderConfig.documentLabel : 'Document', order_path: orderConfig ? orderConfig.basePath : '' };
};

app.get('/reports/batches', ensureAuthenticated, async (req, res) => {
  if (!userMayViewReports(req.session.user.roles)) {
    return res.status(403).redirect('/transactions?error=' + encodeURIComponent('You do not have permission to view reports.'));
  }

  try {
    const warehouses = await loadAccessibleWarehouses(req.session.user.id);
    const batches = warehouses.length
      ? await dbAll(
        `${batchReportSelect}
         WHERE b.warehouse_id IN (${warehouses.map(() => '?').join(', ')})
         ORDER BY b.id DESC`,
        warehouses.map((warehouse) => warehouse.id)
      )
      : [];

    res.render('reports_batches', {
      pageTitle: 'Batch Report',
      user: req.session.user,
      batches: batches.map(withDocumentLabel),
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load batch report error:', error.message);
    res.status(500).send('Unable to load the batch report.');
  }
});

app.get('/reports/batches/:id', ensureAuthenticated, async (req, res) => {
  if (!userMayViewReports(req.session.user.roles)) {
    return res.status(403).redirect('/transactions?error=' + encodeURIComponent('You do not have permission to view reports.'));
  }

  try {
    const warehouses = await loadAccessibleWarehouses(req.session.user.id);
    const batch = await dbGet(`${batchReportSelect} WHERE b.id = ?`, [Number(req.params.id)]);
    if (!batch || !warehouses.some((warehouse) => warehouse.id === batch.warehouse_id)) {
      return res.redirect('/reports/batches?error=' + encodeURIComponent('Batch not found.'));
    }

    let inputs = [];
    try {
      inputs = JSON.parse(batch.details || '[]');
    } catch (parseError) {
      inputs = [];
    }

    res.render('report_batch_detail', {
      pageTitle: `Batch ${batch.batch_number}`,
      user: req.session.user,
      batch: withDocumentLabel(batch),
      inputs,
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load batch error:', error.message);
    res.status(500).send('Unable to load the batch.');
  }
});

// Every posting (movements and cycle counts), newest first, in the warehouses the user can access.
app.get('/reports/posting-log', ensureAuthenticated, async (req, res) => {
  if (!userMayViewReports(req.session.user.roles)) {
    return res.status(403).redirect('/transactions?error=' + encodeURIComponent('You do not have permission to view reports.'));
  }

  try {
    const warehouses = await loadAccessibleWarehouses(req.session.user.id);
    const postings = warehouses.length
      ? await dbAll(
        `SELECT l.*, p.code AS product_code, p.name AS product_name, w.code AS warehouse_code,
                mt.code AS movement_type_code, mt.name AS movement_type_name,
                src.code AS source_code, dst.code AS destination_code, u.full_name AS posted_by_name
         FROM posting_log l
         LEFT JOIN products p ON p.id = l.product_id
         LEFT JOIN warehouses w ON w.id = l.warehouse_id
         LEFT JOIN movement_types mt ON mt.id = l.movement_type_id
         LEFT JOIN resources src ON src.id = l.source_resource_id
         LEFT JOIN resources dst ON dst.id = l.destination_resource_id
         LEFT JOIN users u ON u.id = l.posted_by
         WHERE l.warehouse_id IN (${warehouses.map(() => '?').join(', ')})
         ORDER BY l.posting_number DESC, l.id ASC
         LIMIT 5000`,
        warehouses.map((warehouse) => warehouse.id)
      )
      : [];

    res.render('reports_posting_log', {
      pageTitle: 'Posting Log',
      user: req.session.user,
      postings: postings.map((posting) => {
        const orderConfig = orderTypes.find((type) => type.code === posting.order_type);
        return {
          ...posting,
          posting_label: postingNumberLabel(posting.posting_number),
          transaction: posting.movement_type_code ? `${posting.movement_type_code} ${posting.movement_type_name}` : posting.posting_type,
          document_label: orderConfig ? orderConfig.documentLabel : '',
          order_path: orderConfig ? orderConfig.basePath : ''
        };
      }),
      successMessage: req.query.success || '',
      errorMessage: req.query.error || ''
    });
  } catch (error) {
    console.error('Load posting log error:', error.message);
    res.status(500).send('Unable to load the posting log.');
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
