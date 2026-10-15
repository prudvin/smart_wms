// Loads dummy products, partners, goods receipts, goods issues and bin stock for demos and testing.
// Safe to re-run: records that already exist (matched by code / document number) are skipped.
// Usage: npm run seed:demo   (uses DB_PATH if set, otherwise data/smart_wms.db)

const { initializeDatabase, db } = require('../server.js');

const products = [
  { code: '100000101', name: 'Hex Bolt M10x50 Zinc Plated', material_type: 'HAWA', base_uom: 'EA', material_group: 'FASTENERS' },
  { code: '100000102', name: 'Hex Nut M10 Zinc Plated', material_type: 'HAWA', base_uom: 'EA', material_group: 'FASTENERS' },
  { code: '100000201', name: 'Mild Steel Sheet 2mm 1250x2500', material_type: 'ROH', base_uom: 'KG', material_group: 'STEEL' },
  { code: '100000202', name: 'Stainless Steel Rod 12mm', material_type: 'ROH', base_uom: 'M', material_group: 'STEEL' },
  { code: '100000301', name: 'Hydraulic Oil ISO VG 68', material_type: 'ROH', base_uom: 'L', material_group: 'LUBRICANTS' },
  { code: '200000101', name: 'Control Panel Assembly CP-200', material_type: 'FERT', base_uom: 'EA', material_group: 'PANELS' },
  { code: '200000102', name: 'Motor Starter Unit MS-45', material_type: 'FERT', base_uom: 'EA', material_group: 'PANELS' },
  { code: '200000201', name: 'Cable Harness Kit CH-10', material_type: 'HALB', base_uom: 'SET', material_group: 'ELECTRICAL' }
];

const partners = [
  { code: '1000010', name: 'Bharat Steel Traders', partner_type: 'Vendor', address: 'Plot 14, Industrial Area Phase II', city: 'Pune', postal_code: '411019', country: 'IN', phone: '+91 20 2745 1100', email: 'sales@bharatsteel.example', tax_number: '27AABCB1234F1Z5' },
  { code: '1000011', name: 'Precision Fasteners Pvt Ltd', partner_type: 'Vendor', address: '22 GIDC Estate', city: 'Ahmedabad', postal_code: '382445', country: 'IN', phone: '+91 79 2589 3300', email: 'orders@precisionfasteners.example', tax_number: '24AACCP5678K1Z2' },
  { code: '1000012', name: 'Southern Lubricants Co', partner_type: 'Vendor', address: '5 Ambattur Industrial Estate', city: 'Chennai', postal_code: '600058', country: 'IN', phone: '+91 44 2625 7700', email: 'supply@southernlube.example', tax_number: '33AADCS9012M1Z8' },
  { code: '2000010', name: 'Metro Engineering Works', partner_type: 'Customer', address: '118 Peenya 2nd Stage', city: 'Bengaluru', postal_code: '560058', country: 'IN', phone: '+91 80 2839 4400', email: 'purchase@metroeng.example', tax_number: '29AAFCM3456P1Z1' },
  { code: '2000011', name: 'Deccan Power Systems', partner_type: 'Customer', address: '9 IDA Uppal', city: 'Hyderabad', postal_code: '500039', country: 'IN', phone: '+91 40 2720 5500', email: 'stores@deccanpower.example', tax_number: '36AAGCD7890Q1Z4' },
  { code: '3000010', name: 'Allied Industrial Supplies', partner_type: 'Customer & Vendor', address: '47 MIDC Bhosari', city: 'Pune', postal_code: '411026', country: 'IN', phone: '+91 20 2712 6600', email: 'info@alliedindustrial.example', tax_number: '27AAHCA2345R1Z6' }
];

// items: [item_number, product code, quantity, processed quantity, batch]
const goodsReceipts = [
  { document_number: '4500000101', warehouse: 'WH_MAIN', partner: '1000010', document_date: '2026-09-15', planned_date: '2026-09-22', reference: 'DN-BST-8841', status: 'Completed', notes: 'Full delivery received',
    items: [[10, '100000201', 2500, 2500, 'MS2409A'], [20, '100000202', 600, 600, 'SSR2409B']] },
  { document_number: '4500000102', warehouse: 'WH_MAIN', partner: '1000011', document_date: '2026-09-20', planned_date: '2026-09-27', reference: 'DN-PF-3302', status: 'In Progress', notes: 'Nuts arriving in second truck',
    items: [[10, '100000101', 5000, 5000, 'HB2409'], [20, '100000102', 5000, 2000, 'HN2409']] },
  { document_number: '4500000103', warehouse: 'WH_MAIN', partner: '1000012', document_date: '2026-09-24', planned_date: '2026-10-01', reference: '', status: 'Open', notes: '',
    items: [[10, '100000301', 1200, 0, '']] },
  { document_number: '4500000104', warehouse: 'WH_MAIN', partner: '3000010', document_date: '2026-09-26', planned_date: '2026-10-05', reference: '', status: 'Open', notes: 'Consignment stock',
    items: [[10, '200000201', 150, 0, ''], [20, '100000101', 1000, 0, ''], [30, '100000102', 1000, 0, '']] },
  { document_number: '4500000105', warehouse: 'WH_RETURN', partner: '1000010', document_date: '2026-09-10', planned_date: '2026-09-18', reference: '', status: 'Cancelled', notes: 'Order cancelled by purchasing',
    items: [[10, '100000201', 800, 0, '']] }
];

