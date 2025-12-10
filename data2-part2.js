const { pool, testConnection } = require('./db-config');
const fs = require('fs');
const Papa = require('papaparse');

function normalizeValue(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  return typeof value === 'string' ? value.trim() : value;
}

function normalizePhoneNumber(phone) {
  if (!phone) return null;
  
  const phoneStr = phone.toString().trim();
  let cleanPhone = phoneStr.replace(/\s*(x|ext\.?|extension)\s*\d+.*$/i, '');
  const digitsOnly = cleanPhone.replace(/\D/g, '');
  
  if (digitsOnly.length === 10) {
    return `${digitsOnly.substring(0, 3)}-${digitsOnly.substring(3, 6)}-${digitsOnly.substring(6, 10)}`;
  }
  if (digitsOnly.length === 11 && digitsOnly[0] === '1') {
    return `${digitsOnly.substring(1, 4)}-${digitsOnly.substring(4, 7)}-${digitsOnly.substring(7, 11)}`;
  }
  
  return cleanPhone.trim() || null;
}

async function processOffices(client, data, targetState) {
  console.log(`\nStep 1: Processing offices for state: ${targetState}...`);
  
  // Load existing offices using the unique combination: name + phone + address
  const existingOfficesResult = await client.query(`
    SELECT id, 
           COALESCE(office_name, '') as office_name,
           COALESCE(office_phone, '') as office_phone,
           COALESCE(office_address_1, '') as office_address_1,
           website
    FROM office
    WHERE UPPER(office_state) = UPPER($1)
  `, [targetState]);
  
  const existingOfficeByKey = new Map();
  
  for (const row of existingOfficesResult.rows) {
    const officeKey = `${row.office_name}|~|${row.office_phone}|~|${row.office_address_1}`;
    existingOfficeByKey.set(officeKey, { id: row.id, website: row.website });
  }
  
  console.log(`  Loaded ${existingOfficeByKey.size} existing offices (by name+phone+address combination)`);
  
  const officeUpdates = new Map();
  const newOffices = [];
  let websiteUpdateCount = 0;
  let phoneNormalized = 0;
  let stateFiltered = 0;
  let matchedOffices = 0;
  
  for (const row of data) {
    const state = normalizeValue(row['State']);
    
    if (state?.toUpperCase() !== targetState.toUpperCase()) {
      stateFiltered++;
      continue;
    }
    
    const rawPhone = normalizeValue(row['Phone_Number']);
    const officePhone = normalizePhoneNumber(rawPhone);
    
    if (rawPhone && rawPhone !== officePhone) {
      phoneNormalized++;
    }
    
    const officeName = normalizeValue(row['Agency_Name']);
    const officeAddress = normalizeValue(row['Address']);
    const website = normalizeValue(row['Website']);
    
    // Create unique key from name + phone + address combination
    const officeKey = `${officeName || ''}|~|${officePhone || ''}|~|${officeAddress || ''}`;
    
    const existingOffice = existingOfficeByKey.get(officeKey);
    
    if (existingOffice) {
      matchedOffices++;
      // Update website if existing office doesn't have one
      if (website && !existingOffice.website) {
        if (!officeUpdates.has(officeKey)) {
          officeUpdates.set(officeKey, { id: existingOffice.id, website: website });
          websiteUpdateCount++;
        }
      }
    } else {
      // New office - check if we haven't already added it in this batch
      if (!officeUpdates.has(officeKey)) {
        newOffices.push({
          office_name: officeName,
          office_address_1: officeAddress,
          office_city: normalizeValue(row['City']),
          office_state: state,
          office_zip: normalizeValue(row['ZIPCode']),
          office_phone: officePhone,
          office_fax: normalizePhoneNumber(normalizeValue(row['Fax_Number'])),
          website: website
        });
        officeUpdates.set(officeKey, { isNew: true });
      }
    }
  }
  
  console.log(`  Filtered: ${stateFiltered} from other states`);
  console.log(`  Matched: ${matchedOffices} existing offices (by name+phone+address)`);
  console.log(`  Found ${newOffices.length} new offices to create`);
  console.log(`  Found ${websiteUpdateCount} offices to update with website`);
  console.log(`  Phone numbers normalized: ${phoneNormalized}`);
  
  let newOfficeCount = 0;
  if (newOffices.length > 0) {
    console.log('\nStep 2: Bulk inserting offices...');
    const batchSize = 100;
    
    for (let i = 0; i < newOffices.length; i += batchSize) {
      const batch = newOffices.slice(i, i + batchSize);
      
      const values = [];
      const placeholders = [];
      let paramCount = 1;
      
      batch.forEach((office) => {
        placeholders.push(
          `($${paramCount}, $${paramCount + 1}, $${paramCount + 2}, $${paramCount + 3}, $${paramCount + 4}, $${paramCount + 5}, $${paramCount + 6}, $${paramCount + 7})`
        );
        values.push(
          office.office_name,
          office.office_address_1,
          office.office_city,
          office.office_state,
          office.office_zip,
          office.office_phone,
          office.office_fax,
          office.website
        );
        paramCount += 8;
      });
      
      const query = `
        INSERT INTO office (
          office_name, office_address_1, office_city, office_state,
          office_zip, office_phone, office_fax, website
        ) VALUES ${placeholders.join(', ')}
        ON CONFLICT (
          COALESCE(office_name, ''),
          COALESCE(office_phone, ''),
          COALESCE(office_address_1, '')
        )
        DO UPDATE SET
          website = COALESCE(office.website, EXCLUDED.website),
          office_city = COALESCE(office.office_city, EXCLUDED.office_city),
          office_state = COALESCE(office.office_state, EXCLUDED.office_state),
          office_zip = COALESCE(office.office_zip, EXCLUDED.office_zip),
          office_fax = COALESCE(office.office_fax, EXCLUDED.office_fax)
        RETURNING id, 
                  COALESCE(office_name, '') as office_name, 
                  COALESCE(office_phone, '') as office_phone, 
                  COALESCE(office_address_1, '') as office_address_1, 
                  (xmax = 0) AS inserted
      `;
      
      const result = await client.query(query, values);
      const inserted = result.rows.filter(r => r.inserted).length;
      newOfficeCount += inserted;
      
      // Update the map with newly created offices
      for (const row of result.rows) {
        const officeKey = `${row.office_name}|~|${row.office_phone}|~|${row.office_address_1}`;
        existingOfficeByKey.set(officeKey, { id: row.id });
      }
      
      console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(newOffices.length / batchSize)} - New: ${inserted}, Updated: ${result.rows.length - inserted}`);
    }
  }
  
  let updatedWebsiteCount = 0;
  if (websiteUpdateCount > 0) {
    console.log('\nStep 3: Updating office websites...');
    
    const officesToUpdate = [];
    for (const [key, data] of officeUpdates) {
      if (data.id && data.website) {
        officesToUpdate.push({ id: data.id, website: data.website });
      }
    }
    
    if (officesToUpdate.length > 0) {
      const batchSize = 5000;
      
      for (let i = 0; i < officesToUpdate.length; i += batchSize) {
        const batch = officesToUpdate.slice(i, i + batchSize);
        const ids = batch.map(o => o.id);
        const websites = batch.map(o => o.website);
        
        const result = await client.query(`
          UPDATE office o
          SET website = u.new_website
          FROM (
            SELECT unnest($1::int[]) AS office_id, 
                   unnest($2::text[]) AS new_website
          ) u
          WHERE o.id = u.office_id 
          AND o.website IS NULL
        `, [ids, websites]);
        
        updatedWebsiteCount += result.rowCount;
        console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(officesToUpdate.length / batchSize)} - Updated: ${result.rowCount}`);
      }
    }
  }
  
  console.log(`✓ Office processing complete: ${newOfficeCount} new, ${updatedWebsiteCount} updated`);
  
  return { existingOfficeByKey, newOfficeCount, updatedWebsiteCount };
}

