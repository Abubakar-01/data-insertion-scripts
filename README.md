# Data Insertion Scripts

This project contains scripts for inserting data from CSV files into a PostgreSQL database.

## Configuration

### Environment Variables

The database configuration is now centralized using environment variables. Create a `.env` file in the root directory with the following structure:

```bash
# Database Configuration
DB_HOST=your-database-host
DB_PORT=5432
DB_USER=your-username
DB_PASSWORD=your-password
DB_NAME=your-database-name

# Connection Pool Settings
DB_MAX_CONNECTIONS=20
DB_IDLE_TIMEOUT=30000
DB_CONNECTION_TIMEOUT=20000
DB_QUERY_TIMEOUT=600000
DB_STATEMENT_TIMEOUT=600000
DB_KEEP_ALIVE=true
DB_KEEP_ALIVE_INITIAL_DELAY=10000
DB_SSL_REJECT_UNAUTHORIZED=false
```

Use the `.env.example` file as a template.

### Database Configuration Module

The `db-config.js` file contains the centralized database configuration that:
- Loads environment variables from the `.env` file
- Creates a PostgreSQL connection pool
- Exports the pool and utility functions for use in other scripts

## Installation

1. Install dependencies:
```bash
npm install
```

2. Copy the environment variables template:
```bash
cp .env.example .env
```

3. Update the `.env` file with your actual database credentials.

## Usage

All scripts now use the centralized database configuration:

- `data1-homes.js` - Processes Homes.com data
- `data1-realtor.js` - Processes Realtor.com data  
- `data1-remax.js` - Processes Remax.com data
- `data2-part1.js` - Processes data2 part 1
- `data2-part2.js` - Processes data2 part 2

## Security

- The `.env` file is included in `.gitignore` to prevent committing sensitive credentials
- Database passwords and connection strings are stored as environment variables
- Use the `.env.example` file to share the configuration structure without exposing credentials

## Dependencies

- `pg` - PostgreSQL client for Node.js
- `papaparse` - CSV parsing library
- `dotenv` - Environment variable loader