import { join, resolve } from 'node:path'

export const root = resolve(import.meta.dirname, '..')
export const defaultHome = join(root, '.data')
export const persona = join(root, 'NERUKO.md')
