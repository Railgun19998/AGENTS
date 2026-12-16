import { serveAgy } from './agy-acp-server.mjs'
serveAgy(process.argv[2], process.argv.slice(4), process.argv[3])
