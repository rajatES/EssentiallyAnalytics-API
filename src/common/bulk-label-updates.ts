import { BadRequestException } from '@nestjs/common';

export interface BulkLabelUpdate {
  id: number;
  label: string | null;
}

const MAX_UPDATES = 5000;
const MAX_LABEL_LENGTH = 100;

/**
 * Validate the body of a mapping bulk import: `[{ id, <field> }]`, where the
 * field is the label being set (team, sport) and null clears it.
 *
 * Rejects the whole request on any bad entry rather than applying the rest —
 * the user approved one preview, and half of it is not what they approved.
 */
export function parseBulkLabelUpdates(
  raw: unknown,
  field: string,
): BulkLabelUpdate[] {
  if (!Array.isArray(raw)) {
    throw new BadRequestException('updates must be an array');
  }
  if (raw.length > MAX_UPDATES) {
    throw new BadRequestException(
      `Too many updates in one import (max ${MAX_UPDATES})`,
    );
  }

  return raw.map((entry: unknown, i) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const id = Number(record.id);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException(`updates[${i}].id is not a valid id`);
    }
    const value = record[field];
    if (value !== null && value !== undefined && typeof value !== 'string') {
      throw new BadRequestException(`updates[${i}].${field} must be text`);
    }
    const label =
      typeof value === 'string' && value.trim() ? value.trim() : null;
    if (label && label.length > MAX_LABEL_LENGTH) {
      throw new BadRequestException(
        `updates[${i}].${field} is longer than ${MAX_LABEL_LENGTH} characters`,
      );
    }
    return { id, label };
  });
}
