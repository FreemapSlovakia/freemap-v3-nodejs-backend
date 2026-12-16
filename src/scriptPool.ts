// Imported before database.ts by scripts run beside the API: its pool opens all
// its connections at once, and a few such use up what the database allows.
process.env['MARIADB_CONNECTION_LIMIT'] = '4';
