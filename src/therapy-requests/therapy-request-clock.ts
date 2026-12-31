import { Injectable } from '@nestjs/common';
import { mongo } from 'mongoose';
import { ReminderStage } from '@/therapy-requests/therapy-request-assignment';

export const hour = 60 * 60 * 1000;
const deadlines = { first: 72, attention: 168, archive: 720 } as const;
export function assignedThrough(now: Date, phase: keyof typeof deadlines) {
  return new Date(now.getTime() - deadlines[phase] * hour);
}
export const reminderHours = {
  psychologist3: [deadlines.first, deadlines.attention],
  psychologist7: [deadlines.attention, deadlines.archive],
  creator7: [deadlines.attention, deadlines.archive],
} as const;
@Injectable()
export class TherapyRequestClock {
  private clock = () => new Date();
  now() {
    return this.clock();
  }
  setClock(clock: () => Date) {
    this.clock = clock;
  }
  window(row: mongo.Document, stage: ReminderStage, now = this.now()) {
    if (
      !(row.assignedAt instanceof Date) ||
      !Number.isFinite(row.assignedAt.getTime())
    )
      return null;
    const [start, end] = reminderHours[stage];
    const expiresAt = new Date(row.assignedAt.getTime() + end * hour);
    return now.getTime() >= row.assignedAt.getTime() + start * hour &&
      now < expiresAt
      ? expiresAt
      : null;
  }
  expired(row: mongo.Document, now = this.now()) {
    return (
      row.assignedAt instanceof Date &&
      row.assignedAt <= assignedThrough(now, 'archive')
    );
  }
  attention(row: mongo.Document, now = this.now()) {
    return (
      row.assignedAt instanceof Date &&
      row.assignedAt <= assignedThrough(now, 'attention')
    );
  }
}
