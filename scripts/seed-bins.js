// Loads dummy rack bins: racks 001–010 × rows A–E × columns 01–20 (1,000 bins), named by
// concatenating the three, e.g. 001A01. All bins belong to the Bin resource category of the
// warehouse and use that category's resource type.
// Safe to re-run: bins that already exist (same warehouse, category, type and code) are skipped.
// Usage: npm run seed:bins   (uses DB_PATH if set, otherwise data/smart_wms.db)
//        WAREHOUSE=WH_RETURN npm run seed:bins   to seed another warehouse (default WH_MAIN)

const { initializeDatabase, db } = require('../server.js');

const warehouseCode = process.env.WAREHOUSE || 'WH_MAIN';
const racks = Array.from({ length: 10 }, (_, index) => String(index + 1).padStart(3, '0'));
const rows = ['A', 'B', 'C', 'D', 'E'];
const columns = Array.from({ length: 20 }, (_, index) => String(index + 1).padStart(2, '0'));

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

(async () => {
  try {
    await initializeDatabase();

    const warehouse = await get('SELECT id FROM warehouses WHERE code = ?', [warehouseCode]);
    if (!warehouse) throw new Error(`Warehouse ${warehouseCode} not found`);

    const category = await get(
      "SELECT id, resource_type_id FROM resource_categories WHERE warehouse_id = ? AND UPPER(code) = 'BIN'",
      [warehouse.id]
    );
    if (!category) throw new Error(`Resource category BIN not found in ${warehouseCode}`);
    if (!category.resource_type_id) throw new Error(`Resource category BIN in ${warehouseCode} has no resource type`);

    let created = 0;
    await run('BEGIN');
    for (const rack of racks) {
      for (const row of rows) {
        for (const column of columns) {
          const code = `${rack}${row}${column}`;
          const result = await run(
            `INSERT OR IGNORE INTO resources (warehouse_id, resource_category_id, resource_type_id, code, name, description, is_active)
             VALUES (?, ?, ?, ?, ?, ?, 1)`,
            [warehouse.id, category.id, category.resource_type_id, code, code, `Rack ${rack}, row ${row}, column ${column}`]
          );
          created += result.changes;
        }
      }
    }
    await run('COMMIT');

    const total = racks.length * rows.length * columns.length;
    console.log(`Added ${created} bins to ${warehouseCode} (${total - created} already existed).`);
    db.close();
  } catch (error) {
    await run('ROLLBACK').catch(() => {});
    console.error('Seeding bins failed:', error.message);
    process.exit(1);
  }
})();
