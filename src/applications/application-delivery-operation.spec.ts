import { hostname } from 'node:os';
import { mongo, Types } from 'mongoose';
import { ConflictException, Logger } from '@nestjs/common';
import {
  runDeliveryOperation,
  recoverDeliveryOperations,
} from '@/applications/application-delivery-operation';

describe('Полный проход восстановления доставок', () => {
  it.each([false, true])(
    'Закрывает курсор и обрабатывает строку после 100 пропусков; ошибка строки=%s',
    async (fail) => {
      const rows = Array.from({ length: 102 }, (_, index) => ({
        _id: new Types.ObjectId(),
        deliveryOperation: {
          key: String(index),
          kind: 'test',
          uncertain: false,
          owner: {
            host: index < 100 ? 'other' : hostname(),
            pid: process.pid,
            instance: 'previous',
            startedAt: new Date(0),
          },
        },
      }));
      const cursor = {
        sort() {
          return this;
        },
        batchSize() {
          return this;
        },
        async *[Symbol.asyncIterator]() {
          yield* rows;
        },
        close: jest.fn(async () => undefined),
      };
      const updateOne = jest.fn(async () => ({ matchedCount: 1 }));
      const recover = jest.fn(async (row) => {
        if (fail && row === rows[100]) throw new Error('synthetic');
      });
      await recoverDeliveryOperations(
        { collection: () => ({ find: () => cursor, updateOne }) } as any,
        ['test'],
        recover,
      );
      expect(recover).toHaveBeenCalledTimes(2);
      expect(recover).toHaveBeenLastCalledWith(rows[101], expect.any(Object));
      expect(cursor.close).toHaveBeenCalledTimes(1);
    },
  );
  it('Закрывает курсор при отказе чтения', async () => {
    const cursor = {
      sort() {
        return this;
      },
      batchSize() {
        return this;
      },
      async *[Symbol.asyncIterator]() {
        yield* [];
        throw new Error('synthetic');
      },
      close: jest.fn(async () => undefined),
    };
    await expect(
      recoverDeliveryOperations(
        { collection: () => ({ find: () => cursor }) } as any,
        ['test'],
        jest.fn(),
      ),
    ).rejects.toThrow('synthetic');
    expect(cursor.close).toHaveBeenCalledTimes(1);
  });
});

describe('Delivery operation errors', () => {
  it.each([new ConflictException('busy'), new Error('original')])(
    'returns the original error if release also fails: %s',
    async (original) => {
      const updateOne = jest
        .fn()
        .mockResolvedValueOnce({ matchedCount: 1 })
        .mockRejectedValueOnce(new Error('private driver details'));
      const db = { collection: () => ({ updateOne }) } as unknown as mongo.Db;
      const log = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      try {
        await expect(
          runDeliveryOperation(
            db,
            new Types.ObjectId(),
            'test',
            {},
            async () => {
              throw original;
            },
          ),
        ).rejects.toBe(original);
        expect(updateOne).toHaveBeenCalledTimes(2);
        expect(log).toHaveBeenCalledWith('delivery_recovery_release_failed');
      } finally {
        log.mockRestore();
      }
    },
  );
  it.each([
    new mongo.MongoWriteConcernError({
      ok: 1,
      writeConcernError: { code: 64, errmsg: 'late acknowledgement' },
    }),
    Object.assign(new Error(), { writeConcernErrors: [{ code: 64 }] }),
    new mongo.MongoNetworkError('network'),
  ])('keeps the original uncertain fence on %s', async (original) => {
    const updateOne = jest.fn().mockResolvedValue({ matchedCount: 1 });
    const db = { collection: () => ({ updateOne }) } as unknown as mongo.Db;
    await expect(
      runDeliveryOperation(db, new Types.ObjectId(), 'test', {}, async () => {
        throw original;
      }),
    ).rejects.toBe(original);
    expect(updateOne).toHaveBeenCalledTimes(1);
    expect(updateOne.mock.calls[0][1].$set.deliveryOperation.uncertain).toBe(
      true,
    );
  });
});
