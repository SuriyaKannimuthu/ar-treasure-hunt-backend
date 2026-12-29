import { loadConfig } from '../config.ts';
import { Database } from './database.ts';

const db = new Database(loadConfig().DATABASE_PATH);
const applied = db.migrate();
db.close();
console.log(applied.length ? `Applied: ${applied.join(', ')}` : 'Database is up to date');
