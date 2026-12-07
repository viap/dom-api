import { mongo } from 'mongoose';
import {
  Snapshot,
  Row,
  Image,
  own,
  technical,
  plain,
  digest,
  bytes,
  requireFact,
} from './course-migration-snapshot';

export type Edit = {
  collection: 'psychologists' | 'therapyrequests';
  id: string;
  key: string;
  fields: Record<string, string>;
  revision?: number;
  revisionType?: string;
};
export type Cases = {
  blocking: Record<string, number>;
  historical: string[];
  runtimeHistorical: string[];
  diagnostics: Record<string, number>;
  counts: Record<string, number>;
  examples: Record<string, string[]>;
};
function validCounter(v: Row) {
  return (
    ['Int32', 'Double', 'Long'].includes(v?._bsontype) &&
    Number.isSafeInteger(Number(v)) &&
    Number(v) >= 0 &&
    Number(v) < Number.MAX_SAFE_INTEGER
  );
}
export function classify(
  data: Snapshot,
  key: string,
  options: { allocate?: boolean; planned?: Edit[]; runtime?: boolean } = {},
) {
  const changes: Edit[] = [];
  const cases: Cases = {
    blocking: {},
    historical: [],
    runtimeHistorical: [],
    diagnostics: {},
    counts: {},
    examples: {},
  };
  const used = new Set<string>();
  const entries = new Map<string, Row[]>(),
    forward = new Map<string, Row[]>(),
    reverse = new Map<string, Row[]>();
  const sessions = new Set<string>(),
    users = new Set<string>(),
    owners = new Map<string, string>();
  const plannedIds = new Map(
    (options.planned ?? [])
      .filter((x) => x.collection === 'psychologists')
      .map((e) => [e.key, e.fields]),
  );
  const pending = new Map<string, Row>();
  const add = (map: Map<string, Row[]>, id: string, row: Row) => {
    if (id) map.set(id, [...(map.get(id) ?? []), row]);
  };
  function issue(code: string, row: Image, contained = false, facts: Row = {}) {
    cases.counts[code] = (cases.counts[code] ?? 0) + 1;
    const examples = cases.examples[code] ?? (cases.examples[code] = []);
    if (examples.length < 10 && !examples.includes(row.key))
      examples.push(row.key);
    if (contained) {
      // A normal edit can change applicant metadata or a pending assignment.
      // Bind each existing anomaly to its request and each surviving meeting
      // to its immutable relationship, so removing a meeting is also safe.
      const factsToBind =
        code === 'PENDING_HAS_LINK' ? facts.sessions : [facts.owner];
      for (const fact of factsToBind)
        cases.runtimeHistorical.push(
          digest(key, bytes({ code, request: row.key, fact })),
        );
      cases.historical.push(
        digest(
          key,
          bytes({
            code,
            key: row.key,
            relationship: Object.fromEntries(
              [
                '_id',
                'psychologist',
                'user',
                'accepted',
                'clientEntryId',
                'acceptancePending',
              ]
                .filter((f) => own(row.doc, f))
                .map((f) => [f, row.doc[f]]),
            ),
            facts,
          }),
        ),
      );
    } else cases.blocking[code] = (cases.blocking[code] ?? 0) + 1;
  }
  const runtime = options.runtime === true;
  // Cutover still rejects every missing reference. At runtime only accept a
  // well-formed reference that can be isolated from published course identity.
  function reference(code: string, row: Image, isolated: boolean) {
    if (!runtime || !isolated) return issue(code, row);
    cases.diagnostics[code] = (cases.diagnostics[code] ?? 0) + 1;
  }
  for (const name of Object.keys(data.rows))
    for (const r of data.rows[name]) {
      if (!(r.doc._id instanceof mongo.ObjectId)) issue('PRIMARY_ID_TYPE', r);
    }
  for (const r of data.rows.users) users.add(technical(r.doc._id));
  for (const r of data.rows.therapyrequests) {
    const d = r.doc,
      id = technical(d.clientEntryId);
    if (id) {
      used.add(id);
      add(reverse, id, d);
    }
    if (own(d, 'courseRevision') && !validCounter(d.courseRevision))
      issue('REVISION_INVALID', r);
    if (own(d, 'acceptancePending') && typeof d.acceptancePending !== 'boolean')
      issue('ACCEPTANCE_INVALID', r);
    if (d.acceptancePending === true) {
      const op = d.acceptance;
      if (
        runtime &&
        plain(op) &&
        technical(op.id) &&
        technical(op.entryId) &&
        technical(op.userId) &&
        technical(op.ownerUserId) &&
        technical(op.owner) &&
        technical(op.owner) === technical(d.psychologist) &&
        ['automatic', 'attach', 'separate'].includes(op.mode) &&
        typeof op.newUser === 'boolean' &&
        validCounter(op.generation) &&
        d.accepted === false &&
        (!own(d, 'clientEntryId') ||
          technical(d.clientEntryId) === technical(op.entryId))
      )
        pending.set(technical(d._id), op);
      else issue('UNFINISHED_ACCEPTANCE', r);
    }
  }
  for (const r of data.rows.therapysessions) {
    const id = technical(r.doc.clientEntryId);
    if (id) used.add(id);
    const ref = technical(r.doc.therapyRequest);
    if (ref) sessions.add(ref);
  }
  for (const r of data.rows.psychologists)
    if (Array.isArray(r.doc.clients))
      for (const card of r.doc.clients) {
        const id = technical(card?.clientEntryId);
        if (id) used.add(id);
      }
  const profilesById = new Map(
    data.rows.psychologists.map((r) => [technical(r.doc._id), r]),
  );
  for (const r of data.rows.psychologists) {
    const p = r.doc,
      id = technical(p._id),
      user = technical(p.user);
    owners.set(id, user);
    if (
      own(p, 'courseVersions') &&
      (!plain(p.courseVersions) ||
        Object.entries(p.courseVersions).some(
          ([k, v]) => !technical(k) || !validCounter(v),
        ))
    )
      issue('PROFILE_GENERATION_INVALID', r);
    if (
      p.courseLocks != null &&
      plain(p.courseLocks) &&
      Object.entries(p.courseLocks).some(
        ([k, v]) => !technical(k) || typeof v !== 'string' || !v,
      )
    )
      issue('PROFILE_RESERVATION', r);
    if (
      runtime &&
      plain(p.manualIntents) &&
      Object.entries(p.manualIntents).some(
        ([k, m]) =>
          !plain(m) ||
          technical(m.client) !== k ||
          technical(m.ownerUser) !== user ||
          !technical(m.entryId) ||
          typeof m.operation !== 'string' ||
          p.courseLocks?.[k] !== m.operation,
      )
    )
      issue('PROFILE_RESERVATION', r);
    if (!user || !users.has(user))
      reference(
        'OWNER_USER_MISSING',
        r,
        !!user && !p.clients?.length && !p.sessionAdmissions?.length,
      );
    if (
      p.courseLocks != null &&
      (!plain(p.courseLocks) || (!runtime && Object.keys(p.courseLocks).length))
    )
      issue('PROFILE_RESERVATION', r);
    if (
      p.manualIntents != null &&
      (!plain(p.manualIntents) ||
        (!runtime && Object.keys(p.manualIntents).length))
    )
      issue('PROFILE_RESERVATION', r);
    if (
      p.sessionAdmissions != null &&
      (!Array.isArray(p.sessionAdmissions) ||
        p.sessionAdmissions.some(
          (m) =>
            !runtime ||
            !plain(m) ||
            !technical(m.id) ||
            technical(m.owner) !== id ||
            !technical(m.client) ||
            !technical(m.entryId),
        ))
    )
      issue('SESSION_ADMISSION_INVALID', r);
    if (
      own(p, 'deletionGeneration') &&
      (!Number.isSafeInteger(Number(p.deletionGeneration)) ||
        Number(p.deletionGeneration) < 0 ||
        !['Int32', 'Long', 'Double'].includes(p.deletionGeneration?._bsontype))
    )
      issue('DELETION_GENERATION_INVALID', r);
    if (!Array.isArray(p.clients)) {
      if (own(p, 'clients') && p.clients !== undefined)
        issue('CLIENTS_INVALID', r);
      continue;
    }
    const fields: Record<string, string> = {};
    for (const [i, card] of p.clients.entries()) {
      if (!plain(card)) {
        issue('ENTRY_INVALID', r);
        continue;
      }
      if (own(card, 'revision') && !validCounter(card.revision))
        issue('ENTRY_REVISION_INVALID', r);
      let eid = technical(card.clientEntryId);
      const client = technical(card.user),
        request = technical(card.therapyRequest);
      if (!client || !users.has(client)) issue('CLIENT_USER_MISSING', r);
      if (card.therapyRequest != null && !request)
        issue('REQUEST_LINK_INVALID', r);
      if (
        (card.status != null &&
          !['active', 'archived'].includes(card.status)) ||
        (own(card, 'history') && !Array.isArray(card.history))
      )
        issue('ENTRY_STATE_INVALID', r);
      if (!eid) {
        if (own(card, 'clientEntryId')) issue('ENTRY_ID_INVALID', r);
        else if (options.allocate || options.planned) {
          const path = 'clients.' + i + '.clientEntryId';
          eid =
            plannedIds.get(r.key)?.[path] ??
            (options.allocate ? new mongo.ObjectId().toHexString() : null);
          requireFact(
            eid && /^[a-f0-9]{24}$/.test(eid) && !used.has(eid),
            'PLANNED_ID_COLLISION',
          );
          used.add(eid);
          fields[path] = eid;
        } else issue('ENTRY_ID_MISSING', r);
      }
      const link = { owner: id, client, request, eid };
      add(entries, eid, link);
      add(forward, request, link);
    }
    if (Object.keys(fields).length)
      changes.push({ collection: 'psychologists', id, key: r.key, fields });
  }
  for (const r of data.rows.therapysessions) {
    const d = r.doc,
      eid = technical(d.clientEntryId);
    if (d.clientEntryId == null) continue;
    const link = entries.get(eid);
    if (
      !eid ||
      link?.length !== 1 ||
      link[0].owner !== technical(d.psychologist) ||
      link[0].client !== technical(d.client) ||
      (d.therapyRequest != null &&
        (!technical(d.therapyRequest) ||
          link[0].request !== technical(d.therapyRequest)))
    )
      issue('SESSION_ENTRY_MISMATCH', r);
  }
  const requestIds = new Set(
    data.rows.therapyrequests.map((r) => technical(r.doc._id)),
  );
  for (const [rid, links] of forward)
    if (!requestIds.has(rid))
      for (const link of links) {
        const p = profilesById.get(link.owner);
        issue('REQUEST_MISSING', p);
      }
  for (const [eid, links] of entries) {
    const p = profilesById.get(links[0].owner);
    if (links.length !== 1) issue('ENTRY_ID_NOT_UNIQUE', p);
    if (
      links.some((l) => !l.request) &&
      reverse.has(eid) &&
      ![...pending.values()].some((op) => op.entryId === eid)
    )
      issue('REVERSE_MISMATCH', p);
  }
  for (const r of data.rows.therapyrequests) {
    const d = r.doc,
      id = technical(d._id),
      owner = technical(d.psychologist);
    if (d.accepted != null && typeof d.accepted !== 'boolean') {
      issue('REQUEST_STATE_INVALID', r);
      continue;
    }
    if (
      (d.status != null &&
        !['pending', 'accepted', 'archived'].includes(d.status)) ||
      (own(d, 'history') && !Array.isArray(d.history))
    ) {
      issue('REQUEST_STATE_INVALID', r);
      continue;
    }
    const links = forward.get(id) ?? [],
      rev = technical(d.clientEntryId);
    if (d.user != null && !users.has(technical(d.user)))
      reference(
        'REQUEST_USER_MISSING',
        r,
        !!technical(d.user) &&
          !links.some((l) => l.client === technical(d.user)),
      );
    if (d.psychologist != null && !owners.has(owner))
      reference(
        'PROFILE_MISSING',
        r,
        !!owner && !links.length && !own(d, 'clientEntryId'),
      );
    if (pending.has(id)) {
      const op = pending.get(id),
        eid = technical(op.entryId),
        target = entries.get(eid) ?? [];
      if (
        (owners.has(owner) &&
          owners.get(owner) !== technical(op.ownerUserId)) ||
        (!owners.has(owner) && (links.length || rev || target.length)) ||
        (!op.newUser &&
          !users.has(technical(op.userId)) &&
          (links.length || target.length)) ||
        sessions.has(id) ||
        links.length > 1 ||
        target.length > 1 ||
        links.some((l) => l.eid !== eid) ||
        target.some(
          (l) =>
            l.client !== technical(op.userId) ||
            l.owner !== owner ||
            (l.request ? l.request !== id : op.mode !== 'attach'),
        ) ||
        (rev && reverse.get(rev)?.length !== 1)
      )
        issue('ACCEPTANCE_INVALID', r);
      continue;
    }
    if (!d.accepted) {
      if (links.length || own(d, 'clientEntryId') || sessions.has(id))
        issue(
          'PENDING_HAS_LINK',
          r,
          !links.length && !own(d, 'clientEntryId') && sessions.has(id),
          {
            owner,
            accepted: d.accepted ?? null,
            sessions: data.rows.therapysessions
              .filter((x) => technical(x.doc.therapyRequest) === id)
              .map((x) => digest(key, bytes(x.doc)))
              .sort(),
          },
        );
      continue;
    }
    if (links.length !== 1) {
      issue(
        links.length ? 'MULTIPLE_REQUEST_LINKS' : 'ACCEPTED_WITHOUT_ENTRY',
        r,
        !links.length &&
          !own(d, 'clientEntryId') &&
          (owners.has(owner) || (runtime && !!owner)),
        { owner, accepted: true },
      );
      continue;
    }
    const [link] = links;
    if (link.owner !== owner) {
      issue('OWNER_MISMATCH', r);
      continue;
    }
    if (
      !link.eid ||
      entries.get(link.eid)?.length !== 1 ||
      !users.has(link.client) ||
      !users.has(owners.get(owner))
    )
      continue;
    if (own(d, 'clientEntryId')) {
      if (!rev || rev !== link.eid || reverse.get(rev)?.length !== 1)
        issue('REVERSE_MISMATCH', r);
      continue;
    }
    if (reverse.has(link.eid)) {
      issue('REVERSE_MISMATCH', r);
      continue;
    }
    const num = d.courseRevision,
      type = num?._bsontype;
    const v = own(d, 'courseRevision') ? Number(num) : 0;
    if (
      own(d, 'courseRevision') &&
      (!['Int32', 'Long', 'Double'].includes(type) ||
        !Number.isSafeInteger(v) ||
        v < 0 ||
        v >= Number.MAX_SAFE_INTEGER ||
        (type === 'Int32' && v === 2147483647))
    ) {
      issue('REVISION_INVALID', r);
      continue;
    }
    if (options.allocate || options.planned)
      changes.push({
        collection: 'therapyrequests',
        id,
        key: r.key,
        fields: { clientEntryId: link.eid },
        revision: v,
        revisionType: type ?? 'absent',
      });
    else issue('REVERSE_MISSING', r);
  }
  cases.historical.sort();
  cases.runtimeHistorical.sort();
  return { changes, cases };
}
