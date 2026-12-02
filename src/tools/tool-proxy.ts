import { connect } from 'node:net'

const address = process.argv[2]
if (!address) throw new Error('MCP socket address is missing')
const socket = connect(address)
socket.once('connect', () => {
  process.stdin.pipe(socket)
  socket.pipe(process.stdout, { end: false })
})
socket.once('error', error => {
  process.stderr.write(error.message + '\n')
  process.exitCode = 1
})
socket.once('close', () => process.stdin.destroy())
