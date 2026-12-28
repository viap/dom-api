import { mongo, Types } from 'mongoose';
import { randomUUID } from 'node:crypto';
import {
  publishedApplication,
  unownedApplication,
} from '@/applications/application-inbox-policy';
import { messageCollection } from '@/applications/application-delivery-lifecycle';

export async function applyPendingApplicationReply(
  db: mongo.Db,
  id: Types.ObjectId,
) {
  const parents = db.collection<{
    _id: Types.ObjectId;
    visibilityHistory: any[];
    [key: string]: any;
  }>('applications');
  const messages = db.collection(messageCollection);
  let parent = await parents.findOne({ _id: id, ...publishedApplication() });
  if (!parent) return;
  if (!parent.replyOperation) {
    const first = await messages.findOne(
      { applicationId: id, replyEffect: 'pending' },
      {
        sort: { createdAt: 1, _id: 1 },
      },
    );
    if (!first) return;
    parent = await parents.findOneAndUpdate(
      {
        _id: id,
        ...publishedApplication(),
        ...unownedApplication(),
        replyOperation: null,
        deliveryOperation: null,
      },
      {
        $set: {
          replyOperation: {
            key: randomUUID(),
            phase: 'reserved',
            messageId: first._id,
            startedAt: new Date(),
          },
        },
      },
      { returnDocument: 'after' },
    );
    if (!parent) return;
  }
  const marker = parent.replyOperation;
  const message = await messages.findOne({
    _id: marker.messageId,
    applicationId: id,
  });
  if (!message) throw new Error('application_reply_source_missing');
  if (marker.phase === 'reserved' && message.replyEffect === 'pending') {
    const restore = !!parent.trash;
    await parents.updateOne(
      {
        _id: id,
        'replyOperation.key': marker.key,
        'replyOperation.phase': 'reserved',
      },
      [
        {
          $set: {
            replyRevision: { $add: [{ $ifNull: ['$replyRevision', 0] }, 1] },
            'replyOperation.phase': 'applied',
            'replyOperation.visibilityRevision':
              (parent.visibilityRevision ?? 0) + (restore ? 1 : 0),
            ...(restore
              ? {
                  visibilityRevision: {
                    $add: [{ $ifNull: ['$visibilityRevision', 0] }, 1],
                  },
                  trash: '$$REMOVE',
                  visibilityHistory: {
                    $concatArrays: [
                      { $ifNull: ['$visibilityHistory', []] },
                      [
                        {
                          action: 'reply_restore',
                          at: new Date(),
                          by: 'telegram',
                          operationId: String(message._id),
                        },
                      ],
                    ],
                  },
                }
              : {}),
          },
        },
      ],
    );
  }
  parent = await parents.findOne({ _id: id, 'replyOperation.key': marker.key });
  if (!parent) return;
  if (parent.replyOperation.phase === 'applied') {
    await messages.updateOne(
      { _id: message._id, replyEffect: 'pending' },
      {
        $set: {
          replyEffect: 'applied',
          replyGeneration: parent.replyOperation.visibilityRevision,
          notification: {
            state: 'pending',
            visibilityRevision: parent.replyOperation.visibilityRevision,
          },
        },
      },
    );
  }
  const confirmed = await messages.findOne({
    _id: message._id,
    replyEffect: 'applied',
  });
  // Legacy received rows have no phase and must never create a new effect.
  if (confirmed || message.replyEffect === undefined) {
    await parents.updateOne(
      { _id: id, 'replyOperation.key': marker.key },
      {
        $unset: { replyOperation: '' },
      },
    );
  }
}