async function processAgents(client, data, officeMaps, targetState) {
  console.log('\nStep 4: Processing agents...');
  
  const { existingOfficeByKey } = officeMaps;
  
  // Build lookup set of email+phone combinations from CSV
  const csvLookups = new Map();
  for (const row of data) {
    const state = normalizeValue(row['State']);
    if (state?.toUpperCase() !== targetState.toUpperCase()) continue;
    
    const email = normalizeValue(row['email_address']);
    const phone = normalizePhoneNumber(normalizeValue(row['Phone_Number']));
    
    // Create agent key from email + phone combination
    const agentKey = `${email ? email.toLowerCase() : ''}|~|${phone || ''}`;
    csvLookups.set(agentKey, true);
  }
  
  console.log(`  Found ${csvLookups.size} unique email+phone combinations in CSV for ${targetState}`);
  
  // Load existing agents using email + phone combination
  const existingAgentByKey = new Map();
  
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
    existingAgentByKey.set(agentKey, row.id);
  }
  
  console.log(`  Loaded ${existingAgentByKey.size} existing agents (by email+phone combination)`);
  
  const agentsToInsert = [];
  const seenAgents = new Map(); // Track agents we're about to insert
  let skippedNoIdentifier = 0;
  let skippedNoOffice = 0;
  let duplicateCount = 0;
  let stateFiltered = 0;
  
  for (const row of data) {
    const state = normalizeValue(row['State']);
    
    if (state?.toUpperCase() !== targetState.toUpperCase()) {
      stateFiltered++;
      continue;
    }
    
    const email = normalizeValue(row['email_address']);
    const cellPhone = normalizePhoneNumber(normalizeValue(row['Phone_Number']));
    
    // Must have at least one identifier
    if (!email && !cellPhone) {
      skippedNoIdentifier++;
      continue;
    }
    
    // Create unique key from email + phone combination
    const agentKey = `${email ? email.toLowerCase() : ''}|~|${cellPhone || ''}`;
    
    // Check if agent already exists in database
    if (existingAgentByKey.has(agentKey)) {
      duplicateCount++;
      continue;
    }
    
    // Check if we've already seen this agent in current batch
    if (seenAgents.has(agentKey)) {
      duplicateCount++;
      continue;
    }
    
    // Find office using name + phone + address combination
    const officeName = normalizeValue(row['Agency_Name']);
    const officeAddress = normalizeValue(row['Address']);
    const officePhone = normalizePhoneNumber(normalizeValue(row['Phone_Number']));
    
    const officeKey = `${officeName || ''}|~|${officePhone || ''}|~|${officeAddress || ''}`;
    const officeData = existingOfficeByKey.get(officeKey);
    
    if (!officeData || !officeData.id) {
      skippedNoOffice++;
      continue;
    }
    
    agentsToInsert.push({
      full_name: normalizeValue(row['Full_Name']),
      email: email,
      first_name: normalizeValue(row['First_Name']),
      last_name: normalizeValue(row['Last_Name']),
      cell_phone: cellPhone,
      office_id: officeData.id
    });
    
    // Mark this agent combination as seen
    seenAgents.set(agentKey, true);
  }
  
  console.log(`  Filtered: ${stateFiltered} from other states`);
  console.log(`  Prepared ${agentsToInsert.length} new agents`);
  console.log(`  Skipped: ${skippedNoIdentifier} (no email/phone), ${skippedNoOffice} (no office), ${duplicateCount} (duplicates)`);
  
  let insertedCount = 0;
  if (agentsToInsert.length > 0) {
    console.log('\nStep 5: Bulk inserting agents...');
    const batchSize = 500;
    
    // Check if unique index exists to determine if we can use ON CONFLICT
    const indexExists = await client.query(`
      SELECT indexname FROM pg_indexes 
      WHERE tablename = 'agent' AND indexname = 'unique_agent_idx'
    `);
    
    const useOnConflict = indexExists.rows.length > 0;
    
    if (!useOnConflict) {
      console.log('  Note: Using application-level duplicate prevention (no unique index)');
    }
    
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
      
      let query;
      if (useOnConflict) {
        query = `
          INSERT INTO agent (full_name, email, first_name, last_name, cell_phone, office_id)
          VALUES ${placeholders.join(', ')}
          ON CONFLICT (
            COALESCE(LOWER(email), ''),
            COALESCE(cell_phone, '')
          ) DO NOTHING
        `;
      } else {
        query = `
          INSERT INTO agent (full_name, email, first_name, last_name, cell_phone, office_id)
          VALUES ${placeholders.join(', ')}
        `;
      }
      
      await client.query(query, values);
      insertedCount += batch.length;
      console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(agentsToInsert.length / batchSize)} - Inserted: ${batch.length}`);
    }
  }
  
  console.log(`✓ Agent processing complete: ${insertedCount} new`);
  
  return { insertedCount, duplicateCount, skippedNoIdentifier, skippedNoOffice };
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
    await client.query('SET statement_timeout = 0');
    
    console.log('\nReading and parsing CSV file...');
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
    console.log(`✓ Parsed ${data.length} records`);
    
    const officeStats = await processOffices(client, data, targetState);
    const agentStats = await processAgents(client, data, officeStats, targetState);
    
    const totalTime = ((Date.now() - startTime) / 1000).toFixed(2);
    const minutes = Math.floor(totalTime / 60);
    const seconds = (totalTime % 60).toFixed(0);
    
    const officeCount = await client.query('SELECT COUNT(*) FROM office WHERE UPPER(office_state) = UPPER($1)', [targetState]);
    const agentCount = await client.query(`
      SELECT COUNT(*) FROM agent a
      INNER JOIN office o ON a.office_id = o.id
      WHERE UPPER(o.office_state) = UPPER($1)
    `, [targetState]);
    
    console.log('\n========================================');
    console.log('Part 2 Processing Complete!');
    console.log('========================================');
    console.log(`Target State: ${targetState}`);
    console.log(`Total time: ${minutes}m ${seconds}s`);
    console.log(`Total records processed: ${data.length}`);
    console.log(`\nOffice Statistics:`);
    console.log(`  New offices created: ${officeStats.newOfficeCount}`);
    console.log(`  Websites updated: ${officeStats.updatedWebsiteCount}`);
    console.log(`  Offices in ${targetState}: ${officeCount.rows[0].count}`);
    console.log(`\nAgent Statistics:`);
    console.log(`  New agents inserted: ${agentStats.insertedCount}`);
    console.log(`  Duplicates skipped: ${agentStats.duplicateCount}`);
    console.log(`  No email/phone (skipped): ${agentStats.skippedNoIdentifier}`);
    console.log(`  No matching office (skipped): ${agentStats.skippedNoOffice}`);
    console.log(`  Agents in ${targetState}: ${agentCount.rows[0].count}`);
    console.log(`\nPerformance: ${(data.length / totalTime).toFixed(2)} records/sec`);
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
  console.error('Usage: node import-part2-final.js <path-to-csv-file> <state>');
  console.error('Example: node import-part2-final.js data.csv FL');
  process.exit(1);
}

console.log(`Starting Part 2 import: ${csvFilePath}\n`);
console.log('Configuration:');
console.log(`✓ Target State: ${targetState}`);
console.log('✓ Office uniqueness: name + phone + address (combination)');
console.log('✓ Agent uniqueness: email + phone (combination)');
console.log('✓ Phone normalization with extension removal');
console.log('✓ Filters by state');
console.log('✓ ON CONFLICT handling for offices and agents\n');

processCSV(csvFilePath, targetState)
  .then(() => {
    console.log('Import completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Import failed:', error.message);
    process.exit(1);
  });