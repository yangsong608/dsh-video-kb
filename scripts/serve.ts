import http from 'node:http'
import { VideoKbApplication } from '../src/host/application.ts'
import { API_PREFIX, createHttpHandler } from '../src/host/routes.ts'

const app = new VideoKbApplication()
const handler = createHttpHandler(app)
const server = http.createServer((req, res) => {
  void handler(req, res)
})

const port = app.config.port
server.listen(port, '127.0.0.1', () => {
  console.log(`[dsh-video-kb] 独立服务已启动：http://127.0.0.1:${port}${API_PREFIX}/panel`)
  console.log(`[dsh-video-kb] 数据目录：${app.config.dataRoot}`)
  console.log(`[dsh-video-kb] Obsidian Vault：${app.config.vaultRoot}`)
})

const shutdown = (): void => {
  server.close(() => {
    app.close()
    process.exit(0)
  })
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
