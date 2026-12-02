import { BadRequestException } from '@nestjs/common';
import { backupReferenceSchema } from '@runtipi/common/schemas';
import { type } from 'arktype';

export function normalizeBackupReference(input: unknown) {
  const reference = backupReferenceSchema(input);
  if (reference instanceof type.errors) throw new BadRequestException('Invalid backup reference');
  return 'filename' in reference ? { filename: reference.filename, backendId: 'local' } : { filename: reference.id, backendId: reference.backendId };
}
