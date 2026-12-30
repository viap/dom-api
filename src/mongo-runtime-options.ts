import type { MongoConnectionInput } from '@/events/registration-connection';

export function mongoRuntimeOptions() {
  return {
    dbName: process.env.MONGO_DBNAME,
    user: process.env.MONGO_INITDB_ROOT_USERNAME,
    pass: process.env.MONGO_INITDB_ROOT_PASSWORD,
    serverSelectionTimeoutMS: 5000,
  };
}

// Only bootstrap can select this input, after checking the target and closing
// the preflight client. Never cache readiness across selections.
let preparedLocal: MongoConnectionInput | undefined;

export function selectLocalMongo(input?: MongoConnectionInput) {
  preparedLocal =
    input &&
    Object.freeze({
      uri: input.uri,
      options: Object.freeze({ ...input.options }),
    });
}

export function applicationMongoInput(): MongoConnectionInput {
  return preparedLocal
    ? { uri: preparedLocal.uri, options: { ...preparedLocal.options } }
    : { uri: process.env.MONGO_URL, options: mongoRuntimeOptions() };
}
