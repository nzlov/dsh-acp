import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server as NetServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { McpServer } from '@agentclientprotocol/sdk'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

export type DispatchTool = (name: string, args: Record<string, unknown>) => Promise<CallToolResult>

const proxy = fileURLToPath(new URL('./tool-proxy.js', import.meta.url))

export class ToolBridge {
  readonly serverSpec: McpServer
  private schemas: readonly ToolSchema[] = []
  private readonly connections = new Map<Socket, Server>()
  private dispose?: Promise<void>

  private constructor(
    address: string,
    private readonly server: NetServer,
    private readonly directory: string,
    private dispatch: DispatchTool | undefined,
  ) {
    this.serverSpec = { name: 'dsh', command: process.execPath, args: [proxy, address], env: [] }
    server.on('connection', socket => this.attach(socket))
  }

  static async open(schemas: readonly ToolSchema[], dispatch: DispatchTool): Promise<ToolBridge> {
    const directory = await mkdtemp(join(tmpdir(), 'dsh-acp-tools-'))
    const address = process.platform === 'win32'
      ? String.raw`\\.\pipe\dsh-acp-${randomUUID()}`
      : join(directory, 'mcp.sock')
    const server = createServer()
    const bridge = new ToolBridge(address, server, directory, dispatch)
    bridge.schemas = schemas
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(address, () => {
          server.off('error', reject)
          resolve()
        })
      })
      return bridge
    } catch (error) {
      await rm(directory, { recursive: true, force: true })
      throw error
    }
  }

  setDispatch(dispatch: DispatchTool | undefined): void {
    this.dispatch = dispatch
  }

  update(schemas: readonly ToolSchema[]): void {
    if (JSON.stringify(schemas) === JSON.stringify(this.schemas)) return
    this.schemas = schemas
    for (const session of this.connections.values()) void session.sendToolListChanged().catch(() => {})
  }

  private attach(socket: Socket): void {
    if (this.dispose) {
      socket.destroy()
      return
    }
    const session = new Server({ name: 'dsh-tools', version: '0.1.0' }, { capabilities: { tools: { listChanged: true } } })
    this.connections.set(socket, session)
    socket.once('close', () => {
      this.connections.delete(socket)
      void session.close().catch(() => {})
    })
    session.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: this.schemas.map(schema => ({
        name: schema.name,
        description: schema.description,
        inputSchema: { ...schema.parameters, type: 'object' as const },
      })),
    }))
    session.setRequestHandler(CallToolRequestSchema, ({ params }) => {
      if (!this.dispatch || !this.schemas.some(schema => schema.name === params.name)) {
        return { isError: true, content: [{ type: 'text', text: `当前步骤没有工具 ${params.name}` }] }
      }
      return this.dispatch(params.name, params.arguments ?? {})
    })
    void session.connect(new StdioServerTransport(socket, socket)).catch(() => socket.destroy())
  }

  close(): Promise<void> {
    return this.dispose ??= this.closeConnections()
  }

  private async closeConnections(): Promise<void> {
    for (const socket of this.connections.keys()) socket.destroy()
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()))
    await rm(this.directory, { recursive: true, force: true })
  }
}
