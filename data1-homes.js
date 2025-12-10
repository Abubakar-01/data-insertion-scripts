const { pool, testConnection } = require('./db-config');
const fs = require('fs');
const Papa = require('papaparse');

async function updateTableSchema(client) {
  console.log('\nUpdating table schemas...');
  
  try {
    // Add new columns to agent table if they don't exist
    const agentColumns = [
      { name: 'agent_license', type: 'VARCHAR(200)' },
      { name: 'linkedin', type: 'VARCHAR(500)' },
      { name: 'instagram', type: 'VARCHAR(500)' },
      { name: 'facebook', type: 'VARCHAR(500)' },
      { name: 'twitter', type: 'VARCHAR(500)' },
      { name: 'pinterest', type: 'VARCHAR(500)' }
    ];

    for (const col of agentColumns) {
      try {
        await client.query(`
          ALTER TABLE agent 
          ADD COLUMN IF NOT EXISTS ${col.name} ${col.type}
        `);
        console.log(`  ✓ Added/verified column: agent.${col.name}`);
      } catch (error) {
        console.log(`  - Column agent.${col.name} already exists or error: ${error.message}`);
      }
    }

    console.log('✓ Schema update complete\n');
  } catch (error) {
    console.error('Error updating schema:', error.message);
    throw error;
  }
}

function normalizeValue(value) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  return typeof value === 'string' ? value.trim() : value;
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

async function processOffices(client, data, targetState) {
  console.log(`\nStep 1: Processing offices for state: ${targetState}...`);
  
  // Get all existing offices from target state
  const existingOfficesResult = await client.query(`
    SELECT id, 
           COALESCE(office_name, '') as office_name,
           COALESCE(office_phone, '') as office_phone,
           COALESCE(office_address_1, '') as office_address_1,
           office_state,
           website 
    FROM office 
    WHERE UPPER(office_state) = UPPER($1)
  `, [targetState]);
  
  const existingOfficeMap = new Map();
  for (const row of existingOfficesResult.rows) {
    const officeKey = `${row.office_name}|~|${row.office_phone}|~|${row.office_address_1}`;
    existingOfficeMap.set(officeKey, {
      id: row.id,
      website: row.website
    });
  }
  
  console.log(`  Loaded ${existingOfficeMap.size} existing offices in ${targetState}`);
  
  const officeUpdates = new Map(); // officeKey -> office data
  const newOffices = [];
  let websiteUpdateCount = 0;
  let stateFilteredCount = 0;
  
  for (const row of data) {
    const state = normalizeValue(row['state']);
    
    // Filter by state
    if (!state || state.toUpperCase() !== targetState.toUpperCase()) {
      stateFilteredCount++;
      continue;
    }
    
    const officeName = normalizeValue(row['agency_name']);
    const officePhone = normalizePhoneNumber(normalizeValue(row['agent_phone_number']));
    const officeCity = normalizeValue(row['city']);
    const website = normalizeValue(row['agent_website']);
    
    // Office uniqueness: name + phone + address (null allowed, but combination must be unique)
    const officeKey = `${officeName || ''}|~|${officePhone || ''}|~|${officeCity || ''}`;
    
    const existingOffice = existingOfficeMap.get(officeKey);
    
    if (existingOffice) {
      // Office exists - check if we need to update website
      if (website && !existingOffice.website) {
        if (!officeUpdates.has(officeKey)) {
          officeUpdates.set(officeKey, {
            id: existingOffice.id,
            website: website
          });
          websiteUpdateCount++;
        }
      }
    } else {
      // Office doesn't exist - create new one
      // At least one of: name, phone, or address should exist
      if (officeName || officePhone || officeCity) {
        if (!officeUpdates.has(officeKey)) {
          newOffices.push({
            office_name: officeName,
            office_phone: officePhone,
            office_address_1: officeCity, // Using city as address since no address1 in CSV
            office_city: officeCity,
            office_state: state,
            website: website
          });
          officeUpdates.set(officeKey, { isNew: true });
        }
      }
    }
  }
  
  console.log(`  Filtered out ${stateFilteredCount} records from other states`);
  console.log(`  Found ${newOffices.length} new offices to create`);
  console.log(`  Found ${websiteUpdateCount} offices to update with website`);
  
  // Insert new offices
  let newOfficeCount = 0;
  if (newOffices.length > 0) {
    console.log('\nStep 2: Inserting new offices...');
    const batchSize = 1000;
    
    for (let i = 0; i < newOffices.length; i += batchSize) {
      const batch = newOffices.slice(i, i + batchSize);
      
      const values = [];
      const placeholders = [];
      let paramCount = 1;
      
      batch.forEach((office) => {
        placeholders.push(
          `($${paramCount}, $${paramCount + 1}, $${paramCount + 2}, $${paramCount + 3}, $${paramCount + 4}, $${paramCount + 5})`
        );
        values.push(
          office.office_name,
          office.office_phone,
          office.office_address_1,
          office.office_city,
          office.office_state,
          office.website
        );
        paramCount += 6;
      });
      
      const query = `
        INSERT INTO office (office_name, office_phone, office_address_1, office_city, office_state, website)
        VALUES ${placeholders.join(', ')}
        ON CONFLICT (
          COALESCE(office_name, ''),
          COALESCE(office_phone, ''),
          COALESCE(office_address_1, '')
        ) DO NOTHING
        RETURNING id, office_name, office_phone, office_address_1
      `;
      
      const result = await client.query(query, values);
      newOfficeCount += result.rows.length;
      
      // Update our map with new office IDs
      for (const row of result.rows) {
        const officeKey = `${row.office_name || ''}|~|${row.office_phone || ''}|~|${row.office_address_1 || ''}`;
        existingOfficeMap.set(officeKey, { id: row.id });
      }
      
      console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(newOffices.length / batchSize)} - Inserted: ${result.rows.length}`);
    }
  }
  
  // Update existing offices with websites (batched using unnest - FAST!)
  let updatedWebsiteCount = 0;
  if (websiteUpdateCount > 0) {
    console.log('\nStep 3: Updating office websites...');
    
    const officesToUpdate = [];
    for (const [officeKey, data] of officeUpdates) {
      if (data.id && data.website) {
        officesToUpdate.push({ id: data.id, website: data.website });
      }
    }
    
    if (officesToUpdate.length > 0) {
      const batchSize = 5000;
      let totalUpdated = 0;
      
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
        
        totalUpdated += result.rowCount;
        console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(officesToUpdate.length / batchSize)} - Updated: ${result.rowCount}`);
      }
      
      updatedWebsiteCount = totalUpdated;
      console.log(`  ✓ Updated ${updatedWebsiteCount} office websites total`);
    }
  }
  
  console.log(`✓ Office processing complete: ${newOfficeCount} new, ${updatedWebsiteCount} updated`);
  
  return { existingOfficeMap, newOfficeCount, updatedWebsiteCount };
}

