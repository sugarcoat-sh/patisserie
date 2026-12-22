import { rm } from 'node:fs/promises'
import { createConnection, createServer, type Server } from 'node:net'

/*
 * Commands meshd takes from its own machine, over a unix socket in the run dir. This is how an
 * agent reaches its meshd: by running `meshd request-link …` like any other command.
 */

export type LocalCommand = (args: string[]) => Promise<string>

type Reply = { ok: boolean; message: string }

export async function serveLocal(path: string, commands: Record<string, LocalCommand>): Promise<Server> {
  await rm(path, { force: true })
  const server = createServer((socket) => {
    let request = ''
    socket.setEncoding('utf8').on('data', async (chunk: string) => {
      request += chunk
      if (!request.endsWith('\n')) return
      const reply = await answer(commands, request)
      socket.end(`${JSON.stringify(reply)}\n`)
    })
  })
  return new Promise((resolve) => server.listen(path, () => resolve(server)))
}

/** Is a meshd already answering at `path`? */
export function isServing(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(path, () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })
}

/** Run a command in the meshd listening at `path`. Rejects with its message if it fails */
export function callLocal(path: string, command: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    let response = ''
    const socket = createConnection(path, () => socket.write(`${JSON.stringify({ command, args })}\n`))
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => (response += chunk))
    socket.on('error', () => reject(new Error(`meshd isn’t running here (no socket at ${path})`)))
    // Closed, however it came to be: a meshd that exits mid-call sends no reply, or part of one
    socket.on('close', () => {
      try {
        const reply: Reply = JSON.parse(response)
        if (reply.ok) resolve(reply.message)
        else reject(new Error(reply.message))
      } catch {
        reject(new Error('meshd stopped without answering'))
      }
    })
  })
}

async function answer(commands: Record<string, LocalCommand>, request: string): Promise<Reply> {
  try {
    const { command, args } = JSON.parse(request) as { command: string; args: string[] }
    const run = commands[command]
    if (!run) return { ok: false, message: `Unknown command: ${command}` }
    return { ok: true, message: await run(args) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
