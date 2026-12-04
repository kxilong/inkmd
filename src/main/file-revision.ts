import { createHash } from 'node:crypto'

export const fileRevision = (data: Buffer | string) => createHash('sha256').update(data).digest('hex')
