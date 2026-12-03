const { db, initDatabase } = require('./db');

initDatabase();

// Check if phones already exist
const count = db.prepare('SELECT COUNT(*) as count FROM phones').get();
if (count.count === 0) {
    const defaultSup = db.prepare('SELECT id FROM suppliers LIMIT 1').get().id;

    const samplePhones = [
        {
            id: 'ph_demo_1',
            imei_1: '354892019482910',
            imei_2: '354892019482911',
            serial_number: 'FK2910ML8Q',
            imei_last_4: '2910',
            os_type: 'IOS',
            brand: 'Apple',
            model_name: 'iPhone 15 Pro',
            variant_color: 'Natural Titanium',
            storage_capacity: '128GB',
            ram: '',
            ios_battery_health: 91,
            ios_battery_cycle_count: 210,
            condition_grade: 'GRADE_A',
            screen_condition: 'ORIGINAL',
            shop_location: 'Showcase Counter',
            supplier_id: defaultSup,
            purchase_date: '2026-10-01',
            purchase_cost: 78000,
            target_selling_price: 86500,
            status: 'IN_STOCK'
        },
        {
            id: 'ph_demo_2',
            imei_1: '359182049183819',
            imei_2: '359182049183820',
            serial_number: 'DN3819PX4W',
            imei_last_4: '3819',
            os_type: 'IOS',
            brand: 'Apple',
            model_name: 'iPhone 14',
            variant_color: 'Starlight Blue',
            storage_capacity: '128GB',
            ram: '',
            ios_battery_health: 88,
            ios_battery_cycle_count: 340,
            condition_grade: 'GRADE_A',
            screen_condition: 'ORIGINAL',
            shop_location: 'Drawer 1',
            supplier_id: defaultSup,
            purchase_date: '2026-10-05',
            purchase_cost: 41000,
            target_selling_price: 47500,
            status: 'IN_STOCK'
        },
        {
            id: 'ph_demo_3',
            imei_1: '351984029487742',
            imei_2: '',
            serial_number: 'C37742LL9P',
            imei_last_4: '7742',
            os_type: 'IOS',
            brand: 'Apple',
            model_name: 'iPhone 13',
            variant_color: 'Midnight Black',
            storage_capacity: '128GB',
            ram: '',
            ios_battery_health: 85,
            ios_battery_cycle_count: 420,
            condition_grade: 'GRADE_B',
            screen_condition: 'ORIGINAL',
            shop_location: 'Drawer 1',
            supplier_id: defaultSup,
            purchase_date: '2026-09-10', // Sitting > 25 days -> Dead stock demonstration!
            purchase_cost: 31000,
            target_selling_price: 36000,
            status: 'IN_STOCK'
        },
        {
            id: 'ph_demo_4',
            imei_1: '869284019284019',
            imei_2: '869284019284020',
            serial_number: 'RF8N4019XYZ',
            imei_last_4: '4019',
            os_type: 'ANDROID',
            brand: 'Samsung',
            model_name: 'Galaxy S24 Ultra',
            variant_color: 'Titanium Gray',
            storage_capacity: '256GB',
            ram: '12GB',
            ios_battery_health: null,
            ios_battery_cycle_count: null,
            condition_grade: 'GRADE_A',
            screen_condition: 'ORIGINAL',
            shop_location: 'Showcase Counter',
            supplier_id: defaultSup,
            purchase_date: '2026-10-08',
            purchase_cost: 82000,
            target_selling_price: 92000,
            status: 'IN_STOCK'
        },
        {
            id: 'ph_demo_5',
            imei_1: '862094810295531',
            imei_2: '862094810295532',
            serial_number: 'OP125531ABC',
            imei_last_4: '5531',
            os_type: 'ANDROID',
            brand: 'OnePlus',
            model_name: 'OnePlus 12',
            variant_color: 'Emerald Green',
            storage_capacity: '256GB',
            ram: '16GB',
            ios_battery_health: null,
            ios_battery_cycle_count: null,
            condition_grade: 'GRADE_A',
            screen_condition: 'ORIGINAL',
            shop_location: 'Drawer 2',
            supplier_id: defaultSup,
            purchase_date: '2026-10-10',
            purchase_cost: 43000,
            target_selling_price: 49500,
            status: 'IN_STOCK'
        }
    ];

    const insertStmt = db.prepare(`
        INSERT INTO phones (
            id, imei_1, imei_2, serial_number, imei_last_4,
            os_type, brand, model_name, variant_color, storage_capacity, ram,
            ios_battery_health, ios_battery_cycle_count,
            condition_grade, screen_condition, shop_location,
            supplier_id, purchase_date, purchase_cost, target_selling_price, status
        ) VALUES (
            @id, @imei_1, @imei_2, @serial_number, @imei_last_4,
            @os_type, @brand, @model_name, @variant_color, @storage_capacity, @ram,
            @ios_battery_health, @ios_battery_cycle_count,
            @condition_grade, @screen_condition, @shop_location,
            @supplier_id, @purchase_date, @purchase_cost, @target_selling_price, @status
        )
    `);

    for (const p of samplePhones) {
        insertStmt.run(p);
    }
    console.log(`✓ Seeded ${samplePhones.length} sample phones into Minty Mobiles database.`);
} else {
    console.log(`Database already has ${count.count} phones. Skipping seed.`);
}