const goodsIssues = [
  { document_number: '80000101', warehouse: 'WH_MAIN', partner: '2000010', document_date: '2026-09-18', planned_date: '2026-09-21', reference: 'SO-10004512', status: 'Completed', notes: 'Shipped via road transport',
    items: [[10, '200000101', 12, 12, 'CP2409-01'], [20, '100000101', 400, 400, 'HB2409']] },
  { document_number: '80000102', warehouse: 'WH_MAIN', partner: '2000011', document_date: '2026-09-25', planned_date: '2026-09-29', reference: 'SO-10004533', status: 'In Progress', notes: 'Picking in progress',
    items: [[10, '200000102', 20, 8, 'MS2409-03'], [20, '200000201', 20, 20, ''], [30, '100000301', 200, 0, '']] },
  { document_number: '80000103', warehouse: 'WH_MAIN', partner: '3000010', document_date: '2026-09-27', planned_date: '2026-10-03', reference: 'SO-10004560', status: 'Open', notes: '',
    items: [[10, '100000201', 750, 0, ''], [20, '100000202', 120, 0, '']] },
  { document_number: '80000104', warehouse: 'WH_MAIN', partner: '2000010', document_date: '2026-09-28', planned_date: '2026-10-06', reference: 'SO-10004571', status: 'Open', notes: 'Customer pickup',
    items: [[10, '200000101', 5, 0, ''], [20, '200000102', 5, 0, '']] },
  { document_number: '80000105', warehouse: 'WH_RETURN', partner: '2000011', document_date: '2026-09-12', planned_date: '2026-09-15', reference: 'SO-10004490', status: 'Cancelled', notes: 'Customer cancelled',
    items: [[10, '100000102', 300, 0, '']] }
];

// System stock for cycle counting: [warehouse, resource, product code, batch, quantity]
const stock = [
  ['WH_MAIN', 'BIN-001', '100000101', 'HB2409', 1200],
  ['WH_MAIN', 'BIN-001', '100000102', 'HN2409', 900],
  ['WH_MAIN', 'BIN-001', '100000201', 'MS2409A', 850],
  ['WH_MAIN', 'BIN-001', '200000101', 'CP2409-01', 8],
  ['WH_RETURN', 'BIN-002', '100000102', '', 300],
  ['WH_RETURN', 'BIN-002', '200000102', 'MS2409-03', 4]
];

function run(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) return reject(err);
      resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

function get(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row)));
  });
}

async function idByCode(table, code) {
  const row = await get(`SELECT id FROM ${table} WHERE code = ?`, [code]);
  if (!row) throw new Error(`${table} ${code} not found`);
  return row.id;
}

async function seedOrders(orderType, orders) {
  let created = 0;
  for (const order of orders) {
    const existing = await get('SELECT id FROM orders WHERE order_type = ? AND document_number = ?', [orderType, order.document_number]);
    if (existing) continue;

    const { id: orderId } = await run(
      `INSERT INTO orders (order_type, document_number, warehouse_id, partner_id, document_date, planned_date, reference, status, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [orderType, order.document_number, await idByCode('warehouses', order.warehouse), await idByCode('partners', order.partner),
        order.document_date, order.planned_date, order.reference, order.status, order.notes]
    );

    for (const [itemNumber, productCode, quantity, processed, batch] of order.items) {
      const product = await get('SELECT id, base_uom FROM products WHERE code = ?', [productCode]);
      await run(
        `INSERT INTO order_items (order_id, item_number, product_id, quantity, uom, processed_quantity, batch)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [orderId, itemNumber, product.id, quantity, product.base_uom, processed, batch]
      );
    }
    created += 1;
  }
  return created;
}

(async () => {
  try {
    await initializeDatabase();

    let productCount = 0;
    for (const p of products) {
      const result = await run(
        `INSERT OR IGNORE INTO products (code, name, material_type, base_uom, material_group, description, is_active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [p.code, p.name, p.material_type, p.base_uom, p.material_group, 'Demo data']
      );
      productCount += result.changes;
    }

    let partnerCount = 0;
    for (const p of partners) {
      const result = await run(
        `INSERT OR IGNORE INTO partners (code, name, partner_type, address, city, postal_code, country, phone, email, tax_number, is_active)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        [p.code, p.name, p.partner_type, p.address, p.city, p.postal_code, p.country, p.phone, p.email, p.tax_number]
      );
      partnerCount += result.changes;
    }

    const grCount = await seedOrders('GR', goodsReceipts);
    const giCount = await seedOrders('GI', goodsIssues);

    let stockCount = 0;
    for (const [warehouseCode, resourceCode, productCode, batch, quantity] of stock) {
      const resource = await get(
        'SELECT r.id, r.warehouse_id FROM resources r JOIN warehouses w ON w.id = r.warehouse_id WHERE w.code = ? AND r.code = ?',
        [warehouseCode, resourceCode]
      );
      const product = await get('SELECT id, base_uom FROM products WHERE code = ?', [productCode]);
      if (!resource || !product) {
        console.warn(`Skipping stock ${resourceCode}/${productCode}: location or product not found.`);
        continue;
      }
      const result = await run(
        'INSERT OR IGNORE INTO inventory (warehouse_id, resource_id, product_id, batch, quantity, uom) VALUES (?, ?, ?, ?, ?, ?)',
        [resource.warehouse_id, resource.id, product.id, batch, quantity, product.base_uom]
      );
      stockCount += result.changes;
    }

    console.log(`Added ${productCount} products, ${partnerCount} partners, ${grCount} goods receipts, ${giCount} goods issues, ${stockCount} stock lines.`);
    db.close();
  } catch (error) {
    console.error('Seeding demo data failed:', error.message);
    process.exit(1);
  }
})();
