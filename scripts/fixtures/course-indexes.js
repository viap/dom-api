async function createCourseIndexes(db) {
  const profiles = db.collection('psychologists');
  const requests = db.collection('therapyrequests');
  const collation = { locale: 'en', strength: 2 };
  for (const [collection, key, name] of [
    [profiles, { 'clients.clientEntryId': 1 }, 'course_entry_ci'],
    [profiles, { 'clients.therapyRequest': 1 }, 'course_forward_ci'],
    [requests, { clientEntryId: 1 }, 'course_reverse_ci'],
  ]) {
    await collection.createIndex(key, { name, sparse: true, collation });
  }
  await requests.createIndex(
    { 'acceptance.owner': 1, 'acceptance.userId': 1 },
    { partialFilterExpression: { acceptancePending: true } },
  );
}

module.exports = { createCourseIndexes };
