export function mongoRuntimeOptions() {
  return {
    dbName: process.env.MONGO_DBNAME,
    user: process.env.MONGO_INITDB_ROOT_USERNAME,
    pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
    serverSelectionTimeoutMS: 5000,
  };
}