async function processAgents(client, data, officeMap, targetState) {
  console.log('\nStep 4: Processing agents...');
  
  // First, extract all email+phone combinations from CSV
  const csvAgentKeys = new Set();
  for (const row of data) {
    const state = normalizeValue(row['state']);
    if (!state || state.toUpperCase() !== targetState.toUpperCase()) {
      continue;
    }
    
    const email = normalizeValue(row['emails']);
    const cellPhone = normalizePhoneNumber(normalizeValue(row['agent_phone_number']));
    
    // Must have at least one: email OR phone
    if (email || cellPhone) {
      const agentKey = `${email ? email.toLowerCase() : ''}|~|${cellPhone || ''}`;
      csvAgentKeys.add(agentKey);
    }
  }
  
  console.log(`  Found ${csvAgentKeys.size} unique agent identifiers (email+phone) in CSV for ${targetState}`);
  
  // Load existing agents from target state offices only
  console.log('  Loading matching agents from database...');
  const existingAgentMap = new Map();
  
  const existingAgentsResult = await client.query(`
    SELECT a.id, 
           COALESCE(LOWER(a.email), '') as email, 
           COALESCE(a.cell_phone, '') as cell_phone,
           a.agent_license, a.linkedin, a.instagram, 
           a.facebook, a.twitter, a.pinterest
    FROM agent a
    INNER JOIN office o ON a.office_id = o.id
    WHERE UPPER(o.office_state) = UPPER($1)
  `, [targetState]);
  
  for (const row of existingAgentsResult.rows) {
    const agentKey = `${row.email}|~|${row.cell_phone}`;
    existingAgentMap.set(agentKey, row);
  }
  
  console.log(`  Total existing agents loaded: ${existingAgentMap.size}`);
  
  const agentsToInsert = [];
  const agentsToUpdate = [];
  const seenAgents = new Map();
  let skippedNoIdentifier = 0;
  let skippedNoOffice = 0;
  let skippedDuplicate = 0;
  let stateFilteredCount = 0;
  
  for (const row of data) {
    const state = normalizeValue(row['state']);
    
    // Filter by state
    if (!state || state.toUpperCase() !== targetState.toUpperCase()) {
      stateFilteredCount++;
      continue;
    }
    
    const email = normalizeValue(row['emails']);
    const cellPhone = normalizePhoneNumber(normalizeValue(row['agent_phone_number']));
    
    // Must have at least one: email OR phone
    if (!email && !cellPhone) {
      skippedNoIdentifier++;
      continue;
    }
    
    // Agent uniqueness: email + phone combination
    const agentKey = `${email ? email.toLowerCase() : ''}|~|${cellPhone || ''}`;
    
    // Check if agent already exists in database
    const existingAgent = existingAgentMap.get(agentKey);
    
    // Check if we've already seen this agent in current batch
    if (seenAgents.has(agentKey)) {
      skippedDuplicate++;
      continue;
    }
    
    const officeName = normalizeValue(row['agency_name']);
    const officePhone = normalizePhoneNumber(normalizeValue(row['agent_phone_number']));
    const officeCity = normalizeValue(row['city']);
    
    const officeKey = `${officeName || ''}|~|${officePhone || ''}|~|${officeCity || ''}`;
    const officeData = officeMap.get(officeKey);
    
    if (!officeData || !officeData.id) {
      skippedNoOffice++;
      continue;
    }
    
    const agentData = {
      full_name: normalizeValue(row['agent_full_name']),
      email: email,
      first_name: normalizeValue(row['agent_full_name'])?.split(' ')[0] || null,
      last_name: normalizeValue(row['agent_full_name'])?.split(' ').slice(1).join(' ') || null,
      cell_phone: cellPhone,
      office_id: officeData.id,
      agent_license: normalizeValue(row['lisence_number']) || normalizeValue(row['agent_lisence']),
      linkedin: normalizeValue(row['linked_in']),
      instagram: null, // Not in current data
      facebook: normalizeValue(row['facebook']),
      twitter: normalizeValue(row['twitter']),
      pinterest: normalizeValue(row['pinterest'])
    };
    
    if (existingAgent) {
      // Agent exists - prepare update with missing data only
      const updates = {};
      
      if (agentData.agent_license && !existingAgent.agent_license) 
        updates.agent_license = agentData.agent_license;
      if (agentData.linkedin && !existingAgent.linkedin) 
        updates.linkedin = agentData.linkedin;
      if (agentData.facebook && !existingAgent.facebook) 
        updates.facebook = agentData.facebook;
      if (agentData.twitter && !existingAgent.twitter) 
        updates.twitter = agentData.twitter;
      if (agentData.pinterest && !existingAgent.pinterest) 
        updates.pinterest = agentData.pinterest;
      
      if (Object.keys(updates).length > 0) {
        agentsToUpdate.push({
          id: existingAgent.id,
          updates: updates
        });
      }
    } else {
      // New agent
      agentsToInsert.push(agentData);
    }
    
    seenAgents.set(agentKey, true);
  }
  
  console.log(`  Filtered out ${stateFilteredCount} agents from other states`);
  console.log(`  Prepared ${agentsToInsert.length} new agents`);
  console.log(`  Prepared ${agentsToUpdate.length} agents for update`);
  console.log(`  Skipped: ${skippedNoIdentifier} (no email/phone), ${skippedNoOffice} (no office), ${skippedDuplicate} (duplicates)`);
  
  // Insert new agents
  let insertedCount = 0;
  if (agentsToInsert.length > 0) {
    console.log('\nStep 5: Inserting new agents...');
    const batchSize = 1000;
    
    for (let i = 0; i < agentsToInsert.length; i += batchSize) {
      const batch = agentsToInsert.slice(i, i + batchSize);
      
      const values = [];
      const placeholders = [];
      let paramCount = 1;
      
      batch.forEach((agent) => {
        placeholders.push(
          `($${paramCount}, $${paramCount + 1}, $${paramCount + 2}, $${paramCount + 3}, $${paramCount + 4}, $${paramCount + 5}, $${paramCount + 6}, $${paramCount + 7}, $${paramCount + 8}, $${paramCount + 9}, $${paramCount + 10})`
        );
        values.push(
          agent.full_name, agent.email, agent.first_name, agent.last_name,
          agent.cell_phone, agent.office_id, agent.agent_license, agent.linkedin,
          agent.facebook, agent.twitter, agent.pinterest
        );
        paramCount += 11;
      });
      
      const query = `
        INSERT INTO agent (
          full_name, email, first_name, last_name, cell_phone, office_id,
          agent_license, linkedin, facebook, twitter, pinterest
        ) VALUES ${placeholders.join(', ')}
        ON CONFLICT (
          COALESCE(LOWER(email), ''),
          COALESCE(cell_phone, '')
        ) DO NOTHING
      `;
      
      await client.query(query, values);
      insertedCount += batch.length;
      console.log(`  Batch ${Math.floor(i / batchSize) + 1}/${Math.ceil(agentsToInsert.length / batchSize)} - Inserted: ${batch.length}`);
    }
  }
  
  // Update existing agents (batched using unnest - FAST!)
  let updatedCount = 0;
  if (agentsToUpdate.length > 0) {
    console.log('\nStep 6: Updating existing agents...');
    
    // Group updates by which fields need updating
    const updatesByField = {
      agent_license: [],
      linkedin: [],
      facebook: [],
      twitter: [],
      pinterest: []
    };
    
    for (const agent of agentsToUpdate) {
      for (const [field, value] of Object.entries(agent.updates)) {
        updatesByField[field].push({ id: agent.id, value: value });
      }
    }
    
    // Update each field separately using unnest (much faster)
    for (const [field, updates] of Object.entries(updatesByField)) {
      if (updates.length > 0) {
        const ids = updates.map(u => u.id);
        const values = updates.map(u => u.value);
        
        const result = await client.query(`
          UPDATE agent a
          SET ${field} = u.new_value
          FROM (
            SELECT unnest($1::int[]) AS agent_id, 
                   unnest($2::text[]) AS new_value
          ) u
          WHERE a.id = u.agent_id
        `, [ids, values]);
        
        console.log(`  ✓ Updated ${result.rowCount} agents - ${field}`);
        updatedCount += result.rowCount;
      }
    }
    
    console.log(`  ✓ Total agent updates completed: ${agentsToUpdate.length} agents processed`);
  }
  
  console.log(`✓ Agent processing complete: ${insertedCount} new, ${updatedCount} field updates`);
  
  return { insertedCount, updatedCount, skippedNoIdentifier, skippedNoOffice, skippedDuplicate };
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
    
    // Update schema with new columns
    await updateTableSchema(client);
    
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
    console.log(`✓ Parsed ${data.length} records`);
    
    // Process offices first
    const officeStats = await processOffices(client, data, targetState);
    
    // Process agents with office mapping
    const agentStats = await processAgents(client, data, officeStats.existingOfficeMap, targetState);
    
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
    console.log('Part 3 Processing Complete!');
    console.log('========================================');
    console.log(`Target State: ${targetState}`);
    console.log(`Total time: ${minutes}m ${seconds}s`);
    console.log(`Total records processed: ${data.length}`);
    console.log(`\nOffice Statistics:`);
    console.log(`  New offices created: ${officeStats.newOfficeCount}`);
    console.log(`  Websites updated: ${officeStats.updatedWebsiteCount}`);
    console.log(`  Total offices in ${targetState}: ${officeCount.rows[0].count}`);
    console.log(`\nAgent Statistics:`);
    console.log(`  New agents inserted: ${agentStats.insertedCount}`);
    console.log(`  Existing agents updated: ${agentStats.updatedCount}`);
    console.log(`  Skipped (no email/phone): ${agentStats.skippedNoIdentifier}`);
    console.log(`  Skipped (no office): ${agentStats.skippedNoOffice}`);
    console.log(`  Skipped (duplicates): ${agentStats.skippedDuplicate}`);
    console.log(`  Total agents in ${targetState}: ${agentCount.rows[0].count}`);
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
  console.error('Usage: node import-part3-social-updated.js <path-to-csv-file> <state>');
  console.error('Example: node import-part3-social-updated.js social-data.csv FL');
  process.exit(1);
}

console.log(`Starting Part 3 social data import: ${csvFilePath}\n`);
console.log('Configuration:');
console.log(`✓ Target State: ${targetState}`);
console.log('✓ Office uniqueness: name + phone + address (combination)');
console.log('✓ Agent uniqueness: email + phone (combination)');
console.log('✓ Filters all data by target state');
console.log('✓ Creates offices if combination doesn\'t exist');
console.log('✓ Updates office website if missing');
console.log('✓ Adds new agents or updates missing social/license data');
console.log('✓ New fields: agent_license, linkedin, instagram, facebook, twitter, pinterest');
console.log('✓ FAST: unnest batch updates for both offices and agents\n');

processCSV(csvFilePath, targetState)
  .then(() => {
    console.log('Import completed successfully');
    process.exit(0);
  })
  .catch((error) => {
    console.error('Import failed:', error.message);
    process.exit(1);
  });