import type { Evidence } from './types.ts'
import { readFileSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { gunzipSync, gzipSync } from 'node:zlib'
import { Ledger, openRepository, sha1 } from './ledger.ts'

const FORMAT = 'agt-evidence-bundle'

interface Bundle {
  format: typeof FORMAT
  version: 1
  producer: string
  createdAt: string
  records: Evidence[]
  /** Previous module sources by hash, so the importer can explain and judge changes. */
  blobs: Record<string, string>
  /**
   * Per project, the files global setup evaluated (an environment input). A ledger that has never run
   * a global setup cannot compute the environment these proofs were recorded in without them.
   */
  globalSetupInputs?: Record<string, string[]>
}

/** Project name to relative file paths, nothing else. */
function setupInputs(value: unknown): Record<string, string[]> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return
  }
  const out: Record<string, string[]> = {}
  for (const [project, files] of Object.entries(value)) {
    if (
      !Array.isArray(files) ||
      !files.every((file) => typeof file === 'string' && file.length > 0 && file.length <= 500)
    ) {
      return
    }
    out[project] = files
  }
  return out
}

/**
 * Packs every passing, settled proof this ledger holds (latest and alternates) with the sources they
 * were earned on. A bundle is addressed by its content; it carries claims, not trust.
 */
export function exportBundle(
  cwd: string,
  output: string,
  producer = hostname(),
): { records: number } {
  const { bytes, records } = packBundle(cwd, producer)
  writeFileSync(output, bytes)
  return { records }
}

/** The gzip bytes of a bundle of this ledger's passing proofs. */
export function packBundle(cwd: string, producer = hostname()): { bytes: Buffer; records: number } {
  const ledger = new Ledger(openRepository(cwd).store)
  const records = [...ledger.readAll(), ...ledger.allAlternates()]
    .filter((record) => record.outcome === 'passed' && !record.pending && !record.origin)
    .map(({ origin: _origin, ...record }) => record)
  const blobs: Record<string, string> = {}
  for (const record of records) {
    for (const { hash } of Object.values(record.modules)) {
      const text = ledger.readBlob(hash)
      if (text !== null) {
        blobs[hash] = text
      }
    }
  }
  const bundle: Bundle = {
    format: FORMAT,
    version: 1,
    producer,
    createdAt: new Date().toISOString(),
    records,
    blobs,
    globalSetupInputs: ledger.readGlobalSetupInputs(),
  }
  return { bytes: gzipSync(JSON.stringify(bundle)), records: records.length }
}

/**
 * Stores a bundle's proofs as alternates marked with their origin. They start unaudited: `agt check`
 * reuses them only together with a re-run sample, and revokes the whole bundle on the first mismatch.
 */
export function importBundle(
  cwd: string,
  file: string,
): { bundle: string; records: number; status: string } {
  return importBundleBytes(cwd, readFileSync(file), { name: file })
}

/**
 * `producer`, when given, replaces the label the bundle carries: a bundle fetched from Team is
 * attributed to the workflow identity Team verified, never to what the bundle says about itself.
 */
export function importBundleBytes(
  cwd: string,
  gzip: Buffer,
  options: { name?: string; producer?: string } = {},
): { bundle: string; records: number; status: string } {
  const raw = gunzipSync(gzip)
  const bundle = JSON.parse(raw.toString('utf8')) as Bundle
  if (bundle?.format !== FORMAT || bundle.version !== 1 || !Array.isArray(bundle.records)) {
    throw new Error(`${options.name ?? 'the download'} is not an agt evidence bundle`)
  }
  const id = sha1(raw)
  const ledger = new Ledger(openRepository(cwd).store)
  const known = ledger.readBundle(id)
  if (known) {
    return { bundle: id, records: known.records, status: known.status }
  }
  const producer = String(options.producer ?? bundle.producer ?? 'unknown').slice(0, 240)
  // A producer that had a bundle revoked here is not trusted again: its new bundles arrive revoked.
  const distrusted = ledger.allBundles().find(
    (state) => state.producer === producer && state.status === 'revoked',
  )
  if (distrusted) {
    const records = bundle.records.length
    ledger.writeBundle({
      id,
      producer,
      importedAt: new Date().toISOString(),
      records,
      status: 'revoked',
      audit: {
        at: new Date().toISOString(),
        sampled: 0,
        reason: `producer ${producer} had bundle ${distrusted.id.slice(0, 12)} revoked`,
      },
    })
    return { bundle: id, records: 0, status: 'revoked' }
  }
  for (const [hash, text] of Object.entries(bundle.blobs ?? {})) {
    // Content-addressed: a blob whose text does not hash to its name is ignored.
    if (sha1(text) === hash) {
      ledger.storeBlob(hash, text)
    }
  }
  // Adopted only by a ledger that has none. A list that omits a file only makes the environment match
  // until this ledger's first run observes the real global setup and records it, after which proofs
  // keyed by the wrong environment stop holding; it can delay that, never make a proof hold for good.
  const inputs = setupInputs(bundle.globalSetupInputs)
  if (inputs && Object.keys(ledger.readGlobalSetupInputs()).length === 0) {
    ledger.writeGlobalSetupInputs(inputs)
  }
  let records = 0
  for (const record of bundle.records) {
    if (record?.schema !== 1 || record.outcome !== 'passed' || record.pending) {
      continue
    }
    ledger.keepAlternate({ ...record, origin: { bundle: id, producer } })
    records++
  }
  ledger.writeBundle({
    id,
    producer,
    importedAt: new Date().toISOString(),
    records,
    status: 'unaudited',
  })
  return { bundle: id, records, status: 'unaudited' }
}
