/**
 * Every test process writes ticket-recall memories to its own temporary Honeykeep database, never the live one.
 * `DSH_HONEYKEEP_MEMORY_MODULE` stays the caller's choice; only the database path is forced here.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = mkdtempSync(join(tmpdir(), 'dsh-honeykeep-test-'))
process.env.HONEYKEEP_DB = join(directory, 'memory.db')
process.once('exit', () => { try { rmSync(directory, { recursive: true, force: true }) } catch { /* best effort */ } })
