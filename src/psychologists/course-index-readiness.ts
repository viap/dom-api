import { mongo } from 'mongoose';
import { requireFact } from './course-migration-snapshot';
import { idCollation } from './course-records';

const lookupCollation = {
  ...idCollation,
  caseLevel: false,
  caseFirst: 'off',
  numericOrdering: false,
  alternate: 'non-ignorable',
  maxVariable: 'punct',
  normalization: false,
  backwards: false,
};

const requiredIndexes = [
  {
    collection: 'psychologists',
    name: 'course_entry_ci',
    key: { 'clients.clientEntryId': 1 },
    lookup: true,
  },
  {
    collection: 'psychologists',
    name: 'course_forward_ci',
    key: { 'clients.therapyRequest': 1 },
    lookup: true,
  },
  {
    collection: 'therapyrequests',
    name: 'course_reverse_ci',
    key: { clientEntryId: 1 },
    lookup: true,
  },
  {
    collection: 'therapyrequests',
    name: 'acceptance.owner_1_acceptance.userId_1',
    key: { 'acceptance.owner': 1, 'acceptance.userId': 1 },
    lookup: false,
  },
] as const;

export function isCourseIndex(collection: string, name: string) {
  return requiredIndexes.some(
    (index) => index.collection === collection && index.name === name,
  );
}

export async function verifyCourseIndexes(db: mongo.Db) {
  for (const definition of requiredIndexes) {
    const indexes = await db.collection(definition.collection).indexes();
    const index = indexes.find(({ name }) => name === definition.name);
    requireFact(
      index &&
        JSON.stringify(index.key) === JSON.stringify(definition.key) &&
        !index.unique &&
        !index.hidden &&
        !index.prepareUnique &&
        index.expireAfterSeconds === undefined,
      'COURSE_INDEX_INVALID:' + definition.name,
    );
    if (definition.lookup) {
      requireFact(
        index.sparse === true &&
          !index.partialFilterExpression &&
          Object.entries(lookupCollation).every(
            ([name, value]) => index.collation?.[name] === value,
          ),
        'COURSE_INDEX_INVALID:' + definition.name,
      );
    } else {
      requireFact(
        !index.sparse &&
          !index.collation &&
          JSON.stringify(index.partialFilterExpression) ===
            JSON.stringify({ acceptancePending: true }),
        'COURSE_INDEX_INVALID:' + definition.name,
      );
    }
  }
}
