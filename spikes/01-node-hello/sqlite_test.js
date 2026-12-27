const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec('CREATE TABLE docs(id INTEGER PRIMARY KEY, text TEXT);');
db.exec("CREATE VIRTUAL TABLE docs_fts USING fts5(text, content='docs', content_rowid='id');");
db.exec("CREATE TRIGGER docs_ai AFTER INSERT ON docs BEGIN INSERT INTO docs_fts(rowid, text) VALUES (new.id, new.text); END;");
db.exec("CREATE TRIGGER docs_ad AFTER DELETE ON docs BEGIN INSERT INTO docs_fts(docs_fts, rowid, text) VALUES('delete', old.id, old.text); END;");
db.exec("CREATE TRIGGER docs_au AFTER UPDATE ON docs BEGIN INSERT INTO docs_fts(docs_fts, rowid, text) VALUES('delete', old.id, old.text); INSERT INTO docs_fts(rowid, text) VALUES (new.id, new.text); END;");

const insert = db.prepare('INSERT INTO docs(text) VALUES (?)');
insert.run('hello world');
insert.run('foo bar');
insert.run('hello sqlite');

const query = db.prepare("SELECT d.id, d.text FROM docs_fts f JOIN docs d ON d.id = f.rowid WHERE docs_fts MATCH ? ORDER BY rank");
const rows = query.all('hello');
console.log(JSON.stringify(rows));
db.close();
