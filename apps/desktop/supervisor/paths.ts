import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/*
 * Where things are. The supervisor runs from the local environment's package folder, beside the
 * orchestrator bundle and the thread image's build folder; the desktop app tells it where the app's
 * data is (PATISSERIE_DATA). See tools/environment.mjs for the package's layout.
 */

const here = import.meta.dirname

const data = process.env.PATISSERIE_DATA
if (!data) throw new Error('PATISSERIE_DATA isn’t set: the supervisor is started by the desktop app')

export const paths = {
  orchestrator: join(here, 'orchestrator.mjs'),
  /** apps/node/Dockerfile and meshd's bundle: what the thread image is built from */
  imageContext: join(here, 'image'),
  /** The environment's version, which tags the thread image */
  version: (JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')) as { version: string }).version,
  /** Servers' settings, state and logs */
  data,
  /** Harness CLIs, installed by the app (the ones picked) or by meshd on first use */
  harnesses: join(data, 'harnesses'),
}
