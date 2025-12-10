const { pool, testConnection } = require('./db-config');
const fs = require('fs');
const Papa = require('papaparse');

async function ensureTables(client) {
  console.log('Ensuring tables exist...');
  await client.query(`
    CREATE TABLE IF NOT EXISTS office (
      id SERIAL PRIMARY KEY,
      office_name VARCHAR(500),
      office_address_1 VARCHAR(500),
      office_address_2 VARCHAR(500),
      office_city VARCHAR(200),
      office_state VARCHAR(100),
      office_zip VARCHAR(50),
      office_county VARCHAR(200),
      office_phone VARCHAR(100),
      office_fax VARCHAR(100),
      association VARCHAR(500),
      website VARCHAR(500),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  
  await client.query(`
    CREATE TABLE IF NOT EXISTS agent (
      id SERIAL PRIMARY KEY,
      full_name VARCHAR(500),
      email VARCHAR(500),
      first_name VARCHAR(200),
      last_name VARCHAR(200),
      cell_phone VARCHAR(100),
      office_id INTEGER,
      agent_license VARCHAR(200),
      linkedin VARCHAR(500),
      instagram VARCHAR(500),
      facebook VARCHAR(500),
      twitter VARCHAR(500),
      pinterest VARCHAR(500),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  
  console.log('✓ Tables ensured');
}

async function ensureIndexes(client) {
  console.log('Ensuring indexes exist...');
  
  try {
    // Office unique index
    const officeIndexCheck = await client.query(`
      SELECT indexname FROM pg_indexes 
      WHERE tablename = 'office' AND indexname = 'unique_office_idx'
    `);
    
    if (officeIndexCheck.rows.length === 0) {
      await client.query(`
        CREATE UNIQUE INDEX unique_office_idx ON office (
          COALESCE(office_name, ''),
          COALESCE(office_phone, ''),
          COALESCE(office_address_1, '')
        )
      `);
      console.log('  ✓ Created unique_office_idx');
    } else {
      console.log('  ✓ unique_office_idx already exists');
    }
    
    // Agent unique index (email + phone combination)
    const agentUniqueIndexCheck = await client.query(`
      SELECT indexname FROM pg_indexes 
      WHERE tablename = 'agent' AND indexname = 'unique_agent_idx'
    `);
    
    if (agentUniqueIndexCheck.rows.length === 0) {
      await client.query(`
        CREATE UNIQUE INDEX unique_agent_idx ON agent (
          COALESCE(LOWER(email), ''),
          COALESCE(cell_phone, '')
        )
      `);
      console.log('  ✓ Created unique_agent_idx (email + phone combination)');
    } else {
      console.log('  ✓ unique_agent_idx already exists');
    }
    
    // Agent office_id index
    const agentOfficeIndexCheck = await client.query(`
      SELECT indexname FROM pg_indexes 
      WHERE tablename = 'agent' AND indexname = 'idx_agent_office_id'
    `);
    
    if (agentOfficeIndexCheck.rows.length === 0) {
      await client.query(`
        CREATE INDEX idx_agent_office_id ON agent(office_id)
      `);
      console.log('  ✓ Created idx_agent_office_id');
    } else {
      console.log('  ✓ idx_agent_office_id already exists');
    }
    
    // Foreign key constraint
    const fkCheck = await client.query(`
      SELECT constraint_name 
      FROM information_schema.table_constraints 
      WHERE table_name = 'agent' 
      AND constraint_type = 'FOREIGN KEY' 
      AND constraint_name = 'fk_agent_office'
    `);
    
    if (fkCheck.rows.length === 0) {
      await client.query(`
        ALTER TABLE agent 
        ADD CONSTRAINT fk_agent_office 
        FOREIGN KEY (office_id) REFERENCES office(id) ON DELETE SET NULL
      `);
      console.log('  ✓ Created foreign key fk_agent_office');
    } else {
      console.log('  ✓ Foreign key fk_agent_office already exists');
    }
    
  } catch (error) {
    console.error('Error creating indexes:', error.message);
  }
  
  console.log('✓ Indexes ensured');
}

function normalizeValue(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  const trimmed = typeof value === 'string' ? value.trim() : value;
  return trimmed;
}

function normalizePhoneNumber(phone) {
  if (!phone) return null;
  
  const phoneStr = phone.toString().trim();
  const phonePattern = /(?:1)?\(?(\d{3})\)?[\s.-]?(\d{3})[\s.-]?(\d{4})/;
  const match = phoneStr.match(phonePattern);
  
  if (match) {
    return `${match[1]}-${match[2]}-${match[3]}`;
  }
  
  const digitsOnly = phoneStr.replace(/\D/g, '');
  if (digitsOnly.length === 10) {
    return `${digitsOnly.substring(0, 3)}-${digitsOnly.substring(3, 6)}-${digitsOnly.substring(6, 10)}`;
  }
  if (digitsOnly.length === 11 && digitsOnly[0] === '1') {
    return `${digitsOnly.substring(1, 4)}-${digitsOnly.substring(4, 7)}-${digitsOnly.substring(7, 11)}`;
  }
  
  return null;
}

async function bulkInsertOffices(client, data, targetState) {
  console.log(`Step 1: Extracting unique offices from CSV for state: ${targetState}...`);
  
  const officeMap = new Map();
  let filteredCount = 0;
  
  for (const row of data) {
    const officeState = normalizeValue(row['Office State']);
    
    if (officeState?.toUpperCase() !== targetState.toUpperCase()) {
      filteredCount++;
      continue;
    }
    
    const officeName = normalizeValue(row['Office Name']);
    const officePhone = normalizePhoneNumber(normalizeValue(row['Office Phone']));
    const officeAddress = normalizeValue(row['Office Address1']);
    
    const officeKey = `${officeName || ''}|~|${officePhone || ''}|~|${officeAddress || ''}`;
    
    if (!officeMap.has(officeKey)) {
      officeMap.set(officeKey, {
        office_name: officeName,
        office_address_1: officeAddress,
        office_address_2: normalizeValue(row['Office Address2']),
        office_city: normalizeValue(row['Office City']),
        office_state: officeState,
        office_zip: normalizeValue(row['Office Zip']),
        office_county: normalizeValue(row['Office County']),
        office_phone: officePhone,
        office_fax: normalizePhoneNumber(normalizeValue(row['Office Fax'])),
        association: normalizeValue(row['Association'])
      });
    }
  }
  
  console.log(`Filtered out ${filteredCount} offices from other states`);
  console.log(`Found ${officeMap.size} unique offices in ${targetState}`);
  console.log('Step 2: Inserting offices (skipping duplicates)...');
  
  const offices = Array.from(officeMap.values());
  const batchSize = 1000;
  let insertedCount = 0;
  let skippedCount = 0;
  
  for (let i = 0; i < offices.length; i += batchSize) {
    const batch = offices.slice(i, i + batchSize);
    
    const values = [];
    const placeholders = [];
    let paramCount = 1;
    
    batch.forEach((office) => {
      placeholders.push(
        `($${paramCount}, $${paramCount + 1}, $${paramCount + 2}, $${paramCount + 3}, $${paramCount + 4}, $${paramCount + 5}, $${paramCount + 6}, $${paramCount + 7}, $${paramCount + 8}, $${paramCount + 9})`
      );
      values.push(
        office.office_name,
        office.office_address_1,
        office.office_address_2,
        office.office_city,
        office.office_state,
        office.office_zip,
        office.office_county,
        office.office_phone,
        office.office_fax,
        office.association
      );
      paramCount += 10;
    });
    
    const query = `
      INSERT INTO office (
        office_name, office_address_1, office_address_2, office_city,
        office_state, office_zip, office_county, office_phone,
        office_fax, association
      ) VALUES ${placeholders.join(', ')}
      ON CONFLICT (
        COALESCE(office_name, ''),
        COALESCE(office_phone, ''),
        COALESCE(office_address_1, '')
      ) DO NOTHING
      RETURNING id
    `;
    
    try {
      const result = await client.query(query, values);
      insertedCount += result.rows.length;
      skippedCount += batch.length - result.rows.length;
      console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(offices.length / batchSize)} - Inserted: ${result.rows.length}, Skipped: ${batch.length - result.rows.length}`);
    } catch (error) {
      console.error(`Error in batch ${Math.floor(i / batchSize) + 1}:`, error.message);
      
      console.log('  Retrying batch row by row...');
      for (let j = 0; j < batch.length; j++) {
        const office = batch[j];
        try {
          const result = await client.query(`
            INSERT INTO office (
              office_name, office_address_1, office_address_2, office_city,
              office_state, office_zip, office_county, office_phone,
              office_fax, association
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ON CONFLICT (
              COALESCE(office_name, ''),
              COALESCE(office_phone, ''),
              COALESCE(office_address_1, '')
            ) DO NOTHING
            RETURNING id
          `, [
            office.office_name,
            office.office_address_1,
            office.office_address_2,
            office.office_city,
            office.office_state,
            office.office_zip,
            office.office_county,
            office.office_phone,
            office.office_fax,
            office.association
          ]);
          
          if (result.rows.length > 0) {
            insertedCount++;
          } else {
            skippedCount++;
          }
        } catch (rowError) {
          console.error(`  Failed office record:`, office);
          console.error(`  Error: ${rowError.message}`);
          skippedCount++;
        }
      }
    }
  }
  
  console.log(`✓ Offices processed: ${insertedCount} inserted, ${skippedCount} skipped (duplicates)`);
}

async function bulkInsertAgents(client, data, targetState) {
  console.log('Step 3: Creating office lookup map...');
  
  const officeIdMap = new Map();
  const officesResult = await client.query(`
    SELECT id, 
           COALESCE(office_name, '') as office_name,
           COALESCE(office_phone, '') as office_phone,
           COALESCE(office_address_1, '') as office_address_1,
           office_state
    FROM office
    WHERE UPPER(office_state) = UPPER($1)
  `, [targetState]);
  
  for (const office of officesResult.rows) {
    const key = `${office.office_name}|~|${office.office_phone}|~|${office.office_address_1}`;
    officeIdMap.set(key, office.id);
  }
  
  console.log(`Loaded ${officeIdMap.size} office mappings for ${targetState}`);
  console.log('Step 4: Loading existing agents...');
  
  // Use combination of email + phone as unique identifier
  const existingAgentByEmailPhone = new Map();
  
  const existingAgentsResult = await client.query(`
    SELECT a.id, 
           COALESCE(LOWER(a.email), '') as email, 
           COALESCE(a.cell_phone, '') as cell_phone
    FROM agent a
    INNER JOIN office o ON a.office_id = o.id
    WHERE UPPER(o.office_state) = UPPER($1)
  `, [targetState]);
  
  for (const row of existingAgentsResult.rows) {
    const agentKey = `${row.email}|~|${row.cell_phone}`;
    existingAgentByEmailPhone.set(agentKey, row.id);
  }
  
  console.log(`Found ${existingAgentByEmailPhone.size} existing agents (by email+phone combination)`);
  
  console.log('Step 5: Preparing agents for bulk insert...');
  
  const agentsToInsert = [];
  const seenAgents = new Map(); // Track agents we're about to insert
  let noIdentifierCount = 0;
  let noOfficeCount = 0;
  let duplicateCount = 0;
  let stateFilteredCount = 0;
  
  for (const row of data) {
    const officeState = normalizeValue(row['Office State']);
    
    if (officeState?.toUpperCase() !== targetState.toUpperCase()) {
      stateFilteredCount++;
      continue;
    }
    
    const email = normalizeValue(row['Email']);
    const cellPhone = normalizePhoneNumber(normalizeValue(row['Cell Phone']));
    
    // Must have at least one identifier
    if (!email && !cellPhone) {
      noIdentifierCount++;
      continue;
    }
    
    // Create unique key from email + phone combination
    const agentKey = `${email ? email.toLowerCase() : ''}|~|${cellPhone || ''}`;
    
    // Check if agent already exists in database
    if (existingAgentByEmailPhone.has(agentKey)) {
      duplicateCount++;
      continue;
    }
    
    // Check if we've already seen this agent in current batch
    if (seenAgents.has(agentKey)) {
      duplicateCount++;
      continue;
    }
    
    const officeName = normalizeValue(row['Office Name']);
    const officePhone = normalizePhoneNumber(normalizeValue(row['Office Phone']));
    const officeAddress = normalizeValue(row['Office Address1']);
    
    const officeKey = `${officeName || ''}|~|${officePhone || ''}|~|${officeAddress || ''}`;
    const officeId = officeIdMap.get(officeKey);
    
    if (!officeId) {
      noOfficeCount++;
      continue;
    }
    
    agentsToInsert.push({
      full_name: normalizeValue(row['Full Name']),
      email: email,
      first_name: normalizeValue(row['First Name']),
      last_name: normalizeValue(row['Last Name']),
      cell_phone: cellPhone,
      office_id: officeId
    });
    
    // Mark this agent combination as seen
    seenAgents.set(agentKey, true);
  }
  
  console.log(`Prepared ${agentsToInsert.length} new agents for insert`);
  console.log(`  Skipped: ${noIdentifierCount} (no email/phone), ${noOfficeCount} (no office), ${duplicateCount} (duplicates), ${stateFilteredCount} (other states)`);
  console.log('Step 6: Bulk inserting agents...');
  
  const batchSize = 1000;
  let insertedCount = 0;
  
  for (let i = 0; i < agentsToInsert.length; i += batchSize) {
    const batch = agentsToInsert.slice(i, i + batchSize);
    
    const values = [];
    const placeholders = [];
    let paramCount = 1;
    
    batch.forEach((agent) => {
      placeholders.push(
        `($${paramCount}, $${paramCount + 1}, $${paramCount + 2}, $${paramCount + 3}, $${paramCount + 4}, $${paramCount + 5})`
      );
      values.push(
        agent.full_name,
        agent.email,
        agent.first_name,
        agent.last_name,
        agent.cell_phone,
        agent.office_id
      );
      paramCount += 6;
    });
    
    const query = `
      INSERT INTO agent (full_name, email, first_name, last_name, cell_phone, office_id)
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (
        COALESCE(LOWER(email), ''),
        COALESCE(cell_phone, '')
      ) DO NOTHING
    `;
    
    await client.query(query, values);
    insertedCount += batch.length;
    console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(agentsToInsert.length / batchSize)} - Inserted: ${batch.length}`);
  }
  
  console.log(`✓ Agents inserted: ${insertedCount}`);
}

async function processCSV(filePath, targetState) {
  let client;
  const startTime = Date.now();
  
  try {
    const connected = await testConnection();
    if (!connected) {
      console.error('\nDatabase connection failed. Exiting...\n');
      process.exit(1);
    }
    
    client = await pool.connect();
    
    await ensureTables(client);
    await ensureIndexes(client);
    
    console.log('Reading and parsing CSV file...');
    if (!fs.existsSync(filePath)) {
      throw new Error(`File not found: ${filePath}`);
    }
    
    const fileContent = fs.readFileSync(filePath, 'utf8');
    
    const parseResult = Papa.parse(fileContent, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (header) => header.trim(),
      dynamicTyping: false
    });
    
    const data = parseResult.data;
    console.log(`✓ Parsed ${data.length} records\n`);
    
    await bulkInsertOffices(client, data, targetState);
    await bulkInsertAgents(client, data, targetState);
    
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(2);
    
    const officeCount = await client.query('SELECT COUNT(*) FROM office WHERE UPPER(office_state) = UPPER($1)', [targetState]);
    const agentCount = await client.query(`
      SELECT COUNT(*) FROM agent a
      INNER JOIN office o ON a.office_id = o.id
      WHERE UPPER(o.office_state) = UPPER($1)
    `, [targetState]);
    
    console.log('\n========================================');
    console.log('Part 1 Processing Complete!');
    console.log('========================================');
    console.log(`Target State: ${targetState}`);
    console.log(`Total time: ${totalTime} seconds`);
    console.log(`Total records processed: ${data.length}`);
    console.log(`Offices in ${targetState}: ${officeCount.rows[0].count}`);
    console.log(`Agents in ${targetState}: ${agentCount.rows[0].count}`);
    console.log(`Average rate: ${(data.length / totalTime).toFixed(2)} records/sec`);
    console.log('========================================\n');
    
  } catch (error) {
    console.error('Fatal error:', error.message);
    console.error('Stack:', error.stack);
    throw error;
  } finally {
    if (client) {
      client.release();
    }
    await pool.end();
  }
}

process.on('unhandledRejection', (error) => {
  console.error('Unhandled rejection:', error);
  process.exit(1);
});

const csvFilePath = process.argv[2];
const targetState = process.argv[3];

if (!csvFilePath || !targetState) {
  console.error('Usage: node import-part1-safe.js <path-to-csv-file> <state>');
  console.error('Example: node import-part1-safe.js data.csv FL');
  process.exit(1);
}

console.log(`Starting Part 1 SAFE import from: ${csvFilePath}\n`);
console.log('Configuration:');
console.log(`✓ Target State: ${targetState}`);
console.log('✓ Creates tables IF NOT EXISTS (preserves existing data)');
console.log('✓ Creates indexes IF NOT EXISTS');
console.log('✓ Office uniqueness: name + phone + address');
console.log('✓ Agent uniqueness: email + phone (combination)');
console.log('✓ Filters offices by state');
console.log('✓ Only processes agents in target state offices');
console.log('✓ Safe for running multiple times\n');

processCSV(csvFilePath, targetState)
  .then(() => {
    console.log('Import completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Import failed:', error.message);
    process.exit(1);
  });