// Reuse only the compiled statement. Every check must read current bindings
// and rows, including changes made between awaits or rolled back in this transaction.
export function singleRow(sql) {
  const statements = new WeakMap();
  return (db, ...args) => {
    let statement = statements.get(db);
    if (!statement) {
      statement = db.prepare(sql);
      statements.set(db, statement);
    }
    return statement.get(...args);
  };
}
